/** 每个结构的聊天存为 JSON Lines。主聊天里的 @builder 请求另起一棵 Run 树，不阻塞聊天写入。 */

import { z } from "zod";
import { op, opaque, plugin, type Ctx } from "stdlib";
import { treePath } from "../tree";
import { answer, artifact } from "./assistant";

export type Message = {
  id: string;
  author: string;
  text: string;
  at: number;
  builderStatus?: "pending" | "failed" | "done";
  role?: "builder";
  replyTo?: string;
  artifacts?: string[];
};
type StoredMessage = Message & { builderAttempt?: string };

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

export default plugin({ needs: ["workspace"] }, (_config, { workspace: tree }) => {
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
        only: ["model_complete", "chat_artifact"],
        impl: (ctx, { path, id, attempt }) => answerChat(path, async () => {
          ctx.signal.throwIfAborted();
          const history = await load(path);
          const index = history.findIndex((m) => m.id === id);
          const request = history[index];
          if (request?.builderStatus !== "pending" || request.builderAttempt !== attempt) return { path };

          const artifacts = new Set(request.artifacts);
          let text: string | undefined;
          try {
            text = await answer(ctx, structureOf(path), history.slice(0, index + 1), artifacts);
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
            } else {
              const reply: Message = { id: ctx.runId, author: "Builder", text, at: Date.now(), role: "builder", replyTo: id };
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
    },
  };
});
