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
  collapsedTaskGroups: new Set(),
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
  if ($("task-detail").hidden && (kind === "structure" || kind === "chat")) await renderView(state.selected, kind);
}

function icon(name) {
  if (name.endsWith(".html")) return "▣";
  if (name.endsWith(".md")) return "≡";
  return "·";
}

function renderTree() {
  const selected = (path) => $("task-detail").hidden && state.selected === path;
  const row = (path, label, ic, extra = "") => {
    const attrs = `class="row${selected(path) ? " selected" : ""}" data-path="${esc(path)}"`;
    const content = `<span class="icon" aria-hidden="true">${ic}</span><span class="row-title">${esc(label)}</span>`;
    if (extra) return `<div ${attrs}>${content}${extra}</div>`;
    return `<a ${attrs} href="#${encodeURIComponent(path)}"${selected(path) ? ' aria-current="page"' : ""}>${content}</a>`;
  };
  const chatBranch = (chat) => {
    const room = row(chat.path, chat.name === "main" ? "主聊天" : chat.name, "💬");
    if (!chat.tasks?.length) return `<li>${room}</li>`;
    const open = !state.collapsedTaskGroups.has(chat.path);
    const tasks = open ? chat.tasks.map(({ id, title, status }) => {
      const current = state.task?.path === chat.path && state.task.id === id;
      return `<li><a class="row tree-task${current ? " selected" : ""}" href="${esc(taskHref(chat.path, id))}" data-task-id="${esc(id)}" title="${esc(title)}"${current ? ' aria-current="page"' : ""}><span class="row-title">${esc(title)}</span><small data-status="${esc(status)}">${esc(taskStatuses[status] || status)}</small></a></li>`;
    }).join("") : "";
    return `<li>${room}<ul><li><button class="row task-group" type="button" data-task-group="${esc(chat.path)}" aria-expanded="${open}"><span class="icon" aria-hidden="true">${open ? "▾" : "▸"}</span>后台任务</button>${open ? `<ul>${tasks}</ul>` : ""}</li></ul></li>`;
  };
  const structure = (s) => {
    const open = !state.collapsed.has(s.path);
    const add = `<button class="add" data-add="${esc(s.path)}" title="新建子结构">＋</button>`;
    const items = [
      ...s.chats.map(chatBranch),
      ...s.artifacts.map((a) => `<li>${row(a.path, a.name, icon(a.name))}</li>`),
      ...s.structures.map((c) => `<li class="structure">${structure(c)}</li>`),
    ];
    return `${row(s.path, s.path ? s.name : "（根）", open ? "▾" : "▸", add)}${open ? `<ul>${items.join("")}</ul>` : ""}`;
  };
  $("tree").innerHTML = `<ul><li class="structure">${structure(state.tree)}</li></ul>`;
}

