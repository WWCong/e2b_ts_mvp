/** 每个结构的聊天存为 JSON Lines。主聊天里的 @builder 请求另起一棵 Run 树，不阻塞聊天写入。 */

import { z } from "zod";
import { op, opaque, plugin, type Ctx } from "stdlib";
import { sanitizeCodingText, type CodingExecutor, type CodingResult } from "../../coding";
import { treePath } from "../tree";
import { answer, artifact, codeTaskArgs } from "./assistant";
import { recoverCode, type RecoveryDecision } from "./supervision";

export type Message = {
  id: string;
  author: string;
  text: string;
  at: number;
  builderStatus?: "pending" | "failed" | "done";
  codeStatus?: CodeTask["status"];
  codeTaskId?: string;
  codeMessage?: "card" | "report";
  codeTitle?: string;
  role?: "builder";
  replyTo?: string;
  artifacts?: string[];
};
type StoredMessage = Message & { builderAttempt?: string };
/** 旧任务的结果已经存盘，恢复发布时仍能生成原有的单仓库 diff。 */
type StoredCodeResult = CodingResult | { summary: string; diff: string; tests: string };
type TraceEvent = { id: string; at: number; actor: "builder" | "claude" | "system"; kind: string; text: string };
type CodeRun = {
  task: string;
  result?: CodingResult;
  error?: { code: string; retryable: boolean; message: string };
  recoveryContext?: TraceEvent[];
  recovery?: RecoveryDecision;
};
type CodeTask = {
  id: string;
  path: string;
  dispatchId: string;
  task: string;
  title?: string;
  sessionId?: string;
  runs?: CodeRun[];
  startedAt?: number;
  maxAttempts?: number;
  budgetUsd?: number;
  spentUsd?: number;
  sessionCostUsd?: number;
  timeoutMinutes?: number;
  humanReason?: string;
} & (
  { status: "running" } |
  { status: "done"; result: StoredCodeResult } |
  { status: "failed" } |
  { status: "needs_input"; result?: StoredCodeResult }
);

/** 聊天的路径：某个结构下的 名字.chat */
const chatPath = treePath.refine((p) => /(^|\/)[\p{L}\p{N}_-]+\.chat$/u.test(p), "path: <structure>/<name>.chat");
const requestInput = z.object({ path: chatPath, id: z.string().min(1) });
const mentioned = /(?:^|[^\w@])@builder(?![\w-])/i;

function codeTitle(text: string) {
  const heading = text.replace(/@builder\b/ig, "").trim().split(/\r?\n/, 1)[0] ?? "";
  return heading.length > 100 ? heading.slice(0, 100) + "…" : heading || "代码任务";
}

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

type ChatConfig = {
  coding?: CodingExecutor;
  codeRepositories?: string[];
  codeMaxAttempts?: number;
  codeTimeoutMinutes?: number;
  codeBudgetUsd?: number;
};

