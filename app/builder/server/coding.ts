import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

export type CodingRequest = { id: string; task: string; sessionId?: string };
export type CodingResult = { summary: string; diff: string; tests: string };
export type CodingExecutor = {
  run(request: CodingRequest, options: { signal: AbortSignal; onSession: (id: string) => Promise<void> }): Promise<CodingResult>;
};

type CodingConfig = { repo: string; root: string; model?: string; test?: string };
const exec = promisify(execFile);
const fileTools = ["Read", "Edit", "Write", "Glob", "Grep"];
const systemEnv = ["PATH", "LANG", "LC_ALL", "SYSTEMROOT", "PATHEXT", "TEMP", "TMP", "TMPDIR"];
const providerEnv = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
];
const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";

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

async function prepareWorktree(repo: string, directory: string, resume: boolean, signal: AbortSignal) {
  const worktree = join(directory, "worktree");
  const existing = await stat(worktree);
  if (existing) {
    if (!existing.isDirectory() || resolve((await git(worktree, ["rev-parse", "--show-toplevel"], signal)).trim()) !== worktree) {
      throw new Error("Claude Code 的工作区不可用。");
    }
    return worktree;
  }
  if (resume) throw new Error("无法恢复 Claude Code 会话，原工作区不存在。");

  // 独立的本地 Git 工作区。只从源仓库读取已提交的 HEAD，不注册到源仓库，也不添加远端。
  const head = (await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).trim();
  const staging = await mkdtemp(join(directory, "checkout-"));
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

async function pathAllowed(worktree: string, input: unknown, rootAllowed: boolean) {
  if (typeof input !== "string" || !input || input.includes("\0") || input.split(/[\\/]/).includes("..")) return false;
  const path = relative(worktree, resolve(worktree, input));
  if (!path) return rootAllowed;
  if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) return false;
  let current = worktree;
  for (const part of path.split(sep)) {
    if (part.toLowerCase() === ".git") return false;
    current = join(current, part);
    // 不跟随工作区里的符号链接。新文件和新目录允许尚不存在。
    if ((await stat(current))?.isSymbolicLink()) return false;
  }
  return true;
}

function searchGlobAllowed(value: unknown) {
  return value === undefined || (typeof value === "string" && !isAbsolute(value) && !value.includes("\\") && !value.split("/").includes(".."));
}

