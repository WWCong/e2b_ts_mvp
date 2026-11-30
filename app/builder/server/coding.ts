import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

export type CodingRequest = { id: string; task: string; sessionId?: string };
export type CodingEvent = { kind: "status" | "thinking" | "message" | "tool" | "tool_result" | "error" | "result"; text: string; costUsd?: number };
type TestStatus = "passed" | "failed" | "skipped";
export type CodingResult = { summary: string; repositories: { name: string; diff: string; tests: string; testStatus?: TestStatus }[] };
type CodingOptions = {
  signal: AbortSignal;
  onSession: (id: string) => Promise<void>;
  onEvent?: (event: CodingEvent) => Promise<void>;
  budgetUsd?: number;
  timeoutMs?: number;
};
export type CodingExecutor = {
  run(request: CodingRequest, options: CodingOptions): Promise<CodingResult>;
  sanitize?(text: string): string;
};

export class CodingFailure extends Error {
  constructor(readonly code: string, readonly retryable: boolean, message: string) {
    super(message);
    this.name = "CodingFailure";
  }
}

export type CodingConfig = {
  repos: { name: string; path: string; test?: string }[];
  root: string;
  model?: string;
  baseUrl: string;
  apiKey: string;
};
type Repository = CodingConfig["repos"][number];
type Snapshot = Pick<Repository, "name" | "path"> & { head: string };
type Checkout = { name: string; directory: string; test?: string };
type Job = { cwd: string; profile: string; checkouts: Checkout[] };

const exec = promisify(execFile);
const fileTools = ["Read", "Edit", "Write", "Glob", "Grep"];
const systemEnv = ["PATH", "LANG", "LC_ALL", "SYSTEMROOT", "PATHEXT", "TEMP", "TMP", "TMPDIR"];
const transportEnv = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"];
const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
const eventLimit = 4_000;
const diagnosticLimit = 16_000;
const hidden = "[已隐藏]";