$("tree").addEventListener("click", async (ev) => {
  const group = ev.target.closest("[data-task-group]");
  if (group) {
    const path = group.dataset.taskGroup;
    if (state.collapsedTaskGroups.has(path)) state.collapsedTaskGroups.delete(path);
    else state.collapsedTaskGroups.add(path);
    renderTree();
    $("tree").querySelector(`[data-task-group="${CSS.escape(path)}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (ev.target.closest("a")) return;
  const add = ev.target.closest("[data-add]");
  if (add) {
    const name = prompt("子结构的名字（字母、数字、_ 与 -）")?.trim();
    if (!name) return;
    try {
      location.hash = encodeURIComponent(await call("tree_create", { parent: add.dataset.add, name }));
    } catch (err) {
      alert(err.message);
    }
    return;
  }
  const row = ev.target.closest("[data-path]");
  if (!row) return;
  const path = row.dataset.path;
  // 点已选中的结构：收起或展开
  if ($("task-detail").hidden && state.index.get(path)?.kind === "structure" && state.selected === path) {
    state.collapsed.has(path) ? state.collapsed.delete(path) : state.collapsed.add(path);
    renderTree();
    return;
  }
  location.hash = encodeURIComponent(path);
});

// ---- 选中：中间显示什么，右边是哪个聊天 ----
const parentOf = (path) => path.split("/").slice(0, -1).join("/");
const mainChatOf = (structure) => (structure ? `${structure}/main.chat` : "main.chat");

function showTaskPane(open) {
  if (open) state.chat = null;
  $("workspace").classList.toggle("task-open", open);
  $("chat").hidden = open;
  $("view").hidden = open;
  $("task-detail").hidden = !open;
}

function expandAncestors(path) {
  while (path) {
    path = parentOf(path);
    state.collapsed.delete(path);
  }
}

function select(path) {
  state.task = null;
  showTaskPane(false);
  state.selected = path;
  expandAncestors(path);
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
    showTaskPane(true);
    renderTree();
    $("where").textContent = "后台任务";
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
  if (!path || path !== state.chat) return;
  const request = ++chatRequest;
  const messages = await call("chat_read", { path });
  if (request !== chatRequest || path !== state.chat) return;
  // 保留读取期间从事件流收到的新消息，已存盘的同一条消息以读取结果为准。
  const saved = new Set(messages.map((message) => message.id));
  state.messages = [...messages, ...state.messages.filter((message) => !saved.has(message.id))];
  renderMessages();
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

const actorLabels = { builder: "主 Agent · Builder", claude: "Worker Agent · Claude Code", system: "系统" };
const eventLabels = {
  dispatch: "派单", thinking: "思考", message: "回复", tool: "工具调用", tool_result: "工具结果",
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
  if (message.codeMessage !== "card") return `<a class="task-detail-link" href="${esc(href)}">打开任务会话</a>`;
  const latest = taskMessages(id).findLast((item) => item.codeStatus);
  const status = taskStatuses[latest?.codeStatus ?? message.codeStatus] || "代码任务";
  return `<a class="task-card" href="${esc(href)}"><span class="task-card-title">${esc(taskTitle(message, quoted))}</span><span class="task-card-status">${esc(status)}<span aria-hidden="true"> →</span></span></a>`;
}

function taskTime(at) {
  return Number.isFinite(at) ? new Date(at).toLocaleString("zh-CN", { hour12: false }) : "";
}

function taskMessageBody(text) {
  return typeof text === "string" && text.trim()
    ? `<pre>${esc(text)}</pre>`
    : '<p class="task-empty-message">未返回文本内容</p>';
}

function taskEventHtml(event, index) {
  const actor = ["builder", "claude", "system"].includes(event.actor) ? event.actor : "system";
  const kind = ["thinking", "tool", "tool_result", "error"].includes(event.kind) ? event.kind : "message";
  const at = taskTime(event.at);
  return `<li data-event="${esc(event.id ?? `event-${index}`)}" class="task-event task-event-${actor} task-event-${kind}"><article class="agent-message"><div class="trace-meta"><strong>${esc(actorLabels[event.actor] ?? event.actor ?? "系统")}</strong><span>${esc(eventLabels[event.kind] ?? event.kind ?? "事件")}</span>${at ? `<time>${esc(at)}</time>` : ""}</div>${taskMessageBody(event.text)}</article></li>`;
}

/** 只更新变化的片段，新事件保留已有气泡节点和用户选择的文字。 */
function taskHtml(element, html) {
  if (element.innerHTML !== html) element.innerHTML = html;
}

function updateTaskConversation(section, trace) {
  const error = trace.error
    ? `<div class="trace-error" role="alert">${esc(trace.error)} <button class="retry" type="button" data-load-trace>重新加载</button></div>`
    : "";
  const empty = trace.error || trace.events.length ? "" : trace.loaded
    ? `<p class="trace-empty">${trace.task?.status === "running" ? "等待 Agent 开始处理" : "此任务没有保存执行记录"}</p>`
    : '<p class="trace-empty" role="status">正在读取任务对话…</p>';
  taskHtml(section.querySelector(".task-trace-feedback"), error + empty);
  const list = section.querySelector(".trace-events");
  const existing = new Set([...list.children].map((row) => row.dataset.event));
  const template = document.createElement("template");
  // 执行事件按 id 去重并顺序追加，只为新事件生成 DOM。
  trace.events.forEach((event, index) => {
    const id = event.id ?? `event-${index}`;
    if (existing.has(id)) return;
    template.innerHTML = taskEventHtml(event, index);
    list.append(template.content);
    existing.add(id);
  });
}

function viewingTrace(trace) {
  return state.task?.path === trace.path && state.task.id === trace.id;
}

function renderTask(trace) {
  if (!viewingTrace(trace)) return;
  const page = $("task-detail");
  const key = JSON.stringify([trace.path, trace.id]);
  const selection = window.getSelection();
  const selectingText = selection && !selection.isCollapsed && page.contains(selection.anchorNode);
  const atBottom = page.dataset.task === key && page.dataset.loaded === "true" &&
    page.scrollHeight - page.scrollTop - page.clientHeight < 60 && !selectingText;
  const summary = trace.task ?? state.index.get(trace.path)?.node.tasks?.find((task) => task.id === trace.id);
  const original = trace.task?.request;
  const title = summary?.title || "后台任务";
  const status = summary?.status;
  const artifacts = trace.task?.artifacts ?? [];
  const links = artifacts.map((path) => `<li><a href="#${encodeURIComponent(path)}">打开 ${esc(path.split("/").at(-1))}</a></li>`).join("");
  const requestText = original?.text || "此聊天中未找到原始请求";
  const requestAt = taskTime(original?.at);
  if (page.dataset.task !== key || !page.querySelector(".task-chat-page")) {
    page.innerHTML = `<div class="task-page task-chat-page"><a class="task-back" href="#${encodeURIComponent(trace.path)}">← 返回主聊天</a><div class="task-heading"><h1></h1><span class="task-state" role="status"></span></div><p class="task-room"></p><section class="task-context" aria-label="原始请求"><article class="agent-message"><div class="trace-meta"></div><div class="text"></div></article></section><section class="task-execution" aria-label="Agent 对话"><div class="task-trace-feedback"></div><ol class="trace-events task-conversation" aria-label="主 Agent 与 Worker Agent 的任务对话"></ol></section><ul class="reply-artifacts task-artifacts"></ul></div>`;
  }
  taskHtml(page.querySelector(".task-heading h1"), esc(title));
  taskHtml(page.querySelector(".task-state"), esc(taskStatuses[status] || (trace.error ? "读取失败" : "读取中")));
  taskHtml(page.querySelector(".task-room"), `${esc(parentOf(trace.path) || "（根）")} / ${esc(trace.path.split("/").at(-1))}`);
  taskHtml(page.querySelector(".task-context .trace-meta"), `<strong>${esc(original?.author || "用户")}</strong><span>原始请求</span>${requestAt ? `<time>${esc(requestAt)}</time>` : ""}`);
  taskHtml(page.querySelector(".task-context .text"), esc(requestText));
  page.querySelector(".task-context").hidden = !trace.task;
  taskHtml(page.querySelector(".task-artifacts"), links);
  page.querySelector(".task-artifacts").hidden = !links;
  updateTaskConversation(page.querySelector(".task-execution"), trace);
  page.dataset.task = key;
  page.dataset.loaded = String(trace.loaded);
  if (atBottom) page.scrollTop = page.scrollHeight;
}

async function openTask(path, id) {
  const changed = state.task?.path !== path || state.task.id !== id;
  state.task = { path, id };
  ++viewRequest;
  showTaskPane(true);
  expandAncestors(path);
  state.collapsedTaskGroups.delete(path);
  renderTree();
  if (changed) {
    $("task-detail").dataset.task = "";
    $("task-detail").scrollTop = 0;
  }
  $("where").textContent = `${path} / 后台任务`;
  const trace = traceFor(path, id);
  renderTask(trace);
  await refreshTrace(trace);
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

function queueProgress(progress) {
  if (!viewingTrace(progress) || progressTimer) return;
  progressTimer = setTimeout(() => {
    progressTimer = undefined;
    refreshActiveTask().catch(console.error);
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
      } else if (event.operation === "chat_retry") {
        await refreshChat(value.path);
      } else if (event.operation === "chat_delegate" || event.operation === "chat_answer" || event.operation === "chat_code") {
        await Promise.all([loadTree(), refreshChat(value.path)]);
        if (value.path === state.task?.path) await refreshActiveTask();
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
