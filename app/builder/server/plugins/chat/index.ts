/** 每个结构的聊天存为 JSON Lines。主聊天里的 @builder 请求另起一棵 Run 树，不阻塞聊天写入。 */

import { z } from "zod";
import { op, opaque, plugin, type Ctx } from "stdlib";
import type { CodingExecutor, CodingResult } from "../../coding";
import { treePath } from "../tree";
import { answer, artifact, codeTaskArgs } from "./assistant";

export type Message = {
  id: string;
  author: string;
  text: string;
  at: number;
  builderStatus?: "pending" | "failed" | "done";
  codeStatus?: CodeTask["status"];
  role?: "builder";
  replyTo?: string;
  artifacts?: string[];
};
type StoredMessage = Message & { builderAttempt?: string };
/** 旧任务的结果已经存盘，恢复发布时仍能生成原有的单仓库 diff。 */
type StoredCodeResult = CodingResult | { summary: string; diff: string; tests: string };
type CodeTask = {
  id: string;
  path: string;
  dispatchId: string;
  task: string;
  sessionId?: string;
} & (
  { status: "running" } |
  { status: "done"; result: StoredCodeResult } |
  { status: "failed" }
);

/** 聊天的路径：某个结构下的 名字.chat */
const chatPath = treePath.refine((p) => /(^|\/)[\p{L}\p{N}_-]+\.chat$/u.test(p), "path: <structure>/<name>.chat");
const requestInput = z.object({ path: chatPath, id: z.string().min(1) });
const mentioned = /(?:^|[^\w@])@builder(?![\w-])/i;

function serialByPath() {
  const queues = new Map<string, Promise<unknown>>();
  return <T>(path: string, fn: () => Promise<T>): Promise<T> => {
    const next = (queues.get(path) ?? Promise.resolve()).then(fn);
    const tail = next.catch(() => {});
    queues.set(path, tail);
    void tail.then(() => {
      if (queues.get(path) === tail) queues.delete(path);
    });
    return next;
  };
}

type ChatConfig = { coding?: CodingExecutor; codeRepositories?: string[] };