export function sanitizeCodingText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1" + hidden + "@")
    .replace(/(\b(?:proxy-)?authorization\b["']?\s*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'[^'\r\n]*'|[^;\r\n]+)/gi, "$1" + hidden)
    .replace(/(\b(?:set-)?cookie\b["']?\s*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'[^'\r\n]*'|[^\r\n]+)/gi, "$1" + hidden)
    .replace(/(\b[\w-]*(?:api[_-]?key|access[_-]?key|token|secret|password|credentials?)[\w-]*\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^'\r\n]*'|[^\s,;}&"']+)/gi, "$1" + hidden)
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, hidden)
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[\w-]{16,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|xox[baprs]-[\w-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, hidden);
}

function limit(text: string, size: number) {
  return text.length <= size ? text : text.slice(0, size) + "\n[输出已截断]";
}

function formatToolInput(input: unknown) {
  return JSON.stringify(input, (key, value) =>
    /authorization|api.?key|access.?key|token|secret|password|credentials?/i.test(key) ? hidden : value,
  );
}

function diagnostic(error: unknown) {
  if (error instanceof Error) {
    const stderr = (error as NodeJS.ErrnoException & { stderr?: string }).stderr;
    return typeof stderr === "string" && stderr.trim() ? stderr : error.message;
  }
  return typeof error === "string" ? error : "";
}

function environment(names: string[]) {
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function git(cwd: string, args: string[], signal: AbortSignal, extraEnv = {}) {
  const { stdout } = await exec("git", [
    "-c", "core.hooksPath=" + nullDevice, "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never", "-c", "protocol.file.allow=always", ...args,
  ], {
    cwd, signal, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024,
    env: {
      ...environment(systemEnv), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: nullDevice,
      GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", ...extraEnv,
    },
  });
  return stdout;
}

async function headOf(repo: string, signal: AbortSignal) {
  return (await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).trim();
}

async function prepareWorktree(repo: string, worktree: string, pinned: string | undefined, resume: boolean, signal: AbortSignal) {
  const existing = await stat(worktree);
  if (existing) {
    if (!existing.isDirectory() || resolve((await git(worktree, ["rev-parse", "--show-toplevel"], signal)).trim()) !== worktree) {
      throw new Error("Claude Code 的工作区不可用。");
    }
    if (pinned && await headOf(worktree, signal) !== pinned) throw new Error("Claude Code 的工作区基线已变更。");
    return worktree;
  }
  if (resume) throw new Error("无法恢复 Claude Code 会话，原工作区不存在。");

  // 独立的本地 Git 工作区。只从源仓库读取已提交的 HEAD，不注册到源仓库，也不添加远端。
  const head = pinned ?? await headOf(repo, signal);
  const staging = await mkdtemp(join(dirname(worktree), "checkout-"));
  try {
    await git(staging, ["init", "--quiet", "--template="], signal);
    await git(staging, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", repo, head], signal);
    await git(staging, ["checkout", "--quiet", "--detach", head, "--"], signal);
    await rename(staging, worktree);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return worktree;
}

function keyOf(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (await realpath(path) !== path) throw new Error("Claude Code 的任务目录不可用。");
}

async function prepareJob(root: string, repos: Repository[], request: CodingRequest, signal: AbortSignal): Promise<Job> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  root = await realpath(root);
  const directory = join(root, keyOf("repositories", request.id));
  if (await stat(directory)) await privateDirectory(directory);
  const manifestPath = join(directory, "repositories.json");
  const manifest = await stat(manifestPath);
  let snapshots: Snapshot[];

  if (manifest) {
    if (!manifest.isFile()) throw new Error("Claude Code 的仓库记录不可用。");
    snapshots = JSON.parse(await readFile(manifestPath, "utf8")) as Snapshot[];
    if (!Array.isArray(snapshots) || !snapshots.length ||
      snapshots.some((snapshot) => !snapshot || !repos.some((repo) => repo.name === snapshot.name && repo.path === snapshot.path) ||
        typeof snapshot.head !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshot.head))) {
      throw new Error("Claude Code 的仓库配置与该任务的记录不一致。");
    }
  } else {
    // 旧版的 cwd 与会话文件夹保留原址，Claude Code 按该 cwd 查找已有会话。
    for (const repo of repos) {
      const legacy = join(root, keyOf(repo.path, request.id));
      const worktree = join(legacy, "worktree");
      if (!await stat(worktree)) continue;
      if (await realpath(legacy) !== legacy) throw new Error("Claude Code 的旧任务目录不可用。");
      await prepareWorktree(repo.path, worktree, undefined, true, signal);
      return { cwd: worktree, profile: join(legacy, "session"), checkouts: [{ name: repo.name, directory: worktree, test: repo.test }] };
    }
    if (request.sessionId) throw new Error("无法恢复 Claude Code 会话，原仓库记录不存在。");

    await privateDirectory(directory);
    snapshots = await Promise.all(repos.map(async ({ name, path }) => ({ name, path, head: await headOf(path, signal) })));
    const stage = await mkdtemp(join(directory, "manifest-"));
    try {
      const file = join(stage, "repositories.json");
      await writeFile(file, JSON.stringify(snapshots), { mode: 0o600 });
      await rename(file, manifestPath);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  const cwd = join(directory, "worktrees");
  await privateDirectory(cwd);
  const checkouts: Checkout[] = [];
  for (const snapshot of snapshots) {
    const worktree = join(cwd, snapshot.name);
    await prepareWorktree(snapshot.path, worktree, snapshot.head, Boolean(request.sessionId), signal);
    checkouts.push({ name: snapshot.name, directory: worktree, test: repos.find((repo) => repo.name === snapshot.name)?.test });
  }
  return { cwd, profile: join(directory, "session"), checkouts };
}

async function pathAllowed(job: Job, input: unknown, rootAllowed: boolean) {
  if (typeof input !== "string" || !input || input.includes("\0") || input.split(/[\\/]/).includes("..")) return false;
  const target = resolve(job.cwd, input);
  for (const checkout of job.checkouts) {
    const path = relative(checkout.directory, target);
    if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) continue;
    if (!path) return rootAllowed;
    let current = checkout.directory;
    for (const part of path.split(sep)) {
      if (part.toLowerCase() === ".git") return false;
      current = join(current, part);
      // 不跟随工作区里的符号链接。新文件和新目录允许尚不存在。
      if ((await stat(current))?.isSymbolicLink()) return false;
    }
    return true;
  }
  return false;
}

function searchGlobAllowed(value: unknown) {
  return value === undefined || (typeof value === "string" && !isAbsolute(value) && !value.includes("\\") && !value.split("/").includes(".."));
}

function restrictTools(job: Job): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const tool = input.tool_name;
    const args = input.tool_input as Record<string, unknown> | undefined;
    try {
      if ((tool === "Read" || tool === "Edit" || tool === "Write") && await pathAllowed(job, args?.file_path, false)) return {};
      if ((tool === "Glob" || tool === "Grep") && await pathAllowed(job, args?.path ?? ".", true) &&
        searchGlobAllowed(tool === "Glob" ? args?.pattern : args?.glob)) return {};
    } catch {
      // 无法确认路径时拒绝这次调用。
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "文件工具只能访问当前工作区内的项目文件。",
      },
    };
  };
}

function instructions(job: Job) {
  return [
    "你是 Builder 的 Claude Code 编码执行器。按当前请求在列出的独立 Git 工作区中完成代码修改。",
    "仓库别名与相对当前目录的工作区路径：",
    ...job.checkouts.map(({ name, directory }) => "- " + name + "：" + (relative(job.cwd, directory) || ".")),
    "使用文件工具查看和编辑项目文件。Glob 和 Grep 的 path 参数应指向上述仓库路径。项目验证由宿主按配置执行，禁止声称运行了没有执行的测试。",
    "请用简短中文总结实际完成的更改和还存在的限制。宿主会分别为仓库生成 Git diff。",
  ].join("\n");
}

type Report = (kind: CodingEvent["kind"], text: string, costUsd?: number) => Promise<void>;
type FailureInfo = { detail: string; sdkError?: string; status?: number; subtype?: string; startup?: string };

function wireApiStatus(message: object) {
  // The CLI returns this wire field even when the SDK's public union omits it.
  const status = (message as { api_error_status?: unknown }).api_error_status;
  return typeof status === "number" && status >= 400 && status < 600 ? status : undefined;
}

function claudeFailure({ detail, sdkError, status, subtype, startup }: FailureInfo, clean: (text: string) => string) {
  const text = clean(detail).trim();
  const matched = /(?:api error|http(?: status)?|status(?: code)?)[\s"':=]*(\b[45]\d\d\b)/i.exec(text);
  const http = status ?? (matched ? Number(matched[1]) : undefined);
  const reason = http ? "（HTTP " + http + "）" : "";
  const suffix = text ? "\n" + limit(text, 2_000) : "";
  const failure = (code: string, retryable: boolean, message: string) => new CodingFailure(code, retryable, message + reason + suffix);
  if (subtype === "error_max_budget_usd") return failure("budget", false, "Claude Code 已达到任务费用上限。");
  if (subtype === "error_max_turns" || subtype === "error_max_structured_output_retries" || sdkError === "max_output_tokens") {
    return failure("limit", false, "Claude Code 已达到执行上限。");
  }
  if (/no conversation found|session (?:id )?(?:was )?not found|could not find (?:the )?session/i.test(text)) {
    return failure("session_missing", true, "Claude Code 的会话记录不存在，工作区可以保留并重新开始会话。");
  }
  if (http === 401 || http === 403 || (http === undefined && ["authentication_failed", "oauth_org_not_allowed", "cloud_credential_error"].includes(sdkError ?? ""))) {
    return failure("auth", false, "Claude 网关认证或授权失败，请核对网关地址和 API 密钥权限。");
  }
  if (http === 402 || (http === undefined && ["billing_error", "account_on_hold", "verification_required"].includes(sdkError ?? ""))) {
    return failure("billing", false, "Claude 网关账户或余额需要处理。");
  }
  if (http === 429 || (http === undefined && sdkError === "rate_limit")) return failure("rate_limit", true, "Claude 网关限流。");
  if (http === undefined ? sdkError === "server_error" || sdkError === "overloaded" : http >= 500) {
    return failure("gateway", true, "Claude 网关暂时不可用。");
  }
  if (http === 408 || http === 425 || /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|connection (?:error|refused|reset)|network error|fetch failed|could not connect|socket hang up/i.test(text)) {
    return failure("network", true, "连接 Claude 网关失败。");
  }
  if (startup) {
    const retryable = ["worktree_unverified", "session_held_by_background", "remote_settings_required_unavailable", "org_config_required_unavailable"].includes(startup);
    return failure(retryable ? "startup" : "configuration", retryable, "Claude Code 启动失败（" + startup + "）。");
  }
  if ((http !== undefined && http >= 400) || sdkError === "invalid_request" || sdkError === "model_not_found") {
    return failure("configuration", false, "Claude 网关拒绝了请求，请检查模型与网关配置。");
  }
  if (/ENOENT|executable|not installed|module not found|cannot find module/i.test(text)) {
    return failure("runtime", false, "Claude Code 执行环境不可用，请检查 SDK 安装。");
  }
  return failure("sdk", true, text ? "Claude Code 执行中断。" : "Claude Code 退出时未返回结果或错误详情。");
}

function claudeLogs() {
  let partial = "";
  let dropLine = false;
  let stderr = "";
  let api: { status: number; detail: string } | undefined;
  const line = (value: string) => {
    // Only named HTTP errors and ordinary CLI error/warning lines survive. Debug output can contain transcript internals.
    const error = /^(?:\S+ )?\[ERROR\] (?:Error in API request|API error \(attempt [\d/]+\)):\s*([45]\d\d)\s+(.+)$/.exec(value);
    if (error) api = { status: Number(error[1]), detail: error[2]! };
    else if (/^(?:Error|Warning):/i.test(value) && stderr.length + value.length < diagnosticLimit) stderr += value + "\n";
  };
  return {
    write(chunk: string) {
      const lines = chunk.split("\n");
      for (const [index, part] of lines.entries()) {
        if (partial.length + part.length > diagnosticLimit) dropLine = true;
        if (!dropLine) partial += part;
        if (index === lines.length - 1) break;
        if (!dropLine) line(partial);
        partial = "";
        dropLine = false;
      }
    },
    finish() {
      if (partial && !dropLine) line(partial);
      partial = "";
      return { stderr: stderr.trim(), api };
    },
  };
}

async function runClaude(
  job: Job, config: CodingConfig, request: CodingRequest,
  { signal, onSession, budgetUsd }: CodingOptions, report: Report, clean: (text: string) => string,
) {
  const { profile } = job;
  await privateDirectory(profile);
  const prompt = (request.sessionId ? "继续处理当前编码任务。检查现有工作区，保留已完成的修改。" : "请处理以下编码任务。") + "\n\n" + request.task;
  const systemPrompt = instructions(job);
  await report("status", "Claude Code 编码指令\n" + systemPrompt);
  await report("status", "Builder 发给 Claude Code 的任务\n" + prompt);

  const logs = claudeLogs();
  let stderrReported = false;
  const reportStderr = async () => {
    if (stderrReported) return;
    stderrReported = true;
    const { stderr } = logs.finish();
    if (stderr) await report("status", limit("Claude Code 日志\n" + stderr, eventLimit));
  };
  let sdkError: string | undefined;
  let apiStatus: number | undefined;
  const assistantErrors: string[] = [];
  const details = (...extra: string[]) => {
    const { stderr, api } = logs.finish();
    const provider = api && (api.status === apiStatus || sdkError !== undefined && apiStatus === undefined);
    const diagnostics = provider && api ? ["HTTP " + api.status + " " + api.detail] : [...assistantErrors, ...extra];
    return [...new Set([...diagnostics, stderr].filter(Boolean))].join("\n");
  };
  const tools = new Map<string, string>();
  const reportedToolProgress = new Set<string>();

  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    signal.throwIfAborted();
    const stream = query({
      prompt,
      options: {
        cwd: job.cwd,
        projectConfigRoot: profile,
        model: config.model,
        resume: request.sessionId,
        abortController: controller,
        env: {
          ...environment(systemEnv), ...environment(transportEnv),
          ANTHROPIC_BASE_URL: config.baseUrl, ANTHROPIC_API_KEY: config.apiKey,
          HOME: profile, USERPROFILE: profile, CLAUDE_CONFIG_DIR: profile,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: "0",
          CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
        },
        settingSources: [],
        skills: [],
        strictMcpConfig: true,
        tools: fileTools,
        allowedTools: fileTools,
        disallowedTools: ["Bash", "PowerShell", "Agent", "Task", "Workflow", "WebSearch", "WebFetch"],
        permissionMode: "dontAsk",
        permissionPrompts: "none",
        hooks: { PreToolUse: [{ hooks: [restrictTools(job)] }] },
        systemPrompt,
        maxTurns: 40,
        maxBudgetUsd: budgetUsd,
        extraArgs: { "debug-to-stderr": null },
        stderr: (chunk) => logs.write(chunk),
      },
    });

    try {
      let sessionId = request.sessionId;
      for await (const message of stream) {
        if (message.type === "system" && message.subtype === "init") {
          if (sessionId && sessionId !== message.session_id) {
            throw new CodingFailure("session_mismatch", false, "Claude Code 启动了不同的会话，已停止以保护原任务记录。");
          }
          if (!sessionId) {
            sessionId = message.session_id;
            try {
              await onSession(sessionId);
            } catch {
              throw new CodingFailure("session_storage", true, "无法保存 Claude Code 会话记录。");
            }
          }
          await report("status", "Claude Code 会话 " + sessionId + "（" + message.model + "）已" + (request.sessionId ? "恢复。" : "启动。"));
        } else if (message.type === "system" && message.subtype === "api_retry") {
          apiStatus = message.error_status ?? undefined;
          sdkError = message.error;
          const status = apiStatus ? "HTTP " + apiStatus : "连接错误";
          await report("status", "Claude Code 网关请求出现" + status + "，SDK 将再次请求。");
        } else if (message.type === "system" && message.subtype === "status") {
          if (message.status === "compacting") await report("status", "Claude Code 正在压缩会话上下文。");
          if (message.compact_result === "failed") {
            await report("status", "Claude Code 未能压缩会话上下文。" + (message.compact_error ? "\n" + message.compact_error : ""));
          }
        } else if (message.type === "system" && message.subtype === "compact_boundary") {
          await report("status", "Claude Code 已压缩会话上下文。");
        } else if (message.type === "system" && message.subtype === "informational" && message.content.trim()) {
          await report("status", message.content);
        } else if (message.type === "tool_progress" && !message.heartbeat && !reportedToolProgress.has(message.tool_use_id)) {
          reportedToolProgress.add(message.tool_use_id);
          await report("status", message.tool_name + " 仍在执行。");
        } else if (message.type === "tool_use_summary" && message.summary.trim()) {
          await report("status", "Claude Code 工具执行摘要\n" + message.summary);
        } else if (message.type === "assistant") {
          if (message.error) {
            sdkError = message.error;
            apiStatus = wireApiStatus(message) ?? apiStatus;
          }
          for (const block of message.message.content) {
            if (block.type === "text" && block.text.trim()) {
              if (message.error) assistantErrors.push(block.text);
              else await report("message", block.text);
            } else if (block.type === "thinking" && block.thinking.trim()) {
              await report("thinking", block.thinking);
            } else if (block.type === "tool_use") {
              tools.set(block.id, block.name);
              await report("tool", block.name + "\n" + formatToolInput(block.input));
            }
          }
        } else if (message.type === "user" && Array.isArray(message.message.content)) {
          for (const block of message.message.content) {
            if (block.type !== "tool_result") continue;
            const name = tools.get(block.tool_use_id) ?? "工具";
            const body = typeof block.content === "string" ? block.content : block.content?.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
            await report("tool_result", name + (block.is_error ? "（失败）" : "（完成）") + (body ? "\n" + body : ""));
          }
        }
        if (message.type === "result") {
          await reportStderr();
          apiStatus = wireApiStatus(message) ?? apiStatus;
          const cost = Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0 ? message.total_cost_usd : undefined;
          if (message.subtype === "success" && !message.is_error) {
            const summary = limit(clean(message.result).trim(), eventLimit) || "Claude Code 已处理任务。";
            await report("result", summary, cost);
            return summary;
          }
          await report("result", "Claude Code 本轮结束，未返回有效结果。", cost);
          const detail = message.subtype === "success" ? [message.result] : message.errors;
          throw claudeFailure({
            detail: details(...detail), sdkError, status: apiStatus, subtype: message.subtype,
            startup: message.subtype === "success" ? undefined : message.startup_failure_reason,
          }, clean);
        }
      }
    } finally {
      stream.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CodingFailure && error.code === "trace_storage") throw error;
    await reportStderr();
    if (error instanceof CodingFailure) throw error;
    throw claudeFailure({ detail: details(diagnostic(error)), sdkError, status: apiStatus }, clean);
  } finally {
    signal.removeEventListener("abort", abort);
  }
  signal.throwIfAborted();
  await reportStderr();
  throw claudeFailure({ detail: details(), sdkError, status: apiStatus }, clean);
}

async function diffOf(worktree: string, directory: string, signal: AbortSignal) {
  // 用临时 index 记录新增、修改与删除，保持工作区原有 index 与文件不变。
  const temp = await mkdtemp(join(directory, "index-"));
  const env = { GIT_INDEX_FILE: join(temp, "index") };
  try {
    await git(worktree, ["read-tree", "HEAD"], signal, env);
    await git(worktree, ["add", "-A", "--", "."], signal, env);
    return await git(worktree, ["diff", "--cached", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD", "--"], signal, env);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

type TestReport = { status: TestStatus; text: string };
async function projectTests(worktree: string, command: string | undefined, signal: AbortSignal, clean: (text: string) => string): Promise<TestReport> {
  if (!command) return { status: "skipped", text: "未运行项目测试（未配置测试命令）。" };
  const bwrap = process.platform === "linux" && Bun.which("bwrap");
  if (!bwrap) return { status: "skipped", text: "未运行项目测试（隔离环境不可用）。" };

  const result = (status: TestStatus, message: string, stdout?: string, stderr?: string): TestReport => {
    const output = clean([stdout, stderr].filter(Boolean).join("\n")).trim();
    return { status, text: message + (output ? "\n" + limit(output, eventLimit - 200) : "") };
  };

  // 测试会执行工作区中修改后的代码，限制它只读工作区、访问临时目录，关闭网络并清理环境变量。
  const runtime = await realpath(process.execPath);
  try {
    const { stdout, stderr } = await exec(bwrap, [
      "--unshare-all", "--new-session", "--die-with-parent", "--clearenv",
      "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/bin", "/bin", "--ro-bind-try", "/lib", "/lib",
      "--ro-bind-try", "/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
      "--dir", "/runtime", "--ro-bind", runtime, "/runtime/bun",
      "--ro-bind", worktree, "/work", "--chdir", "/work",
      "--setenv", "PATH", "/runtime:/usr/bin:/bin", "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp",
      "--", "/bin/sh", "-c", command,
    ], { signal, timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, env: environment(systemEnv) });
    return result("passed", "项目测试通过。", stdout, stderr);
  } catch (error) {
    signal.throwIfAborted();
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };
    if (failure.code === "ENOENT" || failure.stderr?.startsWith("bwrap:")) {
      return result("skipped", "未运行项目测试（隔离环境不可用）。", failure.stdout, failure.stderr);
    }
    if (failure.killed) return result("failed", "项目测试超时或输出超出限制。", failure.stdout, failure.stderr);
    const label = typeof failure.code === "number" ? "项目测试失败，退出码 " + failure.code + "。" : "项目测试失败。";
    return result("failed", label, failure.stdout, failure.stderr || diagnostic(error));
  }
}

export function createCodingExecutor(config: CodingConfig): CodingExecutor {
  const root = resolve(config.root);
  const active = new Set<string>();
  const secrets = [...new Set([config.apiKey, encodeURIComponent(config.apiKey), JSON.stringify(config.apiKey).slice(1, -1)].filter(Boolean))];
  const clean = (text: string) => sanitizeCodingText(secrets.reduce((value, secret) => value.replaceAll(secret, hidden), text));

  return {
    sanitize: clean,
    async run(request, options) {
      const deadline = AbortSignal.timeout(Math.min(4_294_967_295, Math.max(0, Math.floor(options.timeoutMs ?? 20 * 60_000))));
      const signal = AbortSignal.any([options.signal, deadline]);
      signal.throwIfAborted();
      if (active.has(request.id)) throw new CodingFailure("active", true, "Claude Code 正在处理这条请求。");
      active.add(request.id);
      const report: Report = async (kind, text, costUsd) => {
        if (!options.onEvent) return;
        try {
          await options.onEvent({ kind, text: clean(text), costUsd });
        } catch {
          throw new CodingFailure("trace_storage", true, "无法保存 Claude Code 的执行记录。");
        }
      };
      try {
        await report("status", "正在准备仓库 " + config.repos.map((repo) => repo.name).join("、") + " 的隔离工作区。");
        const repos = await Promise.all(config.repos.map(async (repo) => {
          const path = resolve(repo.path);
          return { ...repo, path: await realpath(path).catch(() => path) };
        }));
        const job = await prepareJob(root, repos, request, signal).catch((error) => {
          signal.throwIfAborted();
          const detail = clean(diagnostic(error)).trim();
          throw new CodingFailure("workspace", false, "无法准备 Claude Code 的 Git 工作区，请检查仓库配置和原任务目录。" + (detail ? "\n" + limit(detail, 2_000) : ""));
        });
        const summary = await runClaude(job, config, request, { ...options, signal }, report, clean);
        const repositories: CodingResult["repositories"] = [];
        for (const checkout of job.checkouts) {
          await report("status", "正在整理仓库 " + checkout.name + " 的补丁与测试结果。");
          const diff = await diffOf(checkout.directory, dirname(job.profile), signal).catch((error) => {
            signal.throwIfAborted();
            const detail = clean(diagnostic(error)).trim();
            throw new CodingFailure("diff", false, "无法生成仓库 " + checkout.name + " 的 Git diff。" + (detail ? "\n" + limit(detail, 2_000) : ""));
          });
          const tests = await projectTests(checkout.directory, checkout.test, signal, clean);
          await report("tool_result", checkout.name + " 项目测试\n" + tests.text);
          repositories.push({ name: checkout.name, diff, tests: tests.text, testStatus: tests.status });
        }
        return { summary, repositories };
      } catch (error) {
        if (options.signal.aborted) throw error;
        const failure = deadline.aborted
          ? new CodingFailure("timeout", false, "Claude Code 已达到任务时间上限。")
          : error instanceof CodingFailure ? error : new CodingFailure("runtime", false, "Claude Code 执行环境出现问题。\n" + limit(clean(diagnostic(error)), 2_000));
        if (failure.code !== "trace_storage") await report("error", failure.message).catch(() => {});
        throw failure;
      } finally {
        active.delete(request.id);
      }
    },
  };
}
