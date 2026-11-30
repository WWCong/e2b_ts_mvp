import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { callers } from "../infra/callers";
import { Kernel } from "../kernel/kernel";
import type { ParkInfo } from "../kernel/outside";
import { op } from "../kernel/plugin";
import { httpService, type HttpConfig } from "./http";
import type { Service } from "./service";

const services: Service[] = [];

afterEach(() => {
  for (const service of services.splice(0)) service.stop(true);
});

/** demo_ask 问一句（park）；demo_echo 回显；demo_fail 失败——这三个对外。demo_hidden 声明了 api 但没列进 expose；demo_secret 没声明 api */
async function setup(socket?: string, eventFilter?: HttpConfig["eventFilter"]) {
  socket ??= join(await mkdtemp(join(tmpdir(), "http-")), "h.sock");
  const kernel = new Kernel();
  kernel.use("demo", {
    operations: {
      ask: op({
        api: true,
        usage: "问一句",
        input: z.object({ q: z.string() }),
        output: z.string(),
        impl: (ctx, { q }) => ctx.park({ schema: z.toJSONSchema(z.string()), payload: q }),
      }),
      echo: op({ api: true, usage: "回显", input: z.object({ text: z.string() }), output: z.string(), impl: async (_ctx, { text }) => `echo: ${text}` }),
      fail: op({
        api: true,
        usage: "总是失败",
        input: z.object({}),
        output: z.string(),
        impl: async () => {
          throw new Error("坏了");
        },
      }),
      hidden: op({ api: true, usage: "没对外", input: z.object({}), output: z.string(), impl: async () => "hidden" }),
      secret: op({ input: z.object({}), impl: async () => "secret" }),
    },
  });
  const service = await httpService({ socket, expose: ["demo_ask", "demo_echo", "demo_fail"], eventFilter });
  services.push(service);
  await kernel.boot();
  service.listen({ outside: (origin) => kernel.outside(origin), subscribe: (fn) => kernel.events.subscribe(fn) });

  const request = (method: string, path: string, body?: unknown, init: RequestInit = {}) =>
    fetch(`http://harness${path}`, {
      unix: socket,
      method,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      headers: { "harness-client": "test" },
      ...init,
    });
  const get = async (path: string) => (await request("GET", path)).json();
  const parked = async () => {
    for (;;) {
      const parks = (await get("/parks")) as ParkInfo[];
      if (parks.length > 0) return parks[0]!;
      await Bun.sleep(1);
    }
  };
  return { kernel, service, socket, request, get, parked };
}

