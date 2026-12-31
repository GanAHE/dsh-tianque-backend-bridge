# dsh-tianque-backend-bridge

为 DSH 会话接入外部 agent 后端（Oh My Pi、OpenCode/ACP、Codex/ACP）：新建会话时选定固定后端——`DSH Native`、`OMP`（`omp --mode rpc-ui`）、`OpenCode`（`opencode acp`）或 `Codex`（`codex-acp`），之后界面仍是 DSH 原生会话、模型选择器、权限入口与底部统计。模型、思考档位、Plan 模式与权限请求在两侧互通；另提供后端会话导入、后端版本与更新检查、独立配置控制台，只增加适配层，不改 DSH 原生交互。

## 状态

当前为 `0.2.0`。外部后端进程不受 DSH sandbox 限制；工具桥、OMP extension 和模型 provider 兼容性仍可能调整。Codex 默认关闭，启用后需重载插件 / 重启 DSH 才会注册路由。

建议验证环境：DSH `0.3.0-rc.4`、OMP `19.8.6`、OpenCode `2.6.7`。

Windows 上插件会解析 npm/bun 生成的 `.cmd` shim（含 `%dp0%`、`%USERPROFILE%` 和 node 启动形式）；仍无法解析时再填 `.exe` 或用 node 脚本的完整路径。

## 设计文档

完整设计见 [docs/DESIGN.md](docs/DESIGN.md)。

## 核心约束

1. 首次发送（产生 assistant 回复）后 `backend` 固定：切换请求会被忽略、继续使用已绑定后端并给出一次性提示；仅未产生回复的会话可自由重选后端。
2. 模型、思考强度、Plan 只能在当前后端内切换。
3. 外部后端拥有自己的 system prompt、tools、MCP、skills、compaction 和 subagents。
4. DSH 不把原生工具重复注入外部后端。
5. 第一版不做跨后端切换、handoff 或旧会话转 subagent。

## 安装

```bash
dsh plugin --profile <name> add dsh-tianque-backend-bridge
```

`pnpm` 会把 `@agentclientprotocol/sdk`、`yaml` 等运行时依赖装进插件自身的 `node_modules`，宿主提供的 `@deepseek-ai/*` 包则从 `~/.dsh/profiles/node_modules` 解析。

### 环境要求

- DSH（Desktop 应用或核心）`>= 0.2.2-rc.1` 且 `< 0.4.0`（与 package.json engines 一致），Node `>= 22`。
- 不要把 `dsh` 全局 CLI 的旧版本（如 `0.1.5-rc.1`）当作验证环境：核心 API 差异会导致插件无法正常工作。
- 运行时需要宿主提供的 `@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-llm`；DSH 通过 `~/.dsh/profiles/node_modules` 共享这些包，所以**插件目录必须位于 `~/.dsh/profiles/` 之下**才能解析到。

### 本地安装（开发 / 离线）

```bash
npm pack                                                    # 生成 dsh-tianque-backend-bridge-0.2.0.tgz
dsh plugin --profile <name> add ./dsh-tianque-backend-bridge-0.2.0.tgz
```

> 注意：`file:` 方式安装的包可能被 DSH 启动时的自动清理当作 orphan 卸载（表现为“装了、重启就没了”）。

Desktop 的 `desktop` profile 由 Electron 应用独占，不能用 `dsh plugin --profile desktop` 直接安装。开发期使用：

1. 打开 DSH Desktop → 插件 → 添加插件。
2. 选择本地插件目录。
3. 启用后重启应用。

`link:` 安装只建符号链接、不解析运行时依赖，首次使用前需要在插件目录补齐依赖（否则启动报 `Cannot find package '@agentclientprotocol/sdk'`）：

```bash
cd /path/to/dsh-tianque-backend-bridge
npm install --omit=dev --legacy-peer-deps --ignore-scripts
```

插件在启动时会自检依赖，缺失时在日志中输出上面这行修复命令（OMP 后端不受影响）。

命令行验证可使用隔离 profile，不要动主 profile：

