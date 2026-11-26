import { expect, test } from "bun:test";
import { readCodingConfig } from "./config";

const gateway = { ANTHROPIC_BASE_URL: "https://gateway.example/anthropic", ANTHROPIC_API_KEY: "example-key" };

test("有代码仓库时，要同时配置 Claude Code 的网关地址和密钥", () => {
  const repos = { BUILDER_CODE_REPO: "/project" };
  expect(readCodingConfig({})).toBeUndefined();
  expect(() => readCodingConfig({ ...repos, ANTHROPIC_API_KEY: gateway.ANTHROPIC_API_KEY })).toThrow(/BASE_URL.*API_KEY/);
  expect(() => readCodingConfig({ ...repos, ANTHROPIC_BASE_URL: gateway.ANTHROPIC_BASE_URL })).toThrow(/BASE_URL.*API_KEY/);
  expect(() => readCodingConfig({ ...repos, ...gateway, ANTHROPIC_BASE_URL: "file:///config" })).toThrow(/HTTP/);
});

test("支持多仓库别名和各自的测试命令", () => {
  const config = readCodingConfig({
    ...gateway,
    BUILDER_CODE_REPO: "/old-project",
    BUILDER_CODE_REPOS: JSON.stringify({ frontend: "web", backend: { path: "api", test: "node --test" } }),
    BUILDER_CODE_MODEL: "custom-model",
  });
  expect(config).toEqual({
    baseUrl: gateway.ANTHROPIC_BASE_URL,
    apiKey: gateway.ANTHROPIC_API_KEY,
    model: "custom-model",
    repos: [{ name: "frontend", path: "web" }, { name: "backend", path: "api", test: "node --test" }],
  });
  expect(() => readCodingConfig({ ...gateway, BUILDER_CODE_REPOS: '{"../bad":"/project"}' })).toThrow(/仓库别名/);
});

test("旧版单仓库配置继续使用原测试命令", () => {
  const config = readCodingConfig({ ...gateway, BUILDER_CODE_REPO: "/project", BUILDER_CODE_TEST: "bun test" });
  expect(config?.repos).toEqual([{ name: "repo", path: "/project", test: "bun test" }]);
});
