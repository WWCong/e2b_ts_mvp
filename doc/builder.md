# builder（`app/builder`）

辅助一个项目开发的 Harness：一台机器上常驻一个 builder，专门维护这个项目。它是一个中心化、自管理的 agent，这个项目的大部分开发与运维都在它上面做；它能维护自己的大部分代码，能写 script 与 html，html 在内网上展示。

实现与方案的差异照常记在 `实现与方案的差异.md`。

## 形态

- **一棵树**：目录是「结构」（一件事，如 `feat_x`、`weekly_report`），根也是一个；结构里的文件是「产物」（`prd.md`、`status.html`）。
- **聊天也在树里**：每个结构有一个主聊天（`main.chat`）；每个人可以开分支聊天，也是这个结构里的一个 `.chat`。聊天对所有人公开：所有人进来群聊，一起讨论、溯源一件事。没有用户自己的即兴会话。
- **builder 被 @ 才回**，回的时候带上之前的上下文。
- **待办**：结构里的待办，`status` 看进度。
- **界面**：内网上的网页，左边树、中间产物（md 渲染成文档，html 直接跑）、右边当前结构的聊天。

```
skill_eval.html
agent_trace.html
feat_x/
  main.chat
  zhang-review.chat
  status.html
  prd.md
  code_review.html
weekly_report/
  main.chat
  prd.md
  report_config.html
```

## 部署

- 一台机器常驻；树直接放在机器磁盘上（`BUILDER_HOME/tree`），机器用 rclone 之类同步到 OSS。持久状态（写前日志等）在 `BUILDER_HOME/state`。
- 内网身份由网关带来（具体方式还没定）：网关把身份放在一个请求头里（`BUILDER_USER_HEADER`，缺省 `x-builder-user`），值按 URI 编码。本机开发时网页自己带上填的名字。
- 大模型用公司内部的一个接口；还没接上之前先用 DeepSeek。

## 分步

| 步 | 内容 | 状态 |
|---|---|---|
| 1 | 树、产物、主聊天：三栏网页，多人实时群聊，存盘 | 做完 |
| 2 | @builder：被 @ 时带上这个聊天的上下文回答；能读写当前结构里的产物、建子结构 | 可试用，写入支持 Markdown 和纯文本 |
| 3 | 分支聊天：每个人从主聊天开分支，在分支里 @builder 带上主聊天到分叉处与分支的上下文 | |
| 4 | 待办与进度：结构的待办，status 看进度 | |
| 5 | 溯源：builder 做的每一步挂在聊天下，按时间线看 | |
| 6 | 维护项目：项目代码、命令、提交；危险的动作在聊天里由人点头 | 可试用代码任务，输出 diff |
| 7 | 页面与 script：html 产物调 builder 写的接口 | |
| 8 | 自维护：改自己的 script 包与页面（运行中生效）；改插件走提交与重启 | |

## 现在的样子（第 2 步试用版）

- **服务端**（`server/main.ts`）：tree、chat 和共用的 model 插件。
  - `tree`：`tree_list`（整棵树）、`tree_create`（建子结构，名字只许字母、数字、`_` 与 `-`）。点开头的文件不算。
  - `chat`：`chat_read`、`chat_post`。说话的人是调用者（网关带来的身份），一行一条消息追加进 `.chat`；同一个聊天的写入排队，不互相覆盖；消息 id 是这次调用的 runId，崩溃后重新执行不会写两遍。
  - 主聊天的 `@builder` 另起后台任务，带上截至该请求的近期讨论。同一个聊天的 Builder 请求顺序处理，期间照常发消息。Builder 的回复会引用原请求并链接保存的产物。失败时原发起人可以重试。