```bash
# Windows 需要用同盘 junction 规避 pnpm 的 link: 跨盘路径问题
mklink /J C:\Users\<you>\AppData\Local\Temp\dsh-tianque-backend-bridge <repo>\dsh-tianque-backend-bridge
dsh plugin --profile bridge-test add link:C:/Users/<you>/AppData/Local/Temp/dsh-tianque-backend-bridge
dsh --profile bridge-test --dump-config
```

## 当前实现状态

已实现：

- 配置页按后端分 Tab（OMP / OpenCode / Codex / 通用），会话列表懒加载（展开才查询）
- 后端版本显示、更新检查（npm / bun 映射可配）、执行更新（固定白名单命令，活动会话时禁用）；npx 启动的后端按参数里的固定版本显示版本，不再把 npm 自己的版本当后端版本
- 连接自检：配置页「测试连接」拉起一次后端读模型目录，直接给出模型数或失败原因（命令不存在 / 未登录 / 握手超时），不发送对话
- 安装自动识别：打开设置页自动识别 OMP / OpenCode / Codex 的本机安装（PATH、npm 全局、Codex 桌面 Appx 包），区分 CLI / 桌面 / 两者，列出阻塞项（未登录、config catalog 缺失等）并给「使用检测到的配置并启用」一键按钮；概览卡片同步显示识别结果
- 后端会话管理：OMP / OpenCode / Codex 列表、打开为新会话（已绑定则跳转）、删除（确认后删除后端记录，成功后解绑并归档对应的 DSH 会话）；OpenCode 兼容旧版数据库和 2.6 的 `session_v2` 表，设置数据目录后也会传给 ACP 进程。Codex 读 `~/.codex/session_index.jsonl` 与 `sessions/YYYY/MM/DD/rollout-*.jsonl`，删除同时清索引行
- 打开既有后端会话时导入历史：把 OMP / OpenCode / Codex 会话尾部的真实对话（最近 60 条、单条 8 千字、总计 12 万字以内）按 DSH 事件模型写成 turn/step + 用户/助手消息，界面不再是空白新会话；会话标题回填成后端标题，会话顶部有一张上下文提示卡写明来源与导入条数；导入失败也会在会话里写明原因
- 诊断导出：设置页「通用 → 诊断」一键下载 JSON（版本、脱敏后的配置、各模型真实档位与上下文窗口、会话绑定、最近 400 条关键事件、debug.log 尾部），不需要开调试环境变量
- 控制通道：host 在 `127.0.0.1:39400`（被占用时顺延 10 个端口）起本地 HTTP 端点，client 直接 `fetch` 同步取结果；不写插件配置、不轮询
- DSH LlmAdapter 后端路由：设计标识 `tianque-omp` / `tianque-opencode` / `tianque-claude` / `tianque-kimi` / `tianque-codex` / `tianque-pi` / `tianque-codebuddy`
- 三层命名：设计标识 `tianque-*`、内部规范 key（`omp`、`pi`…）、CCGUI 迁移别名 `cli-*`（只存在于识别层，不进 `sessions.json`）
- `cli-*` 旧会话默认接管（无开关）；与其他插件路由冲突时在配置页提示，不静默跳过
- 通用 ACP provider：模型、effort、plan/build、权限、文本/思考、usage/context（opencode 与 legacy agent 共用）
- Codex ACP 后端：可配置 command / args / cwd / 数据目录 / contextWindows / 更新包；默认关闭，启用后进入 DSH 模型目录与统一权限 / 工具桥。默认 `npx -y @agentclientprotocol/codex-acp@2.16.1`（已真实握手验证：ACP v1、`loadSession`、`session/resume`、HTTP MCP 均可用）
- Codex 映射按实测 config option 走：思考档位 `reasoning_effort`（low/medium/high/xhigh/max/ultra/persistent），DSH Plan → `collaboration_mode=plan`（普通轮 `default`）；权限沙箱 `mode`（read-only/workspace-write/agent/agent-full-access）留给 Codex 自己，Plan 不会顺手放宽或收紧权限。`codex-acp@2.5.0` 不公布 `reasoning_effort`，所以默认版本取 2.16.1
- 权限对齐：DSH 权限预设每轮映射到 Codex 权限沙箱（read-only / workspace-write / danger-full-access → read-only / workspace-write / agent-full-access），只读预设不再依赖后端主动发起审批；新建、恢复及后续轮次在发送前检查模式，映射失败时停止本轮。DSH 单次授权只允许单次操作
- ACP 通用回退：`session/resume` 不被支持时按 `loadSession` 能力回退 `session/load`；上下文压缩 / 标题等辅助请求用独立临时 ACP 会话执行并流式返回文本，不再报 UNSUPPORTED_OPTION
- ACP SDK 2.16 + 按后端协商协议：Codex 走 v2（流式终端 / 子代理更新真正到达，回合结束走 state_update），OpenCode 等保持 v1；v2 失败自动回退 v1，流式终端输出以工具卡展示（长命令不再整轮空白）
- 三个后端的对话和辅助请求默认在静默 120 秒后中止。各后端设置中的 `stallTimeoutMs` 按毫秒配置，0 表示关闭静默超时。等待审批的时间不计入静默超时；Codex 会话被其它客户端占用时重试一次并给出「先在那边关闭会话」的可操作提示
- 开发期自检：`node scripts/smoke-codex-acp.mjs` 只做握手与 config option 探测；`node scripts/selftest-codex-backend.mjs` 用插件自己的 provider 跑模型发现 / 档位 / Plan / prompt / promptOnce / resume（会消耗极少量额度）
- ACP usage 兼容标准字段（`thoughtTokens` / `cachedReadTokens` / `cachedWriteTokens`）与 OpenCode 旧字段，Codex 的推理与缓存 token 不再被丢掉
- 模型发现失败留痕：失败原因进诊断包（`modelDiscoveryErrors`）与事件日志，不再静默留下空目录
- OpenCode 模型上下文窗口：ACP 只给 id/name，宿主从 `~/.cache/opencode/models.json`（models.dev 缓存）与 `~/.config/opencode/opencode.json` 的 `provider.<id>.models.<id>.limit.context` 补齐，供 DSH 计算压缩预算；也可用 `opencode.contextWindows`（模型 id → 窗口）显式覆盖。三个来源都没有该模型时会退回「无窗口」，切换模型时的压缩会直接失败，需要补 opencode 侧 `limit.context`
- OMP RPC-ui 支持模型、thinking、权限、文本/思考、usage/context。Plan 通过提示词和拒绝工具审批实现，无法拦截免审批操作。只有 OMP 支持运行中直接插话
- 会话与后端绑定：首次回复后固定后端，切换请求降级为一次性提示并继续使用已绑定后端；`sessions.json` 启动时自动修复
- 工具卡按会话和调用 ID 隔离。Codex ACP v2 的终端增量及退出快照按终端引用关联，支持 UTF-8 分片。v2 只提供上下文占用时不推算输入、输出或缓存分项。
- DSH 工具桥：ACP 后端走 `mcpServers`（按 agentCapabilities 校验），OMP 走后端原生宿主工具通道（`set_host_tools`），工具集随步骤变化可热更新
- DSH Goal / Computer Use 透传：默认 allow 包含 `get_goal` / `create_goal` / `update_goal` / `cua_run_code` / `cua`；`tool:goal`、`computer-use:dsh-cua` 两段 DSH 提示词说明附在宿主工具描述后下发给外部模型；goal 自动续跑提示（`source.kind === 'goal'`）照常进入后端；CUA 截图与用户上传的图片按 attachment 引用读出并转成后端可消费的图片块；OMP 模型 `input` 模态映射给 DSH（支持图片的模型才放行 CUA 截图）
- OMP 控制台模型管理：模型页展示 `models.yml` 与可用模型的并集（已配置未启用的模型也能看到并启用）；新增模型自动追加进 `enabledModels`；配置或目录变化后立即刷新 DSH 模型目录缓存
- OMP 控制台模型编辑：模型详情可改显示名 / 上下文窗口 / 最大输出 / 推理开关 / 思考档位（`thinking.levels` 与默认档位，展示 OMP 实测档位可一键套用）；`updateModel` 只更新改动字段、保留未编辑内容；「获取上游模型」解析 `context_length` / `max_output_tokens` / `input_modalities` 等字段，差异页预填上下文并在应用时写入 `models.yml`；各动作（获取 / 添加 / 删除 / 保存 / 应用差异）有独立加载态
- DSH 用户/项目指令（AGENTS.md 一类）随首轮与变更时透传给后端，后端模型能看到用户自己写的规则
- DSH skill catalog 注入；外部模型通过 DSH `skill` / `dsh_skill` 加载技能
- CCGUI 旧会话恢复：接管 7 个 `cli-*` 会话并从 replayState 恢复后端会话（别名与设计标识归一化对齐）

