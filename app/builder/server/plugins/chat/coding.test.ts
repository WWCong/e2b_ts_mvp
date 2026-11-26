import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel, loadPlugin, type HarnessEvent, type Llm } from "stdlib";
import { localDir } from "stdlib/infra/volume";
import type { CodingExecutor, CodingRequest, CodingResult } from "../../coding";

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

async function boot(root: string, complete: Llm["complete"], coding?: CodingExecutor, codeRepositories?: string[]) {
  const workspace = localDir(join(root, "tree"));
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
  await loadPlugin(kernel, import.meta.dir, { coding, codeRepositories }, { workspace, state });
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
    finished.repositories.map((repo) => repo.name),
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

test("重启时后台代码任务使用已持久化的会话 ID 恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "builder-code-restart-"));
  const sessionSaved = Promise.withResolvers<void>();
  const first = await boot(root, async ({ messages }) => messages.length === 1 ? delegate("first-run") : fauxAssistantMessage([fauxText("已委派。")]), {
    async run(_request, { signal, onSession }) {
      await onSession("session-for-code-task");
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
      async run(request) {
        resumedRequests.push(request);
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
  } finally {
    await current.close();
    await rm(root, { force: true, recursive: true });
  }
});