export default plugin({ needs: ["workspace"], wants: ["store"] }, ({ coding, codeRepositories = [] }: ChatConfig = {}, { workspace: tree, store }) => {
  if (coding && !store) throw new Error("Builder code tasks require a state volume");
  const writeChat = serialByPath();
  const answerChat = serialByPath();
  const load = async (path: string): Promise<StoredMessage[]> => {
    if (!(await tree.stat(path))) return [];
    const text = new TextDecoder().decode(await tree.read(path));
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as StoredMessage);
  };
  const save = (path: string, messages: StoredMessage[]) =>
    tree.write(path, messages.map((m) => `${JSON.stringify(m)}\n`).join(""));
  const structureOf = (path: string) => path.split("/").slice(0, -1).join("/");
  const publicMessage = ({ builderAttempt: _, ...message }: StoredMessage): Message => message;
  const codeFile = (id: string) => `code/${id}.json`;
  const loadCode = async (id: string): Promise<CodeTask | undefined> => {
    if (!store) return undefined;
    const file = codeFile(id);
    if (!(await store.stat(file))) return undefined;
    return JSON.parse(new TextDecoder().decode(await store.read(file))) as CodeTask;
  };
  const saveCode = (job: CodeTask) => store!.write(codeFile(job.id), JSON.stringify(job));

  async function publishCode(job: CodeTask) {
    const artifacts: string[] = [];
    let text = "Claude Code 正在处理代码任务。";
    if (job.status === "failed") text = "Claude Code 没能完成这次代码任务。检查编码服务配置后，可以重新发送请求。";
    if (job.status === "done") {
      const result = job.result;
      const repositories = "repositories" in result ? result.repositories : [{ name: "repo", diff: result.diff, tests: result.tests }];
      const multiple = repositories.length > 1;
      const reports = repositories.map(({ name, diff, tests }) => {
        const status = diff ? tests : `没有文件改动。 ${tests}`;
        return multiple ? `${name}：${status}` : status;
      });
      text = `${result.summary.trim() || "Claude Code 已完成代码任务。"}\n\n测试\n${reports.join("\n")}`;
      const directory = structureOf(job.path);
      for (const { name, diff } of repositories) {
        if (!diff) continue;
        const suffix = multiple ? `-${name}` : "";
        const file = `code-${job.id}${suffix}.diff`;
        const path = directory ? `${directory}/${file}` : file;
        await tree.write(path, diff);
        artifacts.push(path);
      }
    }
    await writeChat(job.path, async () => {
      const messages = await load(job.path);
      const id = `code-${job.id}`;
      const previous = messages.find((message) => message.id === id);
      if (job.status === "running" && previous?.codeStatus && previous.codeStatus !== "running") return;
      const reply: Message = {
        id, author: "Builder", role: "builder", replyTo: job.id, codeStatus: job.status, text, at: previous?.at ?? Date.now(),
        ...(artifacts.length ? { artifacts } : {}),
      };
      if (previous) messages[messages.indexOf(previous)] = reply;
      else messages.push(reply);
      await save(job.path, messages);
    });
  }

  async function start(ctx: Ctx, path: string, request: StoredMessage) {
    if (request.builderStatus === "pending" && request.builderAttempt === ctx.runId) {
      const spawned = await ctx.spawn("chat_answer", { path, id: request.id, attempt: ctx.runId });
      if (!spawned.ok && !ctx.signal.aborted) {
        return writeChat(path, async () => {
          const messages = await load(path);
          const current = messages.find((message) => message.id === request.id)!;
          current.builderStatus = "failed";
          await save(path, messages);
          return { ...publicMessage(current), path };
        });
      }
    }
    return { ...publicMessage(request), path };
  }

  return {
    operations: {
      read: op({
        api: true,
        usage: "一个聊天的全部消息，按先后；还没人说过话的是空的",
        input: z.object({ path: chatPath }),
        output: z.array(opaque<Message>()),
        impl: async (_ctx, { path }) => (await load(path)).map(publicMessage),
      }),

      post: op({
        api: true,
        usage: "在结构里的聊天发一条消息。主聊天里的 @builder 会启动后台回复",
        input: z.object({ path: chatPath, text: z.string().trim().min(1).max(20_000) }),
        output: opaque<Message & { path: string }>(),
        impl: async (ctx, { path, text }) => {
          const request = await writeChat(path, async () => {
            const dir = structureOf(path);
            if (dir && (await tree.stat(dir))?.kind !== "dir") throw new Error(`no such structure: ${dir}`);
            const messages = await load(path);
            const existing = messages.find((m) => m.id === ctx.runId);
            if (existing) return existing;

            const message: StoredMessage = { id: ctx.runId, author: ctx.caller ?? "匿名", text, at: Date.now() };
            if (path.split("/").at(-1) === "main.chat" && mentioned.test(text)) {
              message.builderStatus = "pending";
              message.builderAttempt = ctx.runId;
            }
            await save(path, [...messages, message]);
            return message;
          });
          return start(ctx, path, request);
        },
      }),

      retry: op({
        api: true,
        usage: "重试自己发出的、处理失败的 @builder 请求",
        input: requestInput,
        output: opaque<Message & { path: string }>(),
        impl: async (ctx, { path, id }) => {
          const request = await writeChat(path, async () => {
            const messages = await load(path);
            const message = messages.find((m) => m.id === id);
            if (!message || message.author !== (ctx.caller ?? "匿名")) throw new Error("只能重试自己的请求");
            if (message.builderAttempt === ctx.runId) return message;
            if (message.builderStatus !== "failed") throw new Error("这条请求当前无需重试");
            message.builderStatus = "pending";
            message.builderAttempt = ctx.runId;
            await save(path, messages);
            return message;
          });
          return start(ctx, path, request);
        },
      }),

      answer: op({
        input: requestInput.extend({ attempt: z.string().min(1) }),
        only: ["model_complete", "chat_artifact", "chat_delegate"],
        impl: (ctx, { path, id, attempt }) => answerChat(path, async () => {
          ctx.signal.throwIfAborted();
          const history = await load(path);
          const index = history.findIndex((m) => m.id === id);
          const request = history[index];
          if (request?.builderStatus !== "pending" || request.builderAttempt !== attempt) return { path };

          const artifacts = new Set(request.artifacts);
          let text: string | null | undefined;
          try {
            text = await answer(ctx, path, structureOf(path), history.slice(0, index + 1), artifacts, coding ? codeRepositories : undefined);
          } catch {
            ctx.signal.throwIfAborted();
          }
          await writeChat(path, async () => {
            ctx.signal.throwIfAborted();
            const messages = await load(path);
            const current = messages.find((m) => m.id === id)!;
            current.builderStatus = text === undefined ? "failed" : "done";
            delete current.artifacts;
            if (text === undefined) {
              if (artifacts.size) current.artifacts = [...artifacts];
            } else if (text !== null || artifacts.size) {
              const reply: Message = { id: ctx.runId, author: "Builder", text: text ?? "已保存本轮产物。", at: Date.now(), role: "builder", replyTo: id };
              if (artifacts.size) reply.artifacts = [...artifacts];
              messages.push(reply);
            }
            await save(path, messages);
          });
          return { path };
        }),
      }),

      artifact: op({
        input: z.object({ directory: treePath, name: z.string(), args: z.unknown() }),
        impl: (_ctx, { directory, name, args }) => artifact(tree, directory, name, args),
      }),

      delegate: op({
        input: z.object({ path: chatPath, id: z.uuid(), args: z.unknown() }),
        only: ["chat_code"],
        impl: async (ctx, { path, id, args }): Promise<{ path: string; text: string }> => {
          if (!coding) throw new Error("这个项目还没有配置代码执行器");
          const { task } = codeTaskArgs.parse(args);
          let job = await loadCode(id);
          if (!job) {
            const request = (await load(path)).find((message) => message.id === id);
            if (request?.builderStatus !== "pending") throw new Error("找不到仍在处理的原始请求");
            job = { id, path, dispatchId: ctx.runId, task: `用户请求：${request.text}\n\n任务说明：${task}`, status: "running" };
            await saveCode(job);
          }
          if (job.dispatchId !== ctx.runId) return { path, text: "该请求已经有一个代码任务" };
          if (job.status === "running") await publishCode(job);
          const spawned = await ctx.spawn("chat_code", { id });
          if (!spawned.ok) {
            ctx.signal.throwIfAborted();
            job = { ...job, status: "failed" };
            await saveCode(job);
            await publishCode(job);
          }
          return { path, text: spawned.ok ? "代码任务已开始" : "代码任务启动失败" };
        },
      }),

      code: op({
        input: z.object({ id: z.uuid() }),
        only: [],
        impl: async (ctx, { id }) => {
          let job = await loadCode(id);
          if (!coding || !job) throw new Error("找不到代码执行器或任务");
          if (job.status === "running") {
            const running = job;
            try {
              const result = await coding.run({ id, task: running.task, sessionId: running.sessionId }, {
                signal: ctx.signal,
                onSession: async (sessionId) => {
                  running.sessionId = sessionId;
                  await saveCode(running);
                },
              });
              job = { ...running, status: "done", result };
            } catch {
              ctx.signal.throwIfAborted();
              job = { ...running, status: "failed" };
            }
            ctx.signal.throwIfAborted();
            await saveCode(job);
          }
          await publishCode(job);
          return { path: job.path };
        },
      }),
    },
  };
});