暂未实现：

- DSH tools 的全量透传（当前默认开放 skill/read/grep/glob 以及 goal / Computer Use 工具；其余工具可在配置中用 allow 列表开启）
- 跨后端切换、handoff、旧会话转 subagent
- 配置页开关的热更新（当前修改后需重启插件）

## 控制端点的信任边界

配置页与 host 之间走一个本机 HTTP 端点（`127.0.0.1:39400~39409`，路径 `/control`）。
这个端点**没有凭据**：client 半边跑在浏览器里，宿主又无法在运行时写自己的插件配置
（cordis 的 volatile 引用只有 `get()`），因此没有可分发的共享密钥——插件无法在两侧
同时持有一个只有自己知道的秘密。

端点因此只信任「本机上由 DSH 自己发起的请求」，靠三层收敛：

- **来源**：只接受 DSH 自己的页面来源。宿主能给出 web host 的 origin 时（`webserver.getOrigin()`）
  就只信这一个（外加同端口的 `localhost`/`127.0.0.1` 两种写法）与桌面壳的 `tauri://localhost`；
  拿不到时才退回宽松的 loopback 白名单（老版本宿主）。
- **客户端自定义头**：POST 必须带 `X-Dsh-Bridge`。自定义头不是 CORS 简单头，浏览器会先发预检，
  预检不通过就意味着跨站请求在浏览器层就被拦下，端点不会依赖单一的 Origin 校验。
