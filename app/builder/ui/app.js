// builder 的起步网页：左边树、中间产物、右边当前结构的聊天。
// 只经服务接口用 Harness：调 tree_*、chat_* 这几个 Operation，订阅事件流实时更新。builder 以后可以自己改这个页面。

const USER_HEADER = "x-builder-user";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const composer = $("text");
const mentionButton = $("mention");
const mentionText = "@builder";

const state = {
  name: localStorage.getItem("builder.name") || "",
  /** 整棵树（tree_list 的结果） */
  tree: null,
  /** 路径 → { kind: "structure" | "artifact" | "chat", node } */
  index: new Map(),
  /** 选中的：结构、产物或聊天的路径（根是 ""） */
  selected: "",
  /** 正在查看的代码任务，含所属聊天，供深链接与事件刷新使用 */
  task: null,
  /** 右边显示的聊天 */
  chat: null,
  messages: [],
  collapsed: new Set(),
};

/** 调一个 Operation：被拒或请求不成立都抛异常 */
async function call(name, input = {}) {
  const res = await fetch(`/operations/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", "harness-client": "web", [USER_HEADER]: encodeURIComponent(state.name) },
    body: JSON.stringify(input),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  if (!body.result.ok) throw new Error(`${body.result.by}: ${body.result.reason}`);
  return body.result.value;
}

// ---- 名字：本机开发时自己填；经网关时网关带上身份 ----
function askName() {
  const name = prompt("你的名字（会显示在聊天里）", state.name)?.trim();
  if (name) {
    state.name = name;
    localStorage.setItem("builder.name", name);
  }
  $("me").textContent = state.name || "填名字";
}

// ---- 树 ----
let treeRequest = 0;
let renderedTreeRequest = 0;
async function loadTree() {
  const request = ++treeRequest;
  const tree = await call("tree_list");
  if (request < renderedTreeRequest) return;
  renderedTreeRequest = request;
  state.tree = tree;
  state.index.clear();
  const walk = (s) => {
    // 每个结构都有主聊天：还没人说过话时文件还没有，也照样列出来
    if (!s.chats.some((c) => c.name === "main")) s.chats.unshift({ name: "main", path: mainChatOf(s.path) });
    state.index.set(s.path, { kind: "structure", node: s });
    for (const c of s.chats) state.index.set(c.path, { kind: "chat", node: c });
    for (const a of s.artifacts) state.index.set(a.path, { kind: "artifact", node: a });
    s.structures.forEach(walk);
  };
  walk(state.tree);
  renderTree();
  const kind = state.index.get(state.selected)?.kind;
  if (kind === "structure" || kind === "chat") await renderView(state.selected, kind);
}

function icon(name) {
  if (name.endsWith(".html")) return "▣";
  if (name.endsWith(".md")) return "≡";
  return "·";
}

function renderTree() {
  const row = (path, label, ic, extra = "") =>
    `<div class="row${state.selected === path ? " selected" : ""}" data-path="${esc(path)}"><span class="icon">${ic}</span><span>${esc(label)}</span>${extra}</div>`;
  const structure = (s) => {
    const open = !state.collapsed.has(s.path);
    const add = `<button class="add" data-add="${esc(s.path)}" title="新建子结构">＋</button>`;
    const items = [
      ...s.chats.map((c) => `<li>${row(c.path, c.name === "main" ? "主聊天" : c.name, "💬")}</li>`),
      ...s.artifacts.map((a) => `<li>${row(a.path, a.name, icon(a.name))}</li>`),
      ...s.structures.map((c) => `<li class="structure">${structure(c)}</li>`),
    ];
    return `${row(s.path, s.path ? s.name : "（根）", open ? "▾" : "▸", add)}${open ? `<ul>${items.join("")}</ul>` : ""}`;
  };
  $("tree").innerHTML = `<ul><li class="structure">${structure(state.tree)}</li></ul>`;
}

$("tree").addEventListener("click", async (ev) => {
  const add = ev.target.closest("[data-add]");
  if (add) {
    const name = prompt("子结构的名字（字母、数字、_ 与 -）")?.trim();
    if (!name) return;
    try {
      select(await call("tree_create", { parent: add.dataset.add, name }));
    } catch (err) {
      alert(err.message);
    }
    return;
  }
  const row = ev.target.closest("[data-path]");
  if (!row) return;
  const path = row.dataset.path;
  // 点已选中的结构：收起或展开
  if (state.index.get(path)?.kind === "structure" && state.selected === path) {
    state.collapsed.has(path) ? state.collapsed.delete(path) : state.collapsed.add(path);
    renderTree();
    return;
  }
  select(path);
});

// ---- 选中：中间显示什么，右边是哪个聊天 ----
const parentOf = (path) => path.split("/").slice(0, -1).join("/");
const mainChatOf = (structure) => (structure ? `${structure}/main.chat` : "main.chat");

function select(path) {
  state.task = null;
  $("workspace").hidden = false;
  $("task-detail").hidden = true;
  state.selected = path;
  history.replaceState(null, "", `#${encodeURIComponent(path)}`);
  const found = state.index.get(path);
  const kind = found?.kind ?? "structure";
  const structure = kind === "structure" ? path : parentOf(path);
  $("where").textContent = path || "（根）";
  renderTree();
  renderView(path, kind).catch(console.error);
  openChat(kind === "chat" ? path : mainChatOf(structure)).catch(console.error);
}

let viewRequest = 0;
async function renderView(path, kind) {
  const request = ++viewRequest;
  const view = $("view");
  if (kind === "structure" || kind === "chat") {
    const s = state.index.get(kind === "chat" ? parentOf(path) : path)?.node ?? state.tree;
    const list = (items) => (items.length ? `<ul>${items.map((a) => `<li><a href="#${encodeURIComponent(a.path)}">${esc(a.name)}</a></li>`).join("")}</ul>` : `<p class="empty">还没有</p>`);
    view.innerHTML = `<div class="doc overview"><h2>${esc(s.path || "（根）")}</h2><h3>产物</h3>${list(s.artifacts)}<h3>子结构</h3>${list(s.structures)}</div>`;
    return;
  }
  const url = `/tree/${path.split("/").map(encodeURIComponent).join("/")}`;
  if (path.endsWith(".html")) {
    view.innerHTML = `<iframe src="${esc(url)}" title="${esc(path)}"></iframe>`;
    return;
  }
  const text = await (await fetch(url, { cache: "no-cache" })).text();
  if (request !== viewRequest) return;
  view.innerHTML = path.endsWith(".md")
    ? `<div class="doc">${DOMPurify.sanitize(marked.parse(text))}</div>`
    : `<div class="doc"><pre>${esc(text)}</pre></div>`;
}

function taskHref(path, id) {
  return `#task?${new URLSearchParams({ chat: path, id })}`;
}

function readRoute() {
  if (location.hash.startsWith("#task?")) {
    const params = new URLSearchParams(location.hash.slice(6));
    const path = params.get("chat");
    const id = params.get("id");
    if (path && /(^|\/)[\p{L}\p{N}_-]+\.chat$/u.test(path) && /^[a-f0-9-]{36}$/i.test(id ?? "") &&
      path.split("/").every((part) => part && !part.startsWith("."))) return { path, id };
    return { invalidTask: true };
  }
  try {
    return { selected: decodeURIComponent(location.hash.slice(1)) };
  } catch {
    return { selected: "" };
  }
}

async function navigate() {
  const hash = location.hash;
  const route = readRoute();
  if (route.path) {
    await openTask(route.path, route.id);
    return;
  }
  if (route.invalidTask) {
    state.task = null;
    $("workspace").hidden = true;
    $("task-detail").hidden = false;
    $("task-detail").innerHTML = '<div class="task-page"><a href="#">← 返回主聊天</a><p role="alert">任务链接不完整或无效</p></div>';
    return;
  }
  if (!state.index.has(route.selected)) await loadTree();
  if (location.hash === hash) select(state.index.has(route.selected) ? route.selected : "");
}

window.addEventListener("hashchange", () => navigate().catch(console.error));

// ---- 聊天 ----
let chatRequest = 0;
async function openChat(path) {
  if (state.chat === path) return;
  state.chat = path;
  const structure = parentOf(path);
  const name = path.split("/").at(-1).replace(/\.chat$/, "");
  $("chat-head").innerHTML = `${esc(name === "main" ? "主聊天" : name)}<small>${esc(structure || "（根）")}</small>`;
  state.messages = [];
  renderMessages();
  updateMention();
  await refreshChat(path);
}

async function refreshChat(path) {
  if (path !== state.chat) return;
  const request = ++chatRequest;
  const messages = await call("chat_read", { path });
  if (request !== chatRequest || path !== state.chat) return;
  // 保留读取期间从事件流收到的新消息，已存盘的同一条消息以读取结果为准。
  const saved = new Set(messages.map((message) => message.id));
  state.messages = [...messages, ...state.messages.filter((message) => !saved.has(message.id))];
  renderMessages();
  if (state.task) renderTask(traceFor(state.task.path, state.task.id));
}

function renderMessages() {
  const list = $("messages");
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const byId = new Map(state.messages.map((m) => [m.id, m]));
  list.innerHTML = state.messages.length
    ? state.messages.map((m) => renderMessage(m, byId.get(m.replyTo))).join("")
    : `<li class="empty">还没人说话</li>`;
  if (atBottom) list.scrollTop = list.scrollHeight;
}

const retrying = new Set();
const traces = new Map();

function traceFor(path, id) {
  const key = JSON.stringify([path, id]);
  if (!traces.has(key)) traces.set(key, { path, id, events: [], loaded: false, loading: false, dirty: false, error: "", task: null });
  return traces.get(key);
}

const actorLabels = { builder: "主 Agent · Builder", claude: "子 Agent · Claude Code", system: "系统" };
const eventLabels = {
  dispatch: "派单", thinking: "思考", message: "消息", tool: "工具调用", tool_result: "工具结果",
  error: "错误", recovery: "恢复处理", status: "状态", result: "结果", report: "同步主聊天",
};
const taskStatuses = { running: "执行中", done: "已完成", failed: "执行失败", needs_input: "等待确认" };
const taskIdOf = (message) => message.codeTaskId ?? (message.codeStatus ? message.replyTo : null);

function taskMessages(id) {
  return state.messages.filter((message) => taskIdOf(message) === id);
}

function taskTitle(message, quoted) {
  return message.codeTitle || quoted?.text.replace(/^@builder\s*/i, "") || "代码任务";
}

function renderTaskLink(message, quoted) {
  const id = taskIdOf(message);
  if (!id) return "";
  const href = taskHref(state.chat, id);
  if (message.codeMessage !== "card") return `<a class="task-detail-link" href="${esc(href)}">查看任务详情</a>`;
  const latest = taskMessages(id).findLast((item) => item.codeStatus);
  const status = taskStatuses[latest?.codeStatus ?? message.codeStatus] || "代码任务";
  return `<a class="task-card" href="${esc(href)}"><span class="task-card-title">${esc(taskTitle(message, quoted))}</span><span class="task-card-status">${esc(status)}<span aria-hidden="true"> →</span></span></a>`;
}

function traceContent(trace) {
  if (trace.error) return `<div class="trace-error" role="alert">${esc(trace.error)} <button class="retry" type="button" data-load-trace>重新加载</button></div>`;
  if (!trace.loaded) return '<p class="trace-empty" role="status">正在读取执行记录…</p>';
  if (!trace.events.length) return '<p class="trace-empty">还没有执行记录</p>';
  return `<ol class="trace-events" aria-label="代码任务执行时间线">${trace.events.map((event) => {
    const at = new Date(event.at).toLocaleString("zh-CN", { hour12: false });
    return `<li><div class="trace-meta"><strong>${esc(actorLabels[event.actor] ?? event.actor)}</strong><span>${esc(eventLabels[event.kind] ?? event.kind)}</span><time>${esc(at)}</time></div><pre>${esc(event.text)}</pre></li>`;
  }).join("")}</ol>`;
}

function viewingTrace(trace) {
  return state.task?.path === trace.path && state.task.id === trace.id;
}

function renderTask(trace) {
  if (!viewingTrace(trace)) return;
  const page = $("task-detail");
  const key = JSON.stringify([trace.path, trace.id]);
  const atBottom = page.dataset.task === key && page.dataset.loaded === "true" &&
    page.scrollHeight - page.scrollTop - page.clientHeight < 60;
  const messages = state.chat === trace.path ? taskMessages(trace.id) : [];
  const original = trace.task?.request ??
    (state.chat === trace.path ? state.messages.find((message) => message.id === trace.id) : null);
  const latest = messages.findLast((message) => message.codeStatus);
  const title = trace.task?.title || messages.find((message) => message.codeTitle)?.codeTitle || taskTitle({}, original);
  const status = trace.task?.status ?? latest?.codeStatus;
  const artifacts = trace.task?.artifacts ?? latest?.artifacts ?? [];
  const links = artifacts.map((path) => `<li><a href="#${encodeURIComponent(path)}">打开 ${esc(path.split("/").at(-1))}</a></li>`).join("");
  page.innerHTML = `<div class="task-page"><a class="task-back" href="#${encodeURIComponent(trace.path)}">← 返回主聊天</a><div class="task-heading"><h1>${esc(title)}</h1><span class="task-state" role="status">${esc(taskStatuses[status] || "读取中")}</span></div><p class="task-room">${esc(parentOf(trace.path) || "（根）")} / ${esc(trace.path.split("/").at(-1))}</p><section class="task-context"><h2>原始请求</h2>${original?.author ? `<div class="trace-meta"><strong>${esc(original.author)}</strong></div>` : ""}<div class="text">${esc(original?.text || (trace.loaded ? "此聊天中未找到原始请求" : "正在读取原始请求…"))}</div></section>${links ? `<ul class="reply-artifacts task-artifacts">${links}</ul>` : ""}<section class="task-execution"><h2>执行记录</h2>${traceContent(trace)}</section></div>`;
  page.dataset.task = key;
  page.dataset.loaded = String(trace.loaded);
  if (atBottom) page.scrollTop = page.scrollHeight;
}

async function openTask(path, id) {
  const changed = state.task?.path !== path || state.task.id !== id;
  state.task = { path, id };
  ++viewRequest;
  $("workspace").hidden = true;
  $("task-detail").hidden = false;
  if (changed) {
    $("task-detail").dataset.task = "";
    $("task-detail").scrollTop = 0;
  }
  $("where").textContent = `${parentOf(path) || "（根）"} / 代码任务`;
  const trace = traceFor(path, id);
  renderTask(trace);
  const chat = openChat(path).then(() => renderTask(trace));
  await Promise.all([chat, refreshTrace(trace)]);
}

async function refreshTrace(trace) {
  if (trace.loading) {
    trace.dirty = true;
    return;
  }
  trace.loading = true;
  do {
    trace.dirty = false;
    try {
      const result = await call("chat_trace", { path: trace.path, id: trace.id });
      trace.events = result.events;
      trace.task = result.task ?? null;
      trace.loaded = true;
      trace.error = "";
    } catch (err) {
      trace.error = err.message || "执行记录加载失败";
    }
    renderTask(trace);
  } while (trace.dirty && viewingTrace(trace));
  trace.loading = false;
}

async function refreshActiveTask() {
  if (state.task) await refreshTrace(traceFor(state.task.path, state.task.id));
}

$("task-detail").addEventListener("click", (ev) => {
  if (ev.target.closest("[data-load-trace]")) refreshActiveTask();
});

function renderMessage(message, quoted) {
  const at = new Date(message.at).toLocaleString("zh-CN", { hour12: false });
  const mine = state.name && message.author === state.name;
  const kind = message.role === "builder" ? " builder" : mine ? " mine" : "";
  const quote = quoted && message.codeMessage !== "card"
    ? `<blockquote class="reply-quote"><strong>${esc(quoted.author)}</strong><div class="text">${esc(quoted.text)}</div></blockquote>`
    : "";
  const artifacts = message.artifacts?.map((path) =>
    `<li><a href="#${encodeURIComponent(path)}" data-artifact="${esc(path)}" title="${esc(path)}">打开 ${esc(path.split("/").at(-1))}</a></li>`).join("");
  const links = artifacts ? `<ul class="reply-artifacts">${artifacts}</ul>` : "";
  let status = "";
  if (message.builderStatus === "pending") status = `<div class="reply-status">builder 正在处理…</div>`;
  if (message.builderStatus === "failed") {
    const retry = mine
      ? ` <button type="button" class="retry" data-retry="${esc(message.id)}"${retrying.has(message.id) ? " disabled" : ""}>重试</button>`
      : "";
    status = `<div class="reply-status">builder 回复失败${retry}</div>`;
  }
  return `<li class="message${kind}"><span class="who">${esc(message.author)}</span><time>${esc(at)}</time>${quote}<div class="text">${esc(message.text)}</div>${links}${status}${renderTaskLink(message, quoted)}</li>`;
}

$("say").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const text = composer.value.trim();
  if (!text) return;
  if (!state.name) askName();
  if (!state.name) return;
  const path = state.chat;
  composer.value = "";
  updateMention();
  try {
    const message = await call("chat_post", { path, text });
    receive(message);
  } catch (err) {
    if (path === state.chat && !composer.value) {
      composer.value = text;
      updateMention();
    }
    alert(err.message);
  }
});

