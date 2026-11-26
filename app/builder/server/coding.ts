import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

export type CodingRequest = { id: string; task: string; sessionId?: string };
export type CodingResult = { summary: string; repositories: { name: string; diff: string; tests: string }[] };
export type CodingExecutor = {
  run(request: CodingRequest, options: { signal: AbortSignal; onSession: (id: string) => Promise<void> }): Promise<CodingResult>;
};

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

async function runClaude(
  job: Job, config: CodingConfig, request: CodingRequest,
  { signal, onSession }: Parameters<CodingExecutor["run"]>[1],
) {
  const { profile } = job;
  await privateDirectory(profile);

  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    signal.throwIfAborted();
    const stream = query({
      prompt: (request.sessionId ? "继续处理当前编码任务。检查现有工作区，保留已完成的修改。" : "请处理以下编码任务。") + "\n\n" + request.task,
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
        systemPrompt: instructions(job),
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
  const root = resolve(config.root);
  const active = new Set<string>();

  return {
    async run(request, options) {
      const deadline = AbortSignal.timeout(20 * 60_000);
      const signal = AbortSignal.any([options.signal, deadline]);
      signal.throwIfAborted();
      if (active.has(request.id)) throw new Error("Claude Code 正在处理这条请求。");
      active.add(request.id);
      try {
        const repos = await Promise.all(config.repos.map(async (repo) => {
          const path = resolve(repo.path);
          return { ...repo, path: await realpath(path).catch(() => path) };
        }));
        const job = await prepareJob(root, repos, request, signal).catch(() => {
          signal.throwIfAborted();
          throw new Error("无法准备 Claude Code 的 Git 工作区，请检查仓库配置和原任务目录。");
        });
        const summary = await runClaude(job, config, request, { ...options, signal });
        const repositories: CodingResult["repositories"] = [];
        for (const checkout of job.checkouts) {
          const diff = await diffOf(checkout.directory, dirname(job.profile), signal).catch(() => {
            signal.throwIfAborted();
            throw new Error("无法生成仓库 " + checkout.name + " 的 Git diff。");
          });
          const tests = await projectTests(checkout.directory, checkout.test, signal);
          repositories.push({ name: checkout.name, diff, tests });
        }
        return { summary: summary || "Claude Code 已处理任务。", repositories };
      } catch (error) {
        if (deadline.aborted) throw new Error("Claude Code 任务超时。");
        throw error;
      } finally {
        active.delete(request.id);
      }
    },
  };
}