- **Host 头**：必须指向本端点的监听端口，挡掉 DNS rebinding（恶意域名解析到 127.0.0.1）。

仍然成立的残余风险：本机任意进程可以直接伪造上述全部信息。它们本来就能读写
`~/.omp`、`~/.dsh` 下的同一批文件，端点不构成新的能力提升；但**本机上任何一个
监听在其它 loopback 端口的网页**在来源收敛后已无法驱动这个端点。写操作会在
DSH 日志里留一条带来源的记录。

## 发布前检查

部署前跑 `npm run gate`（类型+测试+构建+产物+安装包一致性）；加 `--live` 追加真实后端
只读自检（OMP 模型目录、OpenCode/Codex 仅握手，不建会话、不发 prompt）；加 `--sessions`
审计已存会话日志是否含桥接写入类损坏（孤儿/重复 append/replace 身份），命中即检查不通过。
存量损坏用 `node scripts/repair-session-log.mjs <会话目录>` 修复（自动备份），
或 `node scripts/audit-session-logs.mjs --repair` 批量修复。检查全部通过才打包部署；
Codex 对话端到端另需本机网络出口与上游配置可用（见 CHANGELOG 残留风险）。

## 开发

```bash
npm install --legacy-peer-deps
npm run check
```

调试协议事件：

```bash
TIANQUE_BRIDGE_DEBUG=1 <启动 DSH 的命令>
# 日志写入 ~/.dsh/tianque-backend-bridge/debug.log
```

> 开发时注意：DSH 桌面版的本地插件 HMR 会把 `lib/` 下的产物变化热重载成新插件实例。
> 如果正在用本插件托管的会话（`tianque-opencode` / `tianque-omp`）跑 `npm run build`，
> 重载会关闭该会话的后端连接，当前这一轮会以 `BRIDGE_CLOSED`（插件已重载或卸载，本轮已中断）结束。
> 构建/测试请换用其它 provider 的会话，或接受这一轮被中断后重发。

## 命名

- npm 包名：`dsh-tianque-backend-bridge`
- 插件 id：`tianque-backend-bridge`
- 配置命名空间：`tianque-backend-bridge`