$("messages").addEventListener("click", async (ev) => {
  const artifact = ev.target.closest("[data-artifact]");
  if (artifact?.dataset.artifact === state.selected && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey) {
    ev.preventDefault();
    const kind = state.index.get(state.selected)?.kind;
    if (kind) renderView(state.selected, kind).catch(console.error);
  }

  const retry = ev.target.closest("[data-retry]");
  if (!retry || retrying.has(retry.dataset.retry)) return;
  const id = retry.dataset.retry;
  const path = state.chat;
  retrying.add(id);
  retry.disabled = true;
  try {
    await call("chat_retry", { path, id });
    await refreshChat(path);
  } catch (err) {
    alert(err.message);
  } finally {
    retrying.delete(id);
    if (path === state.chat) renderMessages();
  }
});

function mentionRange() {
  if (state.chat?.split("/").at(-1) !== "main.chat" || composer.selectionStart !== composer.selectionEnd) return null;
  const cursor = composer.selectionStart;
  const prefix = /(?:^|[^\w@])(@[a-z]*)$/i.exec(composer.value.slice(0, cursor))?.[1];
  if (!prefix || prefix.length === mentionText.length || !mentionText.startsWith(prefix.toLowerCase())) return null;
  const suffix = /^[a-z]*/i.exec(composer.value.slice(cursor))[0];
  return { start: cursor - prefix.length, end: cursor + suffix.length };
}