function restrictTools(worktree: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const tool = input.tool_name;
    const args = input.tool_input as Record<string, unknown> | undefined;
    try {
      if ((tool === "Read" || tool === "Edit" || tool === "Write") && await pathAllowed(worktree, args?.file_path, false)) return {};
      if ((tool === "Glob" || tool === "Grep") && await pathAllowed(worktree, args?.path ?? ".", true) &&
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

const instructions = [
  "你是 Builder 的 Claude Code 编码执行器。按当前请求在这个独立 Git 工作区中完成代码修改。",
  "使用文件工具查看和编辑项目文件。项目验证由宿主按配置执行，禁止声称运行了没有执行的测试。",
  "请用简短中文总结实际完成的更改和还存在的限制。宿主会生成 Git diff。",
].join("\n");

async function runClaude(
  worktree: string, profile: string, model: string | undefined, request: CodingRequest,
  { signal, onSession }: Parameters<CodingExecutor["run"]>[1],
) {
  const credentials = environment(providerEnv);
  if (!credentials.ANTHROPIC_API_KEY && !credentials.ANTHROPIC_AUTH_TOKEN) {
    throw new Error("Claude Code 缺少认证，请配置 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN。");
  }
  await mkdir(profile, { recursive: true, mode: 0o700 });
  if (await realpath(profile) !== profile) throw new Error("Claude Code 的会话目录不可用。");

  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    signal.throwIfAborted();
    const stream = query({
      prompt: (request.sessionId ? "继续处理当前编码任务。检查现有工作区，保留已完成的修改。" : "请处理以下编码任务。") + "\n\n" + request.task,
      options: {
        cwd: worktree,
        projectConfigRoot: profile,
        model,
        resume: request.sessionId,
        abortController: controller,
        env: {
          ...environment(systemEnv), ...credentials,
          HOME: profile, USERPROFILE: profile, CLAUDE_CONFIG_DIR: profile,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        settingSources: [],
        skills: [],
        strictMcpConfig: true,
        tools: fileTools,
        allowedTools: fileTools,
        disallowedTools: ["Bash", "PowerShell", "Agent", "Task", "Workflow", "WebSearch", "WebFetch"],
        permissionMode: "dontAsk",
        permissionPrompts: "none",
        hooks: { PreToolUse: [{ hooks: [restrictTools(worktree)] }] },
        systemPrompt: instructions,
        maxTurns: 40,
        stderr: () => {},
      },
    });

    try {
      let sessionId = request.sessionId;
      for await (const message of stream) {
        if (message.type === "system" && message.subtype === "init") {
          if (sessionId && sessionId !== message.session_id) break;
          if (!sessionId) {
            sessionId = message.session_id;
            await onSession(sessionId);
          }
        }
        if (message.type === "result") {
          if (message.subtype === "success" && !message.is_error) return message.result.trim();
          break;
        }
      }
    } finally {
      stream.close();
    }
  } catch {
    signal.throwIfAborted();
    // SDK 错误、执行器日志和供应商错误可能含认证信息，只返回可操作的提示。
  } finally {
    signal.removeEventListener("abort", abort);
  }
  signal.throwIfAborted();
  throw new Error("Claude Code 执行失败，请检查供应商认证、模型配置或重试。");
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

async function projectTests(worktree: string, command: string | undefined, signal: AbortSignal) {
  if (!command) return "未运行项目测试（未配置测试命令）。";
  const bwrap = process.platform === "linux" && Bun.which("bwrap");
  if (!bwrap) return "未运行项目测试（隔离环境不可用）。";

  // 测试会执行工作区中修改后的代码，限制它只读工作区、访问临时目录，关闭网络并清理环境变量。
  const runtime = await realpath(process.execPath);
  try {
    await exec(bwrap, [
      "--unshare-all", "--new-session", "--die-with-parent", "--clearenv",
      "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/bin", "/bin", "--ro-bind-try", "/lib", "/lib",
      "--ro-bind-try", "/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
      "--dir", "/runtime", "--ro-bind", runtime, "/runtime/bun",
      "--ro-bind", worktree, "/work", "--chdir", "/work",
      "--setenv", "PATH", "/runtime:/usr/bin:/bin", "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp",
      "--", "/bin/sh", "-c", command,
    ], { signal, timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, env: environment(systemEnv) });
    return "项目测试通过。";
  } catch (error) {
    signal.throwIfAborted();
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (failure.code === "ENOENT" || failure.stderr?.startsWith("bwrap:")) return "未运行项目测试（隔离环境不可用）。";
    if (failure.killed) return "项目测试超时或输出超出限制。";
    return typeof failure.code === "number" ? "项目测试失败，退出码 " + failure.code + "。" : "项目测试失败。";
  }
}

export function createCodingExecutor(config: CodingConfig): CodingExecutor {
  const repoPath = resolve(config.repo);
  const root = resolve(config.root);
  const active = new Set<string>();

  return {
    async run(request, options) {
      const deadline = AbortSignal.timeout(20 * 60_000);
      const signal = AbortSignal.any([options.signal, deadline]);
      signal.throwIfAborted();
      const repo = await realpath(repoPath).catch(() => { throw new Error("Claude Code 的项目仓库不存在。"); });
      const key = createHash("sha256").update(JSON.stringify([repo, request.id])).digest("hex");
      if (active.has(key)) throw new Error("Claude Code 正在处理这条请求。");
      active.add(key);
      try {
        await mkdir(root, { recursive: true, mode: 0o700 });
        const directory = join(await realpath(root), key);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (await realpath(directory) !== directory) throw new Error("Claude Code 的任务目录不可用。");
        const worktree = await prepareWorktree(repo, directory, Boolean(request.sessionId), signal).catch(() => {
          signal.throwIfAborted();
          throw new Error("无法准备 Claude Code 的 Git 工作区，请检查仓库与任务目录。");
        });
        const summary = await runClaude(worktree, join(directory, "session"), config.model, request, { ...options, signal });
        const diff = await diffOf(worktree, directory, signal).catch(() => {
          signal.throwIfAborted();
          throw new Error("无法生成 Claude Code 的 Git diff。");
        });
        const tests = await projectTests(worktree, config.test, signal);
        return { summary: summary || "Claude Code 已处理任务。", diff, tests };
      } catch (error) {
        if (deadline.aborted) throw new Error("Claude Code 任务超时。");
        throw error;
      } finally {
        active.delete(key);
      }
    },
  };
}
