/**
 * builder：一台机器上常驻的 Harness，维护一个项目。内容组织成一棵树（tree 插件）：目录是结构（一件事），
 * 文件是产物，每个结构有自己的聊天（chat 插件），对所有人公开。界面是内网上的网页（../ui），
 * 从这里打开：左边树、中间产物、右边当前结构的聊天。
 * 主聊天里 @builder 会启动后台回复。
 * 配置（环境变量，Bun 会自动读取 .env，见 .env.example）：
 * - BUILDER_HOME：根，缺省 ./.builder；tree/ 是树，state/ 是持久状态
 * - BUILDER_PORT（缺省 8090）、BUILDER_HOST（缺省 127.0.0.1；内网上开给网关时改成 0.0.0.0）
 * - BUILDER_USER_HEADER：网关把调用者的身份放在哪个请求头里，缺省 x-builder-user
 * Ctrl-C 或 SIGTERM 优雅关停。
 */

import { join } from "node:path";
import { host } from "stdlib";
import { piLlm } from "stdlib/infra/llm";
import { localDir } from "stdlib/infra/volume";
import { home, hostname, model, port, readCodePolicy, readCodingConfig, reasoning, userHeader } from "../config";
import { createCodingExecutor } from "./coding";

const plugin = (name: string) => join(import.meta.dir, "plugins", name);
const tree = join(home, "tree");
const state = join(home, "state");
const codingConfig = readCodingConfig(process.env);
const coding = codingConfig ? createCodingExecutor({ ...codingConfig, root: join(state, "code") }) : undefined;
const codeRepositories = codingConfig?.repos.map((repo) => repo.name);
const codePolicy = codingConfig ? readCodePolicy(process.env) : {};

await host({
  infra: {
    llm: piLlm({ model, reasoning }),
    workspace: localDir(tree),
    state: localDir(state),
  },
  plugins: [
    join(import.meta.dir, "../../mvp/server/plugins/model"),
    [plugin("tree"), { sanitizeTaskTitle: coding?.sanitize }],
    [plugin("chat"), { coding, codeRepositories, ...codePolicy }],
  ],
  serve: {
    http: {
      port,
      hostname,
      callerHeader: userHeader,
      // 会话对所有人公开
      visibility: "all",
      // 模型响应与恢复快照含供应商内部字段。网页从 chat_trace 读取公开的执行记录。
      eventFilter: (event) => event.type !== "tree.recovered" &&
        !("operation" in event && event.operation.startsWith("model_")) &&
        !("target" in event && event.target.startsWith("model_")),
      files: {
        "/": join(import.meta.dir, "..", "ui"),
        "/tree/": tree,
        // 网页用的 Markdown 渲染（内网里不一定连得上 CDN）
        "/vendor/marked/": join(import.meta.dir, "..", "..", "..", "node_modules", "marked", "lib"),
        "/vendor/dompurify/": join(import.meta.dir, "..", "..", "..", "node_modules", "dompurify", "dist"),
      },
      expose: ["tree_list", "tree_create", "chat_read", "chat_post", "chat_retry", "chat_trace"],
    },
  },
});