function updateMention() {
  mentionButton.hidden = !mentionRange();
}

function chooseMention() {
  const range = mentionRange();
  if (!range) return;
  const end = composer.value[range.end] === " " ? range.end + 1 : range.end;
  composer.setRangeText(`${mentionText} `, range.start, end, "end");
  composer.focus();
  updateMention();
}

composer.addEventListener("input", (ev) => {
  if (!ev.isComposing) updateMention();
});
for (const event of ["focus", "click", "compositionend"]) composer.addEventListener(event, updateMention);
composer.addEventListener("keyup", (ev) => {
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(ev.key)) updateMention();
});
$("say").addEventListener("focusout", (ev) => {
  if (!$("say").contains(ev.relatedTarget)) mentionButton.hidden = true;
});
mentionButton.addEventListener("click", chooseMention);
mentionButton.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" || ev.key === "ArrowUp") {
    ev.preventDefault();
    composer.focus();
    if (ev.key === "Escape") mentionButton.hidden = true;
  }
});
composer.addEventListener("keydown", (ev) => {
  if (ev.isComposing) return;
  if (ev.key === "Escape" && !mentionButton.hidden) {
    ev.preventDefault();
    mentionButton.hidden = true;
  } else if (ev.key === "ArrowDown" && !mentionButton.hidden) {
    ev.preventDefault();
    mentionButton.focus();
  } else if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    if (mentionButton.hidden) $("say").requestSubmit();
    else chooseMention();
  }
});

