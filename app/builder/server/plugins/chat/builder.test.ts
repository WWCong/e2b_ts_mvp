import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel, loadPlugin, type HarnessEvent, type Llm } from "stdlib";
import { localDir } from "stdlib/infra/volume";

const path = "feat_x/main.chat";
const modelPlugin = join(import.meta.dir, "../../../../mvp/server/plugins/model");

async function setup(complete: Llm["complete"]) {
  const root = await mkdtemp(join(tmpdir(), "builder-mention-"));
  const workspace = localDir(root);
  await workspace.open();
  await workspace.mkdir("feat_x");
  const kernel = new Kernel();
  const answers: HarnessEvent[] = [];
  kernel.events.subscribe((event) => {
    if (event.type === "run.exited" && event.operation === "chat_answer") answers.push(event);
  });
  await loadPlugin(kernel, modelPlugin, {}, { llm: { name: "test", complete } });
  await loadPlugin(kernel, import.meta.dir, {}, { workspace });
  await kernel.boot();
  const outside = kernel.outside("test");
  const run = (operation: string, input: unknown, caller = "小周") => kernel.reap(outside.submit(operation, input, caller));
  return {
    workspace,
    run,
    post: (text: string, caller?: string) => run("chat_post", { path, text }, caller),
    read: () => run("chat_read", { path }),
    async answer(index = 0) {
      for (const deadline = Date.now() + 1_000; !answers[index]; await Bun.sleep(1)) {
        if (Date.now() >= deadline) throw new Error("timed out waiting for chat_answer");
      }
      return answers[index];
    },
    async close() {
      await kernel.stop(0);
      await rm(root, { force: true, recursive: true });
    },
  };
}

test("@builder 处理时其他人仍能聊天，完成后引用原请求并链接产物", async () => {
  const releaseModel = Promise.withResolvers<void>();
  const requests: Parameters<Llm["complete"]>[0][] = [];
  const app = await setup(async (context) => {
    requests.push(context);
    if (requests.length === 1) {
      await releaseModel.promise;
      return fauxAssistantMessage([fauxToolCall("write_artifact", { name: "prd.md", content: "# 登录流程\n支持短信验证码。" })], {
        stopReason: "toolUse",
      });
    }
    return fauxAssistantMessage([fauxText("已写好登录流程。")]);
  });
  try {
    await app.run("chat_post", { path: "main.chat", text: "根目录里的独立讨论" });
    expect(await app.post("登录支持短信验证码")).toMatchObject({ ok: true, value: { author: "小周" } });
    expect(requests).toHaveLength(0);

    const posted = await app.post("@builder 把刚才定的流程写成 prd.md");
    expect(posted).toMatchObject({ ok: true, value: { path, builderStatus: "pending" } });
    if (!posted.ok) throw new Error(posted.reason);
    const { id } = posted.value as { id: string };
    expect(await app.post("我在补充另一个话题", "小林")).toMatchObject({ ok: true, value: { author: "小林" } });
    expect(await app.read()).toMatchObject({ ok: true, value: [expect.anything(), { id, builderStatus: "pending" }, { author: "小林" }] });

    releaseModel.resolve();
    expect(await app.answer()).toMatchObject({ result: { ok: true, value: { path } } });
    const context = JSON.stringify(requests[0]?.messages);
    expect(context).toContain("登录支持短信验证码");
    expect(context).toContain("把刚才定的流程写成 prd.md");
    expect(context).not.toContain("我在补充另一个话题");
    expect(context).not.toContain("根目录里的独立讨论");
    expect(await app.read()).toMatchObject({
      ok: true,
      value: [
        expect.anything(),
        { id, builderStatus: "done" },
        { author: "小林" },
        { role: "builder", replyTo: id, text: "已写好登录流程。", artifacts: ["feat_x/prd.md"] },
      ],
    });
    expect(new TextDecoder().decode(await app.workspace.read("feat_x/prd.md"))).toBe("# 登录流程\n支持短信验证码。");
  } finally {
    releaseModel.resolve();
    await app.close();
  }
});

test("模型失败后，原发起人可以重试同一条请求", async () => {
  let calls = 0;
  const app = await setup(async () => {
    if (++calls === 1) throw new Error("test model unavailable");
    return fauxAssistantMessage([fauxText("在的。")]);
  });
  try {
    const posted = await app.post("@builder 在吗？");
    if (!posted.ok) throw new Error(posted.reason);
    const { id } = posted.value as { id: string };
    await app.answer();
    expect(await app.read()).toMatchObject({ ok: true, value: [{ id, builderStatus: "failed" }] });
    expect(await app.run("chat_retry", { path, id }, "小林")).toMatchObject({ ok: false });
    const retries = await Promise.all([app.run("chat_retry", { path, id }), app.run("chat_retry", { path, id })]);
    expect(retries).toContainEqual({ ok: true, value: expect.objectContaining({ id, builderStatus: "pending" }) });
    await app.answer(1);
    expect(await app.read()).toMatchObject({ ok: true, value: [{ id, builderStatus: "done" }, { role: "builder", replyTo: id, text: "在的。" }] });
    expect(calls).toBe(2);
  } finally {
    await app.close();
  }
});

test("模型的文件操作限于发起请求的目录", async () => {
  const requests: Parameters<Llm["complete"]>[0][] = [];
  const app = await setup(async (context) => {
    requests.push(context);
    if (requests.length > 1) return fauxAssistantMessage([fauxText("只能操作当前目录里的文件。")]);
    return fauxAssistantMessage([
      fauxToolCall("read_artifact", { name: "../notes.md" }, { id: "read" }),
      fauxToolCall("write_artifact", { name: "../notes.md", content: "意外覆盖" }, { id: "write" }),
    ], { stopReason: "toolUse" });
  });
  try {
    await app.workspace.write("notes.md", "另一个目录的笔记");
    expect(await app.post("@builder 处理笔记")).toMatchObject({ ok: true });
    await app.answer();
    expect(JSON.stringify(requests.slice(1))).not.toContain("另一个目录的笔记");
    expect(new TextDecoder().decode(await app.workspace.read("notes.md"))).toBe("另一个目录的笔记");
  } finally {
    await app.close();
  }
});