- **服务接口**：内网 HTTP（缺省 127.0.0.1:8090）。调用者取自身份请求头；所有人看得到所有的树与事件（会话公开）；静态文件：`/` 是网页，`/tree/` 是树里的文件（产物），`/vendor/marked/` 是网页渲染 Markdown 用的库（内网不一定连得上 CDN）。
- **网页**（`ui/`，原生 JS，不用构建）：左边树（每个结构固定有主聊天），中间产物，右边聊天；订阅事件流，`chat_post` 结束就把消息加进来，有人建了结构就刷新树。名字存在浏览器里。地址里的 `#路径` 指向选中的东西，可以发给别人。
- **本地跑**：`bun run builder`，浏览器打开 `http://127.0.0.1:8090`。试用 `@builder` 时按 `.env.example` 配置模型的 API Key。模型依次取 `BUILDER_MODEL`、`MODEL`，缺省 `deepseek/deepseek-flash`。

## 后台代码任务

在 `.env` 同时配置 Claude Code 的网关地址 `ANTHROPIC_BASE_URL` 和密钥 `ANTHROPIC_API_KEY`，再用 `BUILDER_CODE_REPOS` 绑定项目的本地 Git 仓库。仓库值可以直接写路径，也可以为该仓库加 `test` 命令。可用 `BUILDER_CODE_MODEL` 指定网关提供的模型。

```dotenv
ANTHROPIC_BASE_URL=https://your-gateway.example/anthropic
ANTHROPIC_API_KEY=your-key
BUILDER_CODE_REPOS='{"frontend":"/path/to/frontend","backend":{"path":"/path/to/backend","test":"node --test"}}'
```

重启 Builder 后，在主聊天发「`@builder 在 backend 实现用户状态接口，并在 frontend 加上状态展示`」。主 Agent 派单后，原群聊会出现任务卡片，左侧树也会在这个群聊下面列出「后台任务」。每项显示任务标题和当前状态，最近创建的任务排在最前面。同一个 Claude Code 会话可以跨仓库修改，每个仓库从自己的已提交 HEAD 独立检出。

单仓库仍可用 `BUILDER_CODE_REPO` 和 `BUILDER_CODE_TEST` 配置。项目测试通过 Linux 的 Bubblewrap 运行，需要主机支持用户命名空间。测试命令未配置或隔离环境不可用时，回复会显示测试跳过。任务状态和检出保存在 `BUILDER_HOME/state/`。

点击树里的任务或群聊卡片，都能打开同一个任务会话。原始请求在最前面，接下来可以按顺序阅读主 Agent 给 Worker 的指令、Worker 的回复，以及两个 Agent 各自的工具调用、入参和结果。模型 API 返回可读思考时也会显示在对应 Agent 名下。会话随执行实时更新。可以用左侧树切回群聊、在多个任务之间切换，或复制当前地址直接打开这段会话。刷新页面和服务重启后仍能查看已保存的记录。认证信息会在写入记录前脱敏，超长输出会标明截断。

可在 `.env` 设置 `BUILDER_REASONING=low`，为支持的主 Agent 模型开启思考模式。子 Agent 的思考文本由 Claude 模型和网关返回。

任务完成后，Builder 会在原聊天发一条新的结果消息，按仓库汇报测试结果并附上有改动仓库的 diff。遇到需要人类处理的问题也会发消息说明，并附上已有成果。审阅 diff 后，可以在对应仓库中用 `git apply` 应用。

子 Agent 遇到可恢复的错误或项目测试失败时，Builder 会检查执行记录，给同一会话发送具体纠正指令并继续处理。主聊天里询问任务进度时，Builder 可以读取该任务的最新记录。认证或权限缺失等重大阻碍会显示具体原因，需要重大方向决策或增加时间、费用投入时才请求人类处理。

默认每个任务最多自动执行 3 次，总时间预算为 20 分钟。用 `BUILDER_CODE_MAX_ATTEMPTS`、`BUILDER_CODE_TIMEOUT_MINUTES` 调整，用 `BUILDER_CODE_BUDGET_USD` 设置可选的 Claude 费用上限。达到预算后保留已有执行记录和可用 diff，显示继续处理需要的决策。