/** 收到一条消息（自己发的、或事件流推来的别人的）：是当前聊天的就显示，按 id 去重 */
function receive(message) {
  if (message.path !== state.chat || state.messages.some((m) => m.id === message.id)) return;
  state.messages.push(message);
  renderMessages();
}

// ---- 事件流：别人说的话、树的变化 ----
let progressTimer;
const progressTasks = new Map();

function queueProgress(progress) {
  if (progress.path !== state.chat) return;
  progressTasks.set(JSON.stringify([progress.path, progress.id]), progress);
  if (progressTimer) return;
  progressTimer = setTimeout(async () => {
    progressTimer = undefined;
    const updates = [...progressTasks.values()];
    progressTasks.clear();
    const path = state.chat;
    const ids = updates.filter((update) => update.path === path).map((update) => update.id);
    if (!ids.length) return;
    try {
      await refreshChat(path);
      if (state.task?.path === path && ids.includes(state.task.id)) await refreshActiveTask();
    } catch (err) {
      console.error(err);
    }
  }, 180);
}

function listen() {
  const events = new EventSource("/events");
  events.onopen = () => {
    Promise.all([loadTree(), refreshChat(state.chat)]).then(refreshActiveTask).catch(console.error);
  };
  events.onmessage = async (ev) => {
    try {
      const event = JSON.parse(ev.data);
      if (event.type === "run.logged" && ["chat_code", "chat_delegate", "chat_recover"].includes(event.operation)) {
        const progress = JSON.parse(event.text);
        if (progress.type === "code.progress") queueProgress(progress);
        return;
      }
      if (event.type !== "run.exited" || !event.result.ok) return;
      const value = event.result.value;
      if (event.operation === "chat_post") {
        receive(value);
        // 第一次在某个聊天里说话，树里多出这个聊天
        if (!state.index.has(value.path)) await loadTree();
      } else if (event.operation === "chat_retry" || event.operation === "chat_delegate") {
        await refreshChat(value.path);
      } else if (event.operation === "chat_answer" || event.operation === "chat_code") {
        await Promise.all([loadTree(), refreshChat(value.path)]);
        await refreshActiveTask();
      } else if (event.operation === "tree_create") {
        await loadTree();
      }
    } catch (err) {
      console.error(err);
    }
  };
}

$("me").addEventListener("click", () => {
  askName();
  renderMessages();
});
$("me").textContent = state.name || "填名字";
await loadTree();
await navigate();
listen();