export default plugin({ needs: ["workspace"], wants: ["store"] }, ({
  coding, codeRepositories = [], codeMaxAttempts = 3, codeTimeoutMinutes = 20, codeBudgetUsd,
}: ChatConfig = {}, { workspace: tree, store }) => {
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
  const traceQueue = serialByPath();
  const clean = (text: string) => coding?.sanitize?.(text) ?? sanitizeCodingText(text);
  const traceFile = (id: string) => `code/${id}.trace.json`;
  const readTrace = async (id: string): Promise<TraceEvent[]> => {
    if (!store || !(await store.stat(traceFile(id)))) return [];
    return JSON.parse(new TextDecoder().decode(await store.read(traceFile(id)))) as TraceEvent[];
  };
  async function record(
    ctx: Ctx, job: Pick<CodeTask, "id" | "path">, actor: TraceEvent["actor"], kind: string, text: string,
    key?: string, at = Date.now(),
  ) {
    await traceQueue(job.id, async () => {
      const events = await readTrace(job.id);
      if (key && events.some((event) => event.id === key)) return;
      const safe = clean(text);
      const visible = kind === "dispatch" || safe.length <= 32_000 ? safe : safe.slice(0, 32_000) + "\n[输出已截断]";
      events.push({ id: key ?? crypto.randomUUID(), at, actor, kind, text: visible });
      await store!.write(traceFile(job.id), JSON.stringify(events));
    });
    ctx.log("info", JSON.stringify({ type: "code.progress", path: job.path, id: job.id }));
  }

  async function publishCode(ctx: Ctx, job: CodeTask) {
    const artifacts: string[] = [];
    let text = "这项任务处理完了。";
    if (job.status === "failed") text = "我没能完成这项任务，具体错误已记在任务详情里。";
    if (job.status === "needs_input") text = `这项任务需要你处理。\n${job.humanReason || "任务遇到需要人工处理的问题。"}`;
    if ((job.status === "done" || job.status === "needs_input") && job.result) {
      const result = job.result;
      const repositories = "repositories" in result ? result.repositories : [{ name: "repo", diff: result.diff, tests: result.tests }];
      const multiple = repositories.length > 1;
      const reports = repositories.map(({ name, diff, tests }) => {
        const status = diff ? tests : `没有文件改动。 ${tests}`;
        return multiple ? `${name}：${status}` : status;
      });
      const summary = clean(result.summary.trim() || "Claude Code 已处理代码任务。");
      text = job.status === "needs_input"
        ? `${text}\n\n已有成果\n${summary}\n\n测试\n${reports.join("\n")}`
        : `${summary}\n\n测试\n${reports.join("\n")}`;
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
    const report = await writeChat(job.path, async () => {
      const messages = await load(job.path);
      const id = `code-${job.id}`;
      const cardIndex = messages.findIndex((message) => message.id === id);
      const previous = messages[cardIndex];
      // 旧格式的终态消息已经同步到主聊天，原样保留。进行中的旧任务会在下一次更新切换为卡片。
      if (previous?.codeStatus && previous.codeStatus !== "running" && !previous.codeMessage) return;
      if (job.status === "running" && previous?.codeStatus && previous.codeStatus !== "running") return;
      const title = job.title ?? codeTitle(clean(messages.find((message) => message.id === job.id)?.text ?? ""));
      const reference = {
        author: "Builder", role: "builder" as const, replyTo: job.id,
        codeStatus: job.status, codeTaskId: job.id, codeTitle: title,
      };
      if (previous?.codeMessage === "card" && previous.codeStatus === job.status && job.status === "running") return;
      const card: Message = {
        ...reference, id, codeMessage: "card",
        text: "我先在后台处理，完成后在这里同步。",
        at: previous?.at ?? Date.now(),
      };
      if (previous) messages[cardIndex] = card;
      else messages.push(card);

      let report: Message | undefined;
      if (job.status !== "running") {
        const reportId = `code-${job.id}-report`;
        report = messages.find((message) => message.id === reportId);
        if (!report) {
          report = {
            ...reference, id: reportId, codeMessage: "report", text: clean(text), at: Date.now(),
            ...(artifacts.length ? { artifacts } : {}),
          };
          messages.push(report);
        }
      }
      await save(job.path, messages);
      return report;
    });
    if (report) await record(ctx, job, "builder", "report", report.text, report.id);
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

      trace: op({
        api: true,
        usage: "查看当前聊天中一个代码任务的派单、执行、报错和恢复记录",
        input: z.object({ path: chatPath, id: z.uuid() }),
        output: opaque<{
          events: TraceEvent[];
          task: {
            id: string; title: string; status: CodeTask["status"]; artifacts?: string[];
            request?: Pick<Message, "author" | "text" | "at">;
          };
        }>(),
        impl: async (_ctx, { path, id }) => {
          const job = await loadCode(id);
          if (!job || job.path !== path) throw new Error("当前聊天里找不到这个代码任务");
          const messages = await load(path);
          const request = messages.find((message) => message.id === id);
          const report = messages.find((message) => message.id === `code-${id}-report`) ??
            messages.find((message) => message.id === `code-${id}`);
          const task = {
            id, title: job.title ?? codeTitle(clean(request?.text ?? "")), status: job.status,
            artifacts: report?.artifacts,
            request: request && { author: request.author, text: clean(request.text), at: request.at },
          };
          return { task, events: await readTrace(id) };
        },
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
        only: ["model_complete", "chat_artifact", "chat_delegate", "chat_inspect"],
        impl: (ctx, { path, id, attempt }) => answerChat(path, async () => {
          ctx.signal.throwIfAborted();
          const history = await load(path);
          const index = history.findIndex((m) => m.id === id);
          const request = history[index];
          if (request?.builderStatus !== "pending" || request.builderAttempt !== attempt) return { path };

          const artifacts = new Set(request.artifacts);
          let text: string | null | undefined;
          try {
            text = await answer(
              ctx, path, structureOf(path), history.slice(0, index + 1), artifacts, coding ? codeRepositories : undefined,
              async (events) => {
                if (await loadCode(id)) return;
                for (const [index, event] of events.entries()) {
                  await record(ctx, { id, path }, "builder", event.kind, event.text, `${id}-plan-${index}`, event.at);
                }
              },
            );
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

      inspect: op({
        input: z.object({ path: chatPath, args: z.unknown() }),
        impl: async (_ctx, { path, args }): Promise<{ text: string }> => {
          const { id } = z.object({ id: z.uuid().optional() }).parse(args);
          const taskId = id ?? (await load(path)).findLast((message) => message.codeTaskId)?.codeTaskId;
          const job = taskId && await loadCode(taskId);
          if (!job || job.path !== path) throw new Error("当前聊天里找不到这个代码任务");
          return { text: JSON.stringify({
            id: job.id, status: job.status, task: clean(job.task), humanReason: job.humanReason,
            attempts: job.runs?.length ?? 0, spentUsd: job.spentUsd, budgetUsd: job.budgetUsd,
            recentEvents: (await readTrace(job.id)).slice(-16),
          }) };
        },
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
            job = {
              id, path, dispatchId: ctx.runId, task: `用户请求：${request.text}\n\n任务说明：${task}`, status: "running",
              title: codeTitle(clean(request.text)),
              startedAt: Date.now(), maxAttempts: codeMaxAttempts, timeoutMinutes: codeTimeoutMinutes, budgetUsd: codeBudgetUsd,
            };
            await saveCode(job);
          }
          if (job.dispatchId !== ctx.runId) return { path, text: "该请求已经有一个代码任务" };
          if (job.status === "running") {
            await record(ctx, job, "builder", "dispatch", job.task, `${id}-dispatch-0`);
            await publishCode(ctx, job);
          }
          const spawned = await ctx.spawn("chat_code", { id });
          const text = spawned.ok ? "代码任务已开始" : "代码任务启动失败";
          await record(ctx, job, "builder", "tool_result", `start_code_task\n${text}`, `${id}-delegate-result`);
          if (!spawned.ok) {
            ctx.signal.throwIfAborted();
            job = { ...job, status: "failed" };
            await saveCode(job);
            await record(ctx, job, "system", "error", spawned.reason, `${id}-dispatch-error`);
            await publishCode(ctx, job);
          }
          return { path, text };
        },
      }),

      code: op({
        input: z.object({ id: z.uuid() }),
        only: ["chat_recover"],
        impl: async (ctx, { id }): Promise<{ path: string }> => {
          let job = await loadCode(id);
          if (!coding || !job) throw new Error("找不到代码执行器或任务");
          // 重放时按原顺序走完已记录的恢复调用，让内核回送相同的主 Agent 决策。
          if (job.status !== "running" && !job.runs?.length) {
            await publishCode(ctx, job);
            return { path: job.path };
          }
          job.startedAt ??= Date.now();
          job.maxAttempts ??= codeMaxAttempts;
          job.timeoutMinutes ??= codeTimeoutMinutes;
          job.budgetUsd ??= codeBudgetUsd;
          job.runs ??= [];
          const deadline = job.startedAt + job.timeoutMinutes * 60_000;
          for (let index = 0; index < job.maxAttempts; index++) {
            const previous = job.runs[index - 1];
            const run: CodeRun = job.runs[index] ?? { task: previous?.recovery?.action === "retry" ? previous.recovery.task : job.task };
            job.runs[index] = run;
            if (!run.result && !run.error) {
              job.status = "running";
              await saveCode(job);
              await record(ctx, job, "builder", "dispatch", run.task, `${id}-dispatch-${index}`);
              await publishCode(ctx, job);
              const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
              const signal = AbortSignal.any([ctx.signal, timeout]);
              try {
                signal.throwIfAborted();
                if (job.budgetUsd !== undefined && (job.spentUsd ?? 0) >= job.budgetUsd) {
                  throw Object.assign(new Error("任务已达到配置的费用预算。"), { code: "budget", retryable: false });
                }
                run.result = await coding.run({ id, task: run.task, sessionId: job.sessionId }, {
                  signal,
                  timeoutMs: Math.max(1, deadline - Date.now()),
                  budgetUsd: job.budgetUsd === undefined ? undefined : job.budgetUsd - (job.spentUsd ?? 0),
                  onSession: async (sessionId) => {
                    job!.sessionId = sessionId;
                    await saveCode(job!);
                    await record(ctx, job!, "system", "status", `Claude 会话已连接 ${sessionId}`);
                  },
                  onEvent: async (event) => {
                    if (event.costUsd !== undefined && Number.isFinite(event.costUsd)) {
                      job!.spentUsd = (job!.spentUsd ?? 0) + Math.max(0, event.costUsd - (job!.sessionCostUsd ?? 0));
                      job!.sessionCostUsd = Math.max(job!.sessionCostUsd ?? 0, event.costUsd);
                      await saveCode(job!);
                    }
                    const text = event.costUsd !== undefined && Number.isFinite(event.costUsd)
                      ? `${event.text}\nClaude 会话累计费用 ${event.costUsd.toFixed(4)} USD`
                      : event.text;
                    await record(ctx, job!, "claude", event.kind, text);
                  },
                });
                const failedTests = run.result.repositories.filter((repo) => repo.testStatus === "failed");
                if (failedTests.length) run.error = {
                  code: "tests", retryable: true, message: failedTests.map((repo) => `${repo.name}\n${repo.tests}`).join("\n"),
                };
                else if (run.result.repositories.every((repo) => !repo.diff)) run.error = {
                  code: "no_changes", retryable: true, message: `子 Agent 返回了结果，但所有仓库都没有代码改动。请检查是否完成了原目标。\n${run.result.summary}`,
                };
              } catch (error) {
                ctx.signal.throwIfAborted();
                const failure = error as { code?: string; retryable?: boolean; message?: string };
                run.error = timeout.aborted
                  ? { code: "timeout", retryable: false, message: "任务已达到配置的时间预算。" }
                  : { code: failure.code ?? "execution", retryable: failure.retryable ?? true, message: clean(failure.message ?? String(error)) };
              }
              ctx.signal.throwIfAborted();
              await saveCode(job);
            }
            if (!run.error) {
              job = { ...job, status: "done", result: run.result! };
              await saveCode(job);
              await record(ctx, job, "builder", "result", run.result!.summary, `${id}-result`);
              break;
            }

            await record(ctx, job, "system", "error", `${run.error.code}\n${run.error.message}`, `${id}-error-${index}`);
            if (run.error.code === "session_missing" && !run.recovery) {
              job.sessionId = undefined;
              job.sessionCostUsd = 0;
              await saveCode(job);
              await record(ctx, job, "builder", "recovery", "原会话记录已丢失，保留现有代码工作区，重新连接会话继续任务。", `${id}-session-recovery-${index}`);
            }
            const budgetReached = index + 1 >= job.maxAttempts || Date.now() >= deadline ||
              (job.budgetUsd !== undefined && (job.spentUsd ?? 0) >= job.budgetUsd);
            const humanBlocker = ["auth", "billing", "budget", "timeout", "limit", "session_mismatch"].includes(run.error.code);
            let decision: RecoveryDecision;
            if (run.recovery && !run.recoveryContext) {
              decision = run.recovery;
            } else if (!run.recoveryContext && (humanBlocker || budgetReached)) {
              decision = {
                action: "human",
                category: budgetReached || ["budget", "timeout", "limit"].includes(run.error.code) ? "cost" : "major",
                reason: budgetReached
                  ? `已执行 ${index + 1} 次，达到任务的重试、时间或费用预算。继续处理需要你决定是否增加投入。\n最后的问题\n${run.error.message}`
                  : run.error.message,
              };
            } else {
              if (!run.recoveryContext) {
                run.recoveryContext = (await readTrace(id)).slice(-24);
                await saveCode(job);
              }
              const recovered = await ctx.ops.chat.recover({ id, attempt: index });
              decision = recovered.ok ? recovered.value : {
                action: "retry", task: `继续原任务并保留已有修改。检查并修复这个错误后完成目标。\n${run.error.message}`,
                reason: `主 Agent 诊断暂时不可用，继续原会话自行检查错误。\n${clean(recovered.reason)}`,
              };
              if (!run.recovery && Date.now() >= deadline) decision = {
                action: "human", category: "cost",
                reason: `已经达到任务的时间预算，诊断记录已保留。继续执行需要你决定是否增加时间投入。\n最后的问题\n${run.error.message}`,
              };
            }
            run.recovery = decision;
            await saveCode(job);
            await record(ctx, job, "builder", "recovery", decision.reason, `${id}-recovery-${index}`);
            if (decision.action === "human") {
              const result = job.runs.findLast((previous) => previous.result)?.result;
              job = { ...job, status: "needs_input", humanReason: decision.reason, ...(result ? { result } : {}) };
              await saveCode(job);
              break;
            }
          }
          await publishCode(ctx, job);
          return { path: job.path };
        },
      }),

      recover: op({
        input: z.object({ id: z.uuid(), attempt: z.number().int().nonnegative() }),
        only: ["model_complete"],
        impl: async (ctx, { id, attempt }): Promise<RecoveryDecision> => {
          const job = await loadCode(id);
          const run = job?.runs?.[attempt];
          if (!job || !run?.error) throw new Error("找不到需要诊断的执行记录");
          let index = 0;
          return recoverCode(
            ctx, run.task, clean(run.error.message), run.recoveryContext ?? [], (job.maxAttempts ?? codeMaxAttempts) - attempt - 1,
            (event) => record(ctx, job, "builder", event.kind, event.text, `${id}-diagnose-${attempt}-${index++}`, event.at),
          );
        },
      }),
    },
  };
});
