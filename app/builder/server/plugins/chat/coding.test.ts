import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel, loadPlugin, type HarnessEvent, type Llm, type Volume } from "stdlib";
import { localDir } from "stdlib/infra/volume";
import { CodingFailure, type CodingExecutor, type CodingRequest, type CodingResult } from "../../coding";

const path = "feat_x/main.chat";
const task = "给登录按钮加加载状态";
const modelPlugin = join(import.meta.dir, "../../../../mvp/server/plugins/model");

const frontend = {
  name: "frontend",
  diff: "diff --git a/login.ts b/login.ts\n--- a/login.ts\n+++ b/login.ts\n@@ -1 +1 @@\n-idle\n+loading\n",
  tests: "登录界面测试通过。",
};
const backend = {
  name: "backend",
  diff: "diff --git a/auth.ts b/auth.ts\n--- a/auth.ts\n+++ b/auth.ts\n@@ -1 +1 @@\n-200\n+202\n",
  tests: "认证接口测试通过。",
};
const finished: CodingResult = { summary: "已添加加载状态。", repositories: [frontend, backend] };
const delegate = (...callIds: string[]) =>
  fauxAssistantMessage(
    callIds.map((id) => fauxToolCall("start_code_task", { task }, { id })),
    { stopReason: "toolUse" },
  );

type TraceEvent = {
  id: string;
  at: number;
  actor: "builder" | "claude" | "system";
  kind: string;
  text: string;
};

async function boot(
  root: string,
  complete: Llm["complete"],
  coding?: CodingExecutor,
  { beforeWorkspaceWrite, ...config }: {
    codeRepositories?: string[];
    codeMaxAttempts?: number;
    beforeWorkspaceWrite?: (...args: Parameters<Volume["write"]>) => Promise<void>;
  } = {},
) {
  const workspace = localDir(join(root, "tree"));
  if (beforeWorkspaceWrite) {
    const write = workspace.write;
    workspace.write = async (...args) => {
      await beforeWorkspaceWrite(...args);
      await write(...args);
    };
  }
  const state = localDir(join(root, "state"));
  await workspace.open();
  await workspace.mkdir("feat_x");
  await state.open();
  const kernel = new Kernel({ journalDir: join(root, "state", "journal") });
  const exits: Extract<HarnessEvent, { type: "run.exited" }>[] = [];
  kernel.events.subscribe((event) => {
    if (event.type === "run.exited") exits.push(event);
  });
  await loadPlugin(kernel, modelPlugin, {}, { llm: { name: "test", complete } });
  await loadPlugin(kernel, import.meta.dir, { coding, ...config }, { workspace, state });
  await kernel.boot();

  const outside = kernel.outside("test");
  const post = async (text: string, caller = "小周") => {
    const posted = await kernel.reap(outside.submit("chat_post", { path, text }, caller));
    if (!posted.ok) throw new Error(posted.reason);
    return posted.value as { id: string; text: string };
  };
  return {
    workspace,
    post,
    read: () => kernel.reap(outside.submit("chat_read", { path })),
    async trace(id: string) {
      const result = await kernel.reap(outside.submit("chat_trace", { path, id }, "小周"));
      if (!result.ok) throw new Error(result.reason);
      return (result.value as { events: TraceEvent[] }).events;
    },
    async waitForExit(operation: string, index = 0) {
      const deadline = Date.now() + 1_000;
      for (;;) {
        const exit = exits.filter((event) => event.operation === operation)[index];
        if (exit) return exit;
        if (Date.now() >= deadline) throw new Error(`timed out waiting for ${operation}`);
        await Bun.sleep(1);
      }
    },
    close: () => kernel.stop(0),
  };
}