describe("HTTP 服务接口", () => {
  test.each([false, true])("SSE 可筛选内部事件，缺省保持原事件流（启用筛选 %s）", async (filtered) => {
    const eventFilter: HttpConfig["eventFilter"] = (event) => event.type !== "tree.recovered" &&
      !("operation" in event && event.operation.startsWith("model_")) &&
      !("target" in event && event.target.startsWith("model_"));
    const { kernel, request } = await setup(undefined, filtered ? eventFilter : undefined);
    const reader = (await request("GET", "/events")).body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    kernel.events.emit({ type: "run.exited", runId: "model", operation: "model_complete", result: { ok: true, value: { signature: "opaque-model-signature" } } });
    kernel.events.emit({ type: "run.spawned", runId: "root", step: 0, target: "model_complete", input: { hidden: "opaque-model-input" }, child: "model" });
    kernel.events.emit({ type: "tree.recovered", runId: "root", operation: "demo_echo", replayed: [], inflight: ["opaque-recovery-data"], artifactChanged: false });
    kernel.events.emit({ type: "run.logged", runId: "code", operation: "chat_code", level: "info", text: "visible-task-progress" });
    kernel.events.emit({ type: "run.exited", runId: "end", operation: "demo_echo", result: { ok: true, value: "events-finished" } });
    while (!text.includes("events-finished")) text += decoder.decode((await reader.read()).value);
    await reader.cancel();

    expect(text).toContain("visible-task-progress");
    expect(text).toContain("events-finished");
    for (const privateValue of ["opaque-model-signature", "opaque-model-input", "opaque-recovery-data"]) {
      expect(text.includes(privateValue)).toBe(!filtered);
    }
  });

  test("GET /operations：只列 expose 里的，带说明、入参与出参的 JSON Schema", async () => {
    const { get } = await setup();
    const operations = (await get("/operations")) as { name: string; usage?: string; input: unknown }[];

    expect(operations.map((o) => o.name)).toEqual(["demo_ask", "demo_echo", "demo_fail"]);
    expect(operations[0]).toMatchObject({ usage: "问一句", input: { type: "object", required: ["q"] }, output: { type: "string" } });
  });

  test("调用：等到结束返回 { runId, result } 并取走；被拒也是 200；请求不成立是 400，没对外的与没有的是 404", async () => {
    const { request, get } = await setup();

    const echo = await request("POST", "/operations/demo_echo", { text: "hi" });
    expect([echo.status, await echo.json()]).toEqual([200, { runId: expect.any(String), result: { ok: true, value: "echo: hi" } }]);
    expect(await get("/runs")).toEqual([]);

    const fail = await request("POST", "/operations/demo_fail");
    expect([fail.status, await fail.json()]).toMatchObject([200, { result: { ok: false, by: "demo_fail", reason: "坏了" } }]);

    for (const name of ["demo_hidden", "demo_secret", "demo_nope"]) {
      const res = await request("POST", `/operations/${name}`, {});
      expect([res.status, await res.json()]).toEqual([404, { error: `not exposed: ${name}` }]);
    }
    for (const [path, body, error] of [
      ["/operations/demo_echo", {}, "invalid input for demo_echo"],
      ["/operations/demo_echo", "{", "request body is not valid JSON"],
    ] as const) {
      const res = await request("POST", path, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(error);
    }
    expect((await request("GET", "/runs/nope")).status).toBe(404);
    expect((await request("GET", "/whatever")).status).toBe(404);
  });

  test("异步调用与回答问题：?async 立即返回 runId；/parks 列出问题，POST 回答；GET /runs/:id 取走结果", async () => {
    const { request, get, parked } = await setup();

    const submitted = await request("POST", "/operations/demo_ask?async", { q: "哪个？" });
    const { runId } = (await submitted.json()) as { runId: string };
    expect(submitted.status).toBe(202);
    expect(await get("/runs")).toEqual([{ runId, operation: "demo_ask", origin: "http:test", done: false }]);
    const park = await parked();
    expect(park).toEqual({ id: runId, root: runId, operation: "demo_ask", schema: z.toJSONSchema(z.string()), payload: "哪个？" });

    const wrong = await request("POST", `/parks/${park.id}`, { value: 1 });
    expect(wrong.status).toBe(400);
    expect((await request("POST", `/parks/${park.id}`, { value: "这个" })).status).toBe(200);
    expect(await get(`/runs/${runId}`)).toEqual({ runId, result: { ok: true, value: "这个" } });
    expect(await get("/runs")).toEqual([]);
    expect((await request("GET", `/runs/${runId}`)).status).toBe(404);
  });

  test("撤回：POST /parks/:id { withdraw }，调用以拒绝结束", async () => {
    const { request, get, parked } = await setup();
    const { runId } = (await (await request("POST", "/operations/demo_ask?async", { q: "哪个？" })).json()) as { runId: string };

    await request("POST", `/parks/${(await parked()).id}`, { withdraw: "不想答" });
    expect(await get(`/runs/${runId}`)).toEqual({ runId, result: { ok: false, by: "demo_ask", reason: "不想答", retryable: false } });
  });

  test("调用方等的途中断开：树照常跑完，结果留着，之后按 runId 取", async () => {
    const { request, get, parked } = await setup();
    const abort = new AbortController();
    const waiting = request("POST", "/operations/demo_ask", { q: "哪个？" }, { signal: abort.signal }).catch(() => "断开");

    const park = await parked();
    abort.abort();
    expect(await waiting).toBe("断开");
    await request("POST", `/parks/${park.id}`, { value: "这个" });
    await Bun.sleep(5);

    expect(await get("/runs")).toEqual([{ runId: park.root, operation: "demo_ask", origin: "http:test", done: true }]);
    expect(await get(`/runs/${park.root}`)).toEqual({ runId: park.root, result: { ok: true, value: "这个" } });
  });

  test("事件流：连上之后的事件逐条推送", async () => {
    const { request } = await setup();
    const reader = (await request("GET", "/events")).body!.getReader();
    const decoder = new TextDecoder();
    let text = "";

    const { runId } = (await (await request("POST", "/operations/demo_echo", { text: "hi" })).json()) as { runId: string };
    while (!text.includes('"run.reaped"')) text += decoder.decode((await reader.read()).value);
    const events = text
      .split("\n\n")
      .filter((block) => block.startsWith("data: "))
      .map((block) => JSON.parse(block.slice("data: ".length)) as { type: string; runId: string; origin?: string });
    expect(events.map((e) => [e.type, e.runId])).toEqual([
      ["run.started", runId],
      ["run.exited", runId],
      ["run.reaped", runId],
    ]);
    expect(events[0]!.origin).toBe("http:test");
    await reader.cancel();
  });

  test("调用者：配了 callers，请求带的 Bearer 令牌记进调用者的凭据，发起的树记下调用者；没带的没有调用者", async () => {
    const socket = join(await mkdtemp(join(tmpdir(), "http-")), "h.sock");
    const kernel = new Kernel();
    kernel.use("demo", {
      operations: { who: op({ api: true, usage: "是谁", input: z.object({}), output: z.string(), impl: async (ctx) => ctx.caller ?? "没人" }) },
    });
    const store = callers();
    const service = await httpService({ socket, expose: ["demo_who"], callers: store });
    services.push(service);
    await kernel.boot();
    service.listen({ outside: (origin) => kernel.outside(origin), subscribe: (fn) => kernel.events.subscribe(fn) });
    const who = async (headers: Record<string, string> = {}) =>
      ((await (await fetch("http://harness/operations/demo_who", { unix: socket, method: "POST", body: "{}", headers })).json()) as { result: { value: string } })
        .result.value;
    const token = `e30.${Buffer.from(JSON.stringify({ sub: "alice" })).toString("base64url")}.sig`;

    expect(await who({ authorization: `Bearer ${token}` })).toBe("alice");
    expect(await store.get("alice")).toBe(token);
    expect(await who()).toBe("没人");
  });

  test("每个调用者只看得到自己的树：runs、parks、回答问题、事件流；没带令牌的只看没有调用者的", async () => {
    const socket = join(await mkdtemp(join(tmpdir(), "http-")), "h.sock");
    const kernel = new Kernel();
    kernel.use("demo", {
      operations: {
        ask: op({ api: true, usage: "问", input: z.object({}), output: z.string(), impl: (ctx) => ctx.park({ schema: { type: "string" }, payload: "?" }) as Promise<string> }),
      },
    });
    const service = await httpService({ socket, expose: ["demo_ask"], callers: callers() });
    services.push(service);
    await kernel.boot();
    service.listen({ outside: (origin) => kernel.outside(origin), subscribe: (fn) => kernel.events.subscribe(fn) });
    const token = (sub: string) => `e30.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.sig`;
    const as = (sub?: string) => {
      const headers: Record<string, string> = sub ? { authorization: `Bearer ${token(sub)}` } : {};
      const request = (method: string, path: string, body?: unknown) =>
        fetch(`http://harness${path}`, { unix: socket, method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { request, get: async (path: string): Promise<unknown> => (await request("GET", path)).json() };
    };
    const [alice, bob, nobody] = [as("alice"), as("bob"), as()];
    // 各自开着事件流，最后看各自收到了什么
    const streams = await Promise.all([alice, bob, nobody].map(async (who) => (await who.request("GET", "/events")).body!.getReader()));

    const { runId } = (await (await alice.request("POST", "/operations/demo_ask?async", {})).json()) as { runId: string };
    while (((await alice.get("/parks")) as ParkInfo[]).length === 0) await Bun.sleep(1);
    expect(await alice.get("/runs")).toEqual([{ runId, operation: "demo_ask", origin: "http", caller: "alice", done: false }]);
    for (const other of [bob, nobody]) {
      expect(await other.get("/runs")).toEqual([]);
      expect(await other.get("/parks")).toEqual([]);
      expect(await (await other.request("POST", `/parks/${runId}`, { value: "替她答" })).json()).toEqual({ error: `not parked: ${runId}` });
      expect((await other.request("GET", `/runs/${runId}`)).status).toBe(404);
    }
    expect(await (await alice.request("POST", `/parks/${runId}`, { value: "好" })).json()).toEqual({ ok: true });
    expect(await alice.get(`/runs/${runId}`)).toEqual({ runId, result: { ok: true, value: "好" } });

    const decoder = new TextDecoder();
    const received = await Promise.all(
      streams.map(async (reader) => {
        let text = "";
        // 读到 alice 那棵树被取走，或等一小会儿（别人的流里什么也没有）
        const deadline = Date.now() + 200;
        while (!text.includes('"run.reaped"') && Date.now() < deadline) {
          const chunk = await Promise.race([reader.read(), Bun.sleep(20).then(() => undefined)]);
          if (chunk?.value) text += decoder.decode(chunk.value);
        }
        await reader.cancel();
        return text.split("\n\n").filter((b) => b.startsWith("data: ")).map((b) => JSON.parse(b.slice(6)) as { type: string; caller?: string });
      }),
    );
    expect(received[0]!.map((e) => e.type)).toEqual(["run.started", "park.opened", "park.closed", "run.exited", "run.reaped"]);
    expect(received[0]!.every((e) => e.caller === "alice")).toBe(true);
    expect(received[1]).toEqual([]);
    expect(received[2]).toEqual([]);
  });

  test("静态文件：按路径前缀交出目录里的文件，目录交 index.html；越出目录的、没有的是 404；服务接口自己的路由照旧", async () => {
    const base = await mkdtemp(join(tmpdir(), "http-files-"));
    const [ui, tree, outside] = ["ui", "tree", "outside"].map((d) => join(base, d)) as [string, string, string];
    for (const d of [ui, tree, outside]) mkdirSync(d);
    writeFileSync(join(ui, "index.html"), "<h1>首页</h1>");
    writeFileSync(join(tree, "prd.md"), "# PRD");
    writeFileSync(join(outside, "secret.txt"), "机密");
    symlinkSync(outside, join(tree, "link"));
    const socket = join(base, "h.sock");
    const kernel = new Kernel();
    kernel.use("demo", { operations: { echo: op({ api: true, usage: "回显", input: z.object({}), output: z.string(), impl: async () => "hi" }) } });
    const service = await httpService({ socket, expose: ["demo_echo"], files: { "/": ui, "/tree/": tree } });
    services.push(service);
    await kernel.boot();
    service.listen({ outside: (origin) => kernel.outside(origin), subscribe: (fn) => kernel.events.subscribe(fn) });
    const get = (path: string) => fetch(`http://harness${path}`, { unix: socket });

    expect(await (await get("/")).text()).toBe("<h1>首页</h1>");
    const md = await get("/tree/prd.md");
    expect([md.status, await md.text()]).toEqual([200, "# PRD"]);
    for (const path of ["/tree/link/secret.txt", "/tree/nope.md", "/tree/", "/nope.html"]) expect((await get(path)).status).toBe(404);
    expect((await (await get("/operations")).json()) as unknown[]).toHaveLength(1);
  });

  test("callerHeader：调用者是网关带来的请求头；visibility all：谁都看得到所有的树与事件", async () => {
    const socket = join(await mkdtemp(join(tmpdir(), "http-")), "h.sock");
    const kernel = new Kernel();
    kernel.use("demo", {
      operations: {
        ask: op({ api: true, usage: "问", input: z.object({}), output: z.string(), impl: async (ctx) => `${ctx.caller}: ${await ctx.park({ schema: { type: "string" }, payload: "?" })}` }),
      },
    });
    const service = await httpService({ socket, expose: ["demo_ask"], callerHeader: "x-user", visibility: "all" });
    services.push(service);
    await kernel.boot();
    service.listen({ outside: (origin) => kernel.outside(origin), subscribe: (fn) => kernel.events.subscribe(fn) });
    const as = (user: string) => (method: string, path: string, body?: unknown) =>
      fetch(`http://harness${path}`, { unix: socket, method, headers: { "x-user": user }, body: body === undefined ? undefined : JSON.stringify(body) });
    const [alice, bob] = [as("alice"), as("bob")];
    const reader = (await bob("GET", "/events")).body!.getReader();

    const { runId } = (await (await alice("POST", "/operations/demo_ask?async", {})).json()) as { runId: string };
    while (((await (await bob("GET", "/parks")).json()) as ParkInfo[]).length === 0) await Bun.sleep(1);
    expect(await (await bob("POST", `/parks/${runId}`, { value: "替她答" })).json()).toEqual({ ok: true });
    expect(await (await bob("GET", `/runs/${runId}`)).json()).toEqual({ runId, result: { ok: true, value: "alice: 替她答" } });

    let text = "";
    while (!text.includes('"run.reaped"')) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(text).toContain('"caller":"alice"');
    // 请求头只能放 ASCII：非 ASCII 的名字按 URI 编码带来
    const named = (await (await as(encodeURIComponent("张三"))("POST", "/operations/demo_ask?async", {})).json()) as { runId: string };
    expect((await (await bob("GET", "/runs")).json()) as unknown[]).toContainEqual(expect.objectContaining({ runId: named.runId, caller: "张三" }));
  });

  test("socket 已有活着的服务：报错，不去动它；上次留下的死 socket 文件删掉再监听；关停完删掉 socket 文件", async () => {
    const { socket, service } = await setup();
    expect(httpService({ socket, expose: [] })).rejects.toThrow(`a harness is already serving on ${socket}`);

    service.stop(true);
    expect(existsSync(socket)).toBe(false);
    writeFileSync(socket, "");
    const { get } = await setup(socket);
    expect(await get("/runs")).toEqual([]);
  });
});
