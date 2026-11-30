/** builder 的配置，从环境变量读；变量名带 BUILDER_，不与别的应用混 */

import { z } from "zod";

const env = process.env;

/** 本地的根：tree/ 是树（结构、产物、聊天，机器把它同步到对象存储），state/ 是持久状态（写前日志、插件的存储） */
export const home = env.BUILDER_HOME || ".builder";
/** 内网上的端口与监听的地址 */
export const port = Number(env.BUILDER_PORT || 8090);
export const hostname = env.BUILDER_HOST || "127.0.0.1";
/** 网关把调用者的身份放在哪个请求头里（网关怎么带还没定）；本机开发时网页自己带上填的名字 */
export const userHeader = env.BUILDER_USER_HEADER || "x-builder-user";
export const model = env.BUILDER_MODEL || env.MODEL || "deepseek/deepseek-flash";
export const reasoning = z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).optional().parse(env.BUILDER_REASONING?.trim() || undefined);

const repoName = z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u);
const nonEmpty = z.string().trim().min(1);
const reposConfig = z.record(repoName, z.union([
  nonEmpty,
  z.strictObject({ path: nonEmpty, test: nonEmpty.optional() }),
]));

/** 只有绑定了代码仓库才需要 Claude 网关配置。 */
export function readCodingConfig(env: NodeJS.ProcessEnv) {
  const repos = readCodeRepositories(env);
  if (repos.length === 0) return undefined;

  const baseUrl = env.ANTHROPIC_BASE_URL?.trim();
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!baseUrl || !apiKey) throw new Error("配置了代码仓库时，请同时设置 ANTHROPIC_BASE_URL 和 ANTHROPIC_API_KEY");

  const url = URL.parse(baseUrl);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("ANTHROPIC_BASE_URL 必须是 HTTP(S) 网关地址，且不含认证信息、查询参数或片段");
  }

  return { repos, baseUrl, apiKey, model: env.BUILDER_CODE_MODEL?.trim() || undefined };
}

function readCodeRepositories(env: NodeJS.ProcessEnv) {
  const configured = env.BUILDER_CODE_REPOS?.trim();
  if (!configured) {
    const path = env.BUILDER_CODE_REPO?.trim();
    return path ? [{ name: "repo", path, test: env.BUILDER_CODE_TEST?.trim() || undefined }] : [];
  }

  let input: unknown;
  try {
    input = JSON.parse(configured);
  } catch {
    throw new Error("BUILDER_CODE_REPOS 必须是 JSON 对象");
  }
  const parsed = reposConfig.safeParse(input);
  if (!parsed.success) throw new Error("BUILDER_CODE_REPOS 需要仓库别名和仓库路径，可为各仓库配置 test");
  const repos = Object.entries(parsed.data).map(([name, repo]) =>
    typeof repo === "string" ? { name, path: repo } : { name, ...repo },
  );
  const uniqueNames = new Set(repos.map((repo) => repo.name.normalize("NFC").toLowerCase()));
  if (uniqueNames.size !== repos.length) throw new Error("BUILDER_CODE_REPOS 里的仓库别名不能重复");
  return repos;
}

export function readCodePolicy(env: NodeJS.ProcessEnv) {
  const schema = z.object({
    codeMaxAttempts: z.coerce.number().int().min(1).max(10).default(3),
    codeTimeoutMinutes: z.coerce.number().positive().max(180).default(20),
    codeBudgetUsd: z.coerce.number().positive().optional(),
  });
  const parsed = schema.safeParse({
    codeMaxAttempts: env.BUILDER_CODE_MAX_ATTEMPTS?.trim() || undefined,
    codeTimeoutMinutes: env.BUILDER_CODE_TIMEOUT_MINUTES?.trim() || undefined,
    codeBudgetUsd: env.BUILDER_CODE_BUDGET_USD?.trim() || undefined,
  });
  if (!parsed.success) throw new Error("请检查代码任务的最大执行次数、时间预算和费用预算配置");
  return parsed.data;
}