test("房间继续聊天和使用 @builder，一个后台任务汇报多个仓库的 diff 和测试", async () => {
  const root = await mkdtemp(join(tmpdir(), "builder-code-"));
  const releaseCode = Promise.withResolvers<void>();
  const requests: CodingRequest[] = [];
  const app = await boot(
    root,
    async ({ messages, tools, systemPrompt }) => {
      const content = messages[0]?.content;
      if (typeof content === "string" && content.includes("先回答聊天问题")) {
        return fauxAssistantMessage([fauxText("可以继续讨论。")]);
      }
      if (messages.length > 1) return fauxAssistantMessage([fauxText("已委派。")]);
      const codeTool = tools?.find((tool) => tool.name === "start_code_task");
      expect(codeTool).toBeDefined();
      for (const { name } of finished.repositories) {
        expect(`${systemPrompt}\n${codeTool?.description}`).toContain(name);
      }
      return delegate("code-1", "code-2");
    },
    {
      async run(request) {
        requests.push(request);
        await releaseCode.promise;
        return finished;
      },
    },
    { codeRepositories: finished.repositories.map((repo) => repo.name) },
  );
  try {
    const original = await app.post(`@builder ${task}`);
    expect(await app.waitForExit("chat_answer")).toMatchObject({ result: { ok: true, value: { path } } });
    expect(await app.read()).toMatchObject({
      ok: true,
      value: expect.arrayContaining([expect.objectContaining({ role: "builder", replyTo: original.id, codeStatus: "running" })]),
    });

    expect(await app.post("我补一段文案", "小林")).toMatchObject({ text: "我补一段文案" });
    const followUp = await app.post("@builder 先回答聊天问题", "小林");
    await app.waitForExit("chat_answer", 1);
    expect(await app.read()).toMatchObject({
      ok: true,
      value: expect.arrayContaining([
        expect.objectContaining({ role: "builder", replyTo: original.id, codeStatus: "running" }),
        expect.objectContaining({ role: "builder", replyTo: followUp.id, text: "可以继续讨论。" }),
      ]),
    });

    releaseCode.resolve();
    expect(await app.waitForExit("chat_code")).toMatchObject({ result: { ok: true, value: { path } } });
    const artifacts = finished.repositories.map(({ name }) => `feat_x/code-${original.id}-${name}.diff`);
    const chat = await app.read();
    const messages = chat.ok ? (chat.value as { replyTo?: string; text: string; artifacts?: string[] }[]) : [];
    const replies = messages.filter((message) => message.replyTo === original.id);
    expect(replies).toMatchObject([{ role: "builder", codeStatus: "done" }]);
    expect([...(replies[0]?.artifacts ?? [])].sort()).toEqual(artifacts.sort());
    expect(replies[0]?.text).toContain(finished.summary);
    expect(requests).toMatchObject([{ id: original.id, task: expect.stringContaining(task) }]);
    for (const repo of finished.repositories) {
      expect(replies[0]?.text).toContain(repo.name);
      expect(replies[0]?.text).toContain(repo.tests);
      const saved = await app.workspace.read(`feat_x/code-${original.id}-${repo.name}.diff`);
      expect(new TextDecoder().decode(saved)).toBe(repo.diff);
    }
  } finally {
    releaseCode.resolve();
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("未配置执行器时，普通对话不向模型暴露代码委派工具", async () => {
  const root = await mkdtemp(join(tmpdir(), "builder-code-disabled-"));
  const app = await boot(root, async ({ tools }) => {
    expect((tools ?? []).map((tool) => tool.name)).not.toContain("start_code_task");
    return fauxAssistantMessage([fauxText("普通回复。")]);
  });
  try {
    const posted = await app.post("@builder 你好");
    await app.waitForExit("chat_answer");
    expect(await app.read()).toMatchObject({
      ok: true,
      value: [{ id: posted.id, builderStatus: "done" }, { role: "builder", text: "普通回复。" }],
    });
  } finally {
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("重启时后台代码任务恢复会话并保留已记录的过程", async () => {
  const root = await mkdtemp(join(tmpdir(), "builder-code-restart-"));
  const sessionSaved = Promise.withResolvers<void>();
  const first = await boot(root, async ({ messages }) => messages.length === 1 ? delegate("first-run") : fauxAssistantMessage([fauxText("已委派。")]), {
    async run(_request, { signal, onSession, onEvent }) {
      await onSession("session-for-code-task");
      await onEvent?.({ kind: "message", text: "重启前已读登录模块。" });
      sessionSaved.resolve();
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  let current = first;
  try {
    const original = await first.post(`@builder ${task}`);
    await first.waitForExit("chat_answer");
    await sessionSaved.promise;
    await first.close();

    const resumedRequests: CodingRequest[] = [];
    current = await boot(root, async () => { throw new Error("对话应从日志恢复"); }, {
      async run(request, { onEvent }) {
        resumedRequests.push(request);
        await onEvent?.({ kind: "message", text: "恢复后继续修改登录按钮。" });
        return { summary: finished.summary, repositories: [frontend] };
      },
    });
    await current.waitForExit("chat_code");
    expect(resumedRequests).toMatchObject([
      { id: original.id, task: expect.stringContaining(task), sessionId: "session-for-code-task" },
    ]);
    expect(await current.read()).toMatchObject({
      ok: true,
      value: [
        { id: original.id },
        { role: "builder", replyTo: original.id, codeStatus: "done", artifacts: [`feat_x/code-${original.id}.diff`] },
      ],
    });
    const saved = await current.workspace.read(`feat_x/code-${original.id}.diff`);
    expect(new TextDecoder().decode(saved)).toBe(frontend.diff);
    const messages = (await current.trace(original.id)).filter((event) => event.actor === "claude" && event.kind === "message");
    expect(messages.map((event) => event.text)).toEqual(["重启前已读登录模块。", "恢复后继续修改登录按钮。"]);
  } finally {
    await current.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("子 Agent 的过程边运行边可见，Builder 根据项目测试失败修正任务并续跑", async () => {
  const root = await mkdtemp(join(tmpdir(), "builder-code-recover-"));
  const running = Promise.withResolvers<void>();
  const allowFailure = Promise.withResolvers<void>();
  const requests: CodingRequest[] = [];
  const failure = "旧的测试夹具没有等待加载状态。";
  const observedTool = "读取 frontend/login.test.ts";
  const observedResult = "已读取现有登录测试。";
  const correctiveTask = "在当前会话里更新登录测试夹具，等待按钮加载状态再断言。";
  const diagnosis = "失败记录表明测试夹具断言早于状态更新。";
  const recoveryInputs: string[] = [];
  const app = await boot(root, async ({ messages, tools }) => {
    if (tools?.some((tool) => tool.name === "retry_code_task")) {
      recoveryInputs.push(JSON.stringify(messages));
      return fauxAssistantMessage(
        [fauxToolCall("retry_code_task", { task: correctiveTask, reason: diagnosis })],
        { stopReason: "toolUse" },
      );
    }
    const content = messages[0]?.content;
    if (typeof content === "string" && content.includes("现在能继续讨论吗")) {
      return fauxAssistantMessage([fauxText("可以继续讨论。")]);
    }
    return delegate("original-dispatch");
  }, {
    async run(request, { onSession, onEvent }) {
      requests.push(request);
      if (requests.length === 1) {
        await onSession("recoverable-session");
        await onEvent?.({ kind: "tool", text: observedTool });
        await onEvent?.({ kind: "tool_result", text: observedResult });
        running.resolve();
        await allowFailure.promise;
        return { summary: finished.summary, repositories: [{ ...frontend, tests: failure, testStatus: "failed" }] };
      }
      await onEvent?.({ kind: "result", text: "测试夹具已调整，登录测试通过。" });
      return { summary: finished.summary, repositories: [{ ...frontend, testStatus: "passed" }] };
    },
  });
  try {
    const original = await app.post(`@builder ${task}`);
    await app.waitForExit("chat_answer");
    await running.promise;
    const live = await app.trace(original.id);
    const liveTools = live.filter((event) => event.actor === "claude" && (event.kind === "tool" || event.kind === "tool_result"));
    expect(liveTools.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "tool", text: observedTool },
      { kind: "tool_result", text: observedResult },
    ]);
    expect(live.find((event) => event.kind === "dispatch")).toMatchObject({
      id: expect.any(String), at: expect.any(Number), actor: "builder", text: requests[0]?.task,
    });
    expect(await app.read()).toMatchObject({
      ok: true,
      value: [
        { id: original.id },
        { role: "builder", replyTo: original.id, codeTaskId: original.id, codeStatus: "running" },
      ],
    });

    const followUp = await app.post("@builder 现在能继续讨论吗", "小林");
    await app.waitForExit("chat_answer", 1);
    expect(await app.read()).toMatchObject({
      ok: true,
      value: expect.arrayContaining([expect.objectContaining({ replyTo: followUp.id, text: "可以继续讨论。" })]),
    });

    allowFailure.resolve();
    expect(await app.waitForExit("chat_code")).toMatchObject({ result: { ok: true, value: { path } } });
    expect(requests.map(({ id, sessionId }) => ({ id, sessionId }))).toEqual([
      { id: original.id, sessionId: undefined },
      { id: original.id, sessionId: "recoverable-session" },
    ]);
    expect(requests[0]?.task).toContain(task);
    expect(requests[1]?.task).toContain(correctiveTask);
    expect(recoveryInputs).toHaveLength(1);
    expect(recoveryInputs[0]).toContain(observedTool);
    expect(recoveryInputs[0]).toContain(observedResult);
    expect(recoveryInputs[0]).toContain(frontend.name);
    expect(recoveryInputs[0]).toContain(failure);
    const completed = await app.trace(original.id);
    const dispatches = completed.filter((event) => event.actor === "builder" && event.kind === "dispatch");
    expect(dispatches.map((event) => event.text)).toEqual(requests.map((request) => request.task));
    expect(completed.some((event) => event.kind === "error" && event.text.includes(failure))).toBe(true);
    expect(completed.some((event) => event.kind === "recovery" && event.text.includes(diagnosis))).toBe(true);
    expect(completed.some((event) => event.actor === "claude" && event.kind === "result" && event.text.includes("测试夹具已调整"))).toBe(true);
    expect(completed.some((event) => event.actor === "builder" && event.kind === "result" && event.text === finished.summary)).toBe(true);
    expect(await app.read()).toMatchObject({
      ok: true,
      value: expect.arrayContaining([expect.objectContaining({
        replyTo: original.id, codeTaskId: original.id, codeStatus: "done", artifacts: [`feat_x/code-${original.id}.diff`],
      })]),
    });
  } finally {
    allowFailure.resolve();
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});

test.each([
  ["认证错误直接请求人工处理", { code: "auth", retryable: false, attempts: 3, failure: "Claude 认证失败，请检查 API Key。", reason: /认证|凭据/u }],
  ["达到自动重试上限后询问人工", { code: "validation", retryable: true, attempts: 1, failure: "项目验证失败。", reason: /上限|次数|成本|预算/u }],
] as const)("%s", async (_name, problem) => {
  const root = await mkdtemp(join(tmpdir(), "builder-code-human-"));
  let runs = 0;
  let recoveryCalls = 0;
  const app = await boot(root, async ({ tools }) => {
    if (tools?.some((tool) => tool.name === "retry_code_task" || tool.name === "request_human")) {
      recoveryCalls++;
      throw new Error("这两类停顿应由宿主直接处理");
    }
    return delegate("initial");
  }, {
    async run() {
      runs++;
      throw new CodingFailure(problem.code, problem.retryable, problem.failure);
    },
  }, { codeMaxAttempts: problem.attempts });
  try {
    const original = await app.post(`@builder ${task}`);
    await app.waitForExit("chat_answer");
    await app.waitForExit("chat_code");
    expect(runs).toBe(1);
    expect(recoveryCalls).toBe(0);
    expect(await app.read()).toMatchObject({
      ok: true,
      value: [
        { id: original.id },
        { role: "builder", replyTo: original.id, codeTaskId: original.id, codeStatus: "needs_input", text: expect.stringMatching(problem.reason) },
      ],
    });
    const trace = await app.trace(original.id);
    expect(trace.some((event) => event.kind === "error" && event.text.includes(problem.failure))).toBe(true);
    expect(trace.filter((event) => event.kind === "dispatch")).toHaveLength(1);
  } finally {
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("发布人工处理结果时重启，复用已保存的决定并保留前一次执行的补丁", async () => {
  const root = await mkdtemp(join(tmpdir(), "builder-code-publish-restart-"));
  const allowResult = Promise.withResolvers<void>();
  const publishStarted = Promise.withResolvers<void>();
  const interruptPublish = Promise.withResolvers<void>();
  const failedTests = "登录加载状态的项目测试失败。";
  let attempts = 0;
  const first = await boot(root, async ({ tools }) => {
    if (tools?.some((tool) => tool.name === "retry_code_task")) {
      return fauxAssistantMessage(
        [fauxToolCall("retry_code_task", { task: "修复登录加载状态测试后继续。", reason: failedTests })],
        { stopReason: "toolUse" },
      );
    }
    return delegate("initial");
  }, {
    async run() {
      attempts++;
      if (attempts > 1) throw new CodingFailure("auth", false, "Claude 认证失败，请检查 API Key。");
      await allowResult.promise;
      return { summary: finished.summary, repositories: [{ ...frontend, tests: failedTests, testStatus: "failed" }] };
    },
  }, {
    codeMaxAttempts: 2,
    async beforeWorkspaceWrite(file, data) {
      if (file !== path || typeof data !== "string" || !data.includes('"codeStatus":"needs_input"')) return;
      publishStarted.resolve();
      await interruptPublish.promise;
      throw new Error("模拟写入聊天前关停");
    },
  });
  let current = first;
  try {
    const original = await first.post(`@builder ${task}`);
    await first.waitForExit("chat_answer");
    allowResult.resolve();
    await publishStarted.promise;
    expect(attempts).toBe(2);
    expect(await first.read()).toMatchObject({
      ok: true,
      value: [{ id: original.id }, { replyTo: original.id, codeStatus: "running" }],
    });
    await first.close();
    interruptPublish.resolve();

    let modelCalls = 0;
    let executorCalls = 0;
    current = await boot(root, async () => {
      modelCalls++;
      throw new Error("恢复已保存的人工决定不需要模型");
    }, {
      async run() {
        executorCalls++;
        throw new Error("恢复已保存的人工决定不需要再次执行代码任务");
      },
    });
    await current.waitForExit("chat_code");
    expect(modelCalls).toBe(0);
    expect(executorCalls).toBe(0);
    const artifact = `feat_x/code-${original.id}.diff`;
    expect(await current.read()).toMatchObject({
      ok: true,
      value: [
        { id: original.id },
        {
          replyTo: original.id, codeStatus: "needs_input", artifacts: [artifact],
          text: expect.stringContaining(failedTests),
        },
      ],
    });
    expect(new TextDecoder().decode(await current.workspace.read(artifact))).toBe(frontend.diff);
    const events = await current.trace(original.id);
    expect(events.filter((event) => event.kind === "error")).toHaveLength(2);
    expect(events.filter((event) => event.kind === "recovery")).toHaveLength(2);
  } finally {
    allowResult.resolve();
    interruptPublish.resolve();
    await current.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("主 Agent 诊断配置错误和无代码改动，再交付实际补丁", async () => {
  const root = await mkdtemp(join(tmpdir(), "builder-code-diagnose-"));
  const configurationError = "找不到所配置的登录项目。";
  const emptySummary = "已检查登录流程。";
  const diagnostics = [
    { task: "使用已绑定的 frontend 仓库，重新定位登录页面。", reason: "先纠正项目定位。" },
    { task: "实际修改登录按钮并生成补丁。", reason: "检查代码并没有交付修改。" },
  ];
  const contexts: string[] = [];
  const requests: string[] = [];
  const app = await boot(root, async ({ messages, tools }) => {
    if (!tools?.some((tool) => tool.name === "retry_code_task")) return delegate("initial");
    const correction = diagnostics[contexts.length];
    if (!correction) throw new Error("出现预期之外的第三次诊断");
    contexts.push(JSON.stringify(messages));
    return fauxAssistantMessage([fauxToolCall("retry_code_task", correction)], { stopReason: "toolUse" });
  }, {
    async run(request) {
      requests.push(request.task);
      if (requests.length === 1) throw new CodingFailure("configuration", false, configurationError);
      if (requests.length === 2) {
        return { summary: emptySummary, repositories: [{ ...frontend, diff: "" }] };
      }
      return { summary: finished.summary, repositories: [frontend] };
    },
  });
  try {
    const original = await app.post(`@builder ${task}`);
    await app.waitForExit("chat_answer");
    expect(await app.waitForExit("chat_code")).toMatchObject({ result: { ok: true, value: { path } } });
    expect(requests).toHaveLength(3);
    expect(requests.slice(1)).toEqual(diagnostics.map((diagnostic) => diagnostic.task));
    expect(contexts).toHaveLength(2);
    expect(contexts[0]).toContain(configurationError);
    expect(contexts[1]).toContain(emptySummary);
    expect(contexts[1]).toContain("no_changes");
    const trace = await app.trace(original.id);
    expect(trace.filter((event) => event.kind === "recovery").map((event) => event.text)).toEqual(
      diagnostics.map((diagnostic) => diagnostic.reason),
    );
    const artifact = `feat_x/code-${original.id}.diff`;
    expect(await app.read()).toMatchObject({
      ok: true,
      value: [
        { id: original.id },
        { replyTo: original.id, codeStatus: "done", artifacts: [artifact] },
      ],
    });
    expect(new TextDecoder().decode(await app.workspace.read(artifact))).toBe(frontend.diff);
  } finally {
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});
