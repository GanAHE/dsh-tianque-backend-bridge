# CHANGELOG

本项目从 `0.0.7` 起记录变更。发布前必须通过 `npm run check`（类型 + 测试 + 构建 + 产物校验）。

## 0.2.0 — 2026-12-23

### 修复：OMP 控制台与面板配色接入 DSH 主题变量

- 旧版写死一套深色配色（#161719 一类），DSH 亮色主题下面板整块显示为黑底。
- 配色全部改走 `--dsw-alias-*` 主题变量，随 DSH 亮色 / 暗色主题自动切换；
  操作按钮、活动态、错误态与「确认应用 / 添加 / 保存」文字色同步对齐。

### 新增：三后端静默超时按后端可配，审批等待不计入

- OMP / OpenCode / Codex 的对话与辅助请求默认静默 120 秒后中止；各后端设置中的
  `stallTimeoutMs` 按毫秒配置，0 表示关闭静默超时。
- 等待 DSH 审批的时间不计入静默超时，长时间审批不再被误杀。

### 修复：OpenCode 2.6 会话目录与历史导入兼容，删除会话改为解绑归档

- OpenCode 兼容旧版数据库与 2.6 的 `session_v2` / `session_message` / `session_part`
  表；列表过滤已归档会话，模型字段按 `provider/id` 解析；设置的数据目录传给 ACP 进程。
- 后端会话删除：确认后删除后端记录，成功后解绑并归档对应的 DSH 会话（旧版后端与
  DSH 会话同时删除）。
- Codex rollout 改读 session_meta 的真实线程 id（fork 文件名后缀不可靠），并行
  句柄限流并按修改时间排序。

### 修复：工具卡按会话与调用 ID 隔离，ACP 投影拆分并加运行锁与超时

- 工具日志改按 `[sessionId, callId]` 记录，跨会话相同 callId 不再互相覆盖；空结果不写入。
- ACP 投影拆分为独立模块（`acp-projection.ts`）：v2 终端增量与退出快照按终端引用
  关联，UTF-8 分片用 StringDecoder 拼接；v2 只提供上下文占用时不再推算输入 / 输出 /
  缓存分项。新增投影单测与 resume id 回归测试。
- ACP 会话请求加运行锁与超时（session.new / resume / load 默认 60 秒，close / delete
  3 秒）；v2 模型档位探测的 set_config_option 补 `type`，不再 Invalid params 退回。

### 修复：权限对齐收紧，单次授权只允许单次操作

- 移除会话内「始终允许」缓存：DSH 单次授权只放行本次操作，不再自动扩展为 always。
- 新建、恢复及后续轮次在发送前检查权限模式，映射失败停止本轮。
- OMP 审批选项解析区分单次 / 始终（allow / reject × once / always），支持
  reject_always；stdin 错误直接失败本轮而非挂住。

### 修复：OMP 会话恢复携带当前模型，适配器并发与落盘健壮性

- OMP `switch_session` 带上 DSH 当前选择的 provider + modelId，模型从 models.yml
  改名后恢复会话不再报「Could not restore model」。
- 同一后端会话并发执行加锁；注册表串行落盘，避免较早快照覆盖并发会话的新绑定。
- promptOnce 流内联处理权限事件；dropProvider 清理会话级缓存；event-translator
  捕获 error 事件；绑定回写实际 thinking 档位；OMP Plan 注入提示词约束说明。

### 修复：测试连接改用表单草稿，而不是已保存的旧配置

- 现象：配置页填好检测到的命令（node.exe + npx-cli.js），还没点底部的「保存」就点
  「测试连接」→ 报的却是已保存的 `command: npx` 的 `spawn npx ENOENT`，看起来「改了也没用」。
- 修复：客户端 probe 请求带上当前表单的后端配置（`draft`）；宿主 `settingsWithDraft`
  把它合并进本次临时 provider 的构造（不写回、不影响已保存配置），Codex 配置摘要也用
  草稿的 homeDir。保存后仍需重载插件才能注册路由（这一点不变）。

### 修复：交付卡片路径只认真实普通文件（曾出现 `//`、`/\` 等垃圾卡片）

- 实测旧逻辑把正文里的 `//`、`/\` 这类目录根当成了已存在路径 → 生成 `path: "/\"` 的
  交付卡片。现在 `collectFilePaths` 只接受 `statSync(...).isFile()` 的真实文件、
  拒绝以斜杠结尾的目录，并把路径统一成正斜杠、按不区分大小写去重；
  linkify 同样改为「只链接真实普通文件」。

### 修复：未闭合 tool-call 的存量会话修复（step/end leaves unresolved tool call）

- 隔离验证用 DSH 加载路径校验器 `assertReleasedV4Relationships` 复现：会话在
  `step/end` 处有未闭合调用 → 整份历史拒绝加载。
- 扩展 `scripts/repair-session-log.mjs`：在出问题的 step/end 之前插入一条 isError 的
  tool/result，后续 seq 与所有引用（sourceEventSeqs / surfaceOp / messageSeqs /
  shadowedSeqs / shadowedRange）整体后移；`audit-session-logs.mjs` 增加 unresolved 检测。
- 已对用户那份岛会话执行修复（插入 2 条，备份 `.bak-1798255658479`），复验通过 DSH
  加载校验器；全量 108 份会话审计 0 损坏。
- 另观察到 12 份旧会话的 `user/message` replacement 缺 sourceEventSeqs（非本插件写入，
  桥接不写 user/message），未改动。

### 修复：ACP v2 路径按真实 v2 契约归一（codex-acp 2.16 实测）

上一版「Codex 协商 v2」只在 v1 形状的桩上测过；对真实 codex-acp 2.16 的 v2
initialize / session/new / set_config_option / request_permission 逐条对照后，发现并修复：

- **能力字段位置**：v2 的 initialize 响应是 `capabilities.session.*`（不是 `agentCapabilities`），
  且 `mcp.http`、`delete` 都是「对象存在即支持」。归一后「测试连接」正确显示 HTTP MCP 可用，
  并在支持 delete 时真的删除模型探测用的临时会话（旧代码 `delete === true` 永远不成立）。
- **配置项字段名**：v2 的 SessionConfigOption 用 `configId`（v1 是 `id`）。旧代码找不到
  model / reasoning_effort / collaboration_mode → v2 Codex 模型目录为空、切模型与 Plan 静默失效。
- **set_config_option 的 type**：v2 要求 `type: 'id' | 'boolean'`，codex-acp v2 缺了直接
  Invalid params；现在按选项类型发送。
- **权限请求形状**：v2 是 `{title, description?, subject}`（不是 v1 的 `toolCall`）——
  旧代码读 `params.toolCall.toolCallId` 会抛 TypeError，用户永远等不到批准。现在 tool_call /
  command 两种 subject 都能映射到 DSH 审批。
- **usage_update 可空**：v2 的 `used/size` 是 nullish，现在只在都是有限数字时更新上下文占用。
- 实测（隔离 CODEX_HOME，真实 codex-acp@2.16.1 + v2）：probe「协议 v2；HTTP MCP 可用」、
  listModels 12 个模型（带档位）、createSession(model+thinking)、setPlanMode(true/false) 全部通过。

### 修复：回合中断时未闭合的 tool-call 会写坏会话历史

- 会话校验（`assertReleasedV4Relationships`，加载路径）在 step/end、turn/end 要求所有已声明
  的 tool-call 都已闭合；后端在工具执行中被取消 / 崩溃 / 插件卸载时，桥接留下未闭合的调用，
  step/end 被 SessionFormatError 拒绝，整份历史随后无法加载。
- 修复：流结束（正常 / 异常 / 取消）一律调用 `BackendToolJournal.settlePending(sessionId)`，
  给仍打开的调用补一条 isError 的 tool/result；`deliverables/presented` 写入失败也会保证
  present 的 tool/result 一定落盘。
- 测试：journal 单测（settlePending / 跨会话隔离）+ adapter 级（中断后必须闭合、正常完成不重复闭合）。

### 修复：浮空 Promise 拒绝会触发 DSH fatal（unhandledRejection）

- DSH 的 `installFailLoud` 把 unhandledRejection 视同 fatal 并退出进程。`void this.cancel()`、
  `void provider.dispose()`、`void forwardSteer()`、`void adapter.dispose()` 都没有 catch，
  后端连接已关闭 / 写入失败时会变成一次宿主退出。现全部加 `.catch(() => undefined)`。

### 修复：握手自检没有总超时；设置页阻塞检测每次按键都重跑

- 「测试连接」的握手路径绕过了 20 秒超时（ACP startTimeoutMs 默认 120 秒，客户端 30 秒就超时）；
  现在握手与模型目录一样包在 20 秒 `withinProbeTimeout` 里。
- 已启用后端阻塞横幅的 detect effect 依赖整个 settings，输入一个字符就 spawn 一轮版本探测；
  改为 600ms 防抖。

### 新增：后端产物投影为 DSH 原生交付卡片（deliverables/presented）

- 之前只做了 markdown 链接，不是 DSH 的文件卡片。宿主 present 工具写的是会话事件
  `deliverables/presented`（客户端 ui-deliverables 渲染 PresentedFileCard：侧栏预览 + 原生打开）。
- 桥接在该轮最后一步之后写一条合成的 `present` 工具生命周期（声明 → tool/call → presented →
  单条 append 的 tool/result），把本轮工具参数及正文里真实存在的绝对文件路径（轮内限 8 个、
  同会话去重）交付为原生卡片；失败静默降级。
- 经 `validateSessionLog` 与桌面壳审阅；adapter 级测试覆盖轮尾发卡与同会话去重。

### 新增：Codex 成为一等后端，三后端（OMP / OpenCode / Codex）统一管理

- Codex 配置项：`enabled`（默认关闭）、`command`、`args`、`cwd`、`homeDir`、
  `contextWindows`、`update`；不再藏在 CCGUI legacy 循环里借用 OpenCode 的工作目录，
  也不再 `noModelDiscovery`（模型目录现在真的会进 DSH 选择器）。
- 设置页新增 Codex Tab：启用开关、命令与参数、工作目录、数据目录、上下文窗口覆盖、
  更新包与包管理器、版本与更新、后端会话列表；概览改为三后端计数。
- Codex 协议适配（对真实适配器握手验证后确定）：默认 `codex-acp@2.16.1`；思考档位用
  `reasoning_effort`（low/medium/high/xhigh/max/ultra/persistent）；DSH Plan →
  `collaboration_mode=plan`，普通轮 `default`，权限沙箱 `mode` 不被 Plan 改写
  （`planOption` 可配置，OpenCode 仍用 mode=plan/build）；`session/resume` 不支持时按
  `loadSession` 能力回退 `session/load`；新增 ACP `promptOnce`，压缩摘要 / 标题用独立
  临时会话执行并流式返回文本，不再命中 `UNSUPPORTED_OPTION`。
  注：`codex-acp@2.5.0` 不公布 `reasoning_effort`，故默认版本升到 2.16.1。
- 新增开发期自检脚本 `scripts/smoke-codex-acp.mjs`：对真实适配器做
  initialize / session/new / set_config_option / close，打印能力与 config option。
- ACP usage 兼容标准字段 `thoughtTokens` / `cachedReadTokens` / `cachedWriteTokens`
  与 OpenCode 旧字段，Codex 的推理与缓存 token 不再丢失。
- 不再宣称未实现的 `elicitation.form` 客户端能力（没有对应 handler，会让 agent 的请求
  落到 method-not-found）。
- Codex 会话目录：读 `session_index.jsonl` + `sessions/YYYY/MM/DD/rollout-*.jsonl`，
  给出标题 / cwd / 模型 / 文件路径；索引缺失时按 rollout 枚举；删除同时清索引行。
- Codex 历史导入：解析 rollout 的 `response_item` 消息（用户 `input_text`、助手
  `output_text`），跳过 reasoning / 工具调用 / AGENTS.md 与环境注入内容。
- 连接自检：新增 `probe` 控制动作与配置页「测试连接」，拉起一次后端读模型目录，
  返回模型数或失败原因（未注册 / 未登录 / 超时），不发送对话。
- 版本探测：npx / bunx 等启动器不再探 `--version`（那是包管理器版本），改用参数里的
  固定版本；未配包名时明确提示而不是显示假版本。
- 模型发现失败留痕：`BackendRegistry.modelDiscoveryErrors()` 进诊断包与事件日志。
- OpenCode 上下文窗口覆盖现在可在配置页编辑（此前只有 host 配置项，UI 写不进去）；
  JSON 编辑器带本地草稿与正整数校验，不会把敲到一半的文本弹回去。
- 涉及文件：`src/index.ts`、`src/shared/control.ts`、`src/host/control.ts`、
  `src/host/tooling.ts`、`src/host/session-catalog.ts`、`src/host/history.ts`、
  `src/host/backend/registry.ts`、`src/host/backends/acp-provider.ts`、`src/client/index.tsx`；
  新增 / 扩展测试：`test/backend-config.test.mjs`、`test/acp-integration.test.mjs`、
  `test/session-catalog.test.mjs`、`test/history.test.mjs`、`test/tooling.test.mjs`、
  `test/model-cache.test.mjs`、`test/control-endpoint.test.mjs`。

### 优化：Codex 品牌图标、配置页排版，以及真实自检暴露的两个健壮性问题

- 图标：Codex 改用 OpenAI 官方标识（simple-icons CC0 路径），不再用「CX」字母方块；
  会话徽标 / 设置页 / 概览 chip 统一生效。
- 配置页排版：字段网格改 `auto-fit minmax(240px,1fr)` 且顶对齐；启动参数与上下文窗口
  覆盖占整行、等宽字体、不换行（`wrap=off`），不再把包名折成两行；「应用」按钮与说明
  同行；更新包名标签缩短、说明下沉；概览里未启用的后端显示「未启用 + 启用保存后重载
  插件生效」，不再是一个误导的「—」。
- 静默看门狗（真实自检发现）：Codex 网关报错时适配器会内部重试约 200 秒，DSH 侧原先
  跟着干等。现在 ACP prompt / promptOnce 连续 120 秒没有任何事件即取消本轮并给出可读
  失败（`stallTimeoutMs` 可配，0 关闭）；正常长回合持续流式输出思考/工具事件，不会误杀。
- 会话锁重试（真实自检发现）：Codex 会话被桌面 / CLI / IDE 占用时 resume 报
  "in use by another Codex client"。现在等 1.5 秒重试一次；仍占用则提示「先在那边关闭
  会话或退出客户端」，而不是裸抛协议错误。`session/load` 回退只针对「不支持 resume」，
  业务错误不再被换个方法重试并覆盖掉提示。
- 新增开发期自检脚本 `scripts/selftest-codex-backend.mjs`：用插件自己的 provider 对真实
  适配器跑 模型发现 / 档位 / Plan / prompt / promptOnce / resume，逐阶段隔离失败。
  实测结论：发现 12 个模型且都带 effort 档位、createSession/setPlanMode/resume 锁提示
  均通过；**真实 prompt 目前被上游网关以 Internal error 拒绝**（与桥无关），桥的错误
  路径验证为「按看门狗时限失败、不挂起」。
- 涉及文件：`src/client/index.tsx`、`src/host/backends/acp-provider.ts`、
  `test/acp-integration.test.mjs`、`scripts/selftest-codex-backend.mjs`、
  `THIRD-PARTY-NOTICES.md`。


### 新增：DSH 权限预设映射到 Codex 权限沙箱

- 问题：外部进程不受 DSH sandbox 约束；Codex 默认 `mode=agent` 会自行放行写/执行，
  DSH 的只读预设只拦 `session/request_permission`，后端不发起请求时只读就形同虚设。
- 修复：`PermissionBridge.specOf` 暴露会话当前预设规格；adapter 每轮（含复用 provider）
  调 `setPermissionSandbox`；ACP provider 按 `sandboxModes` 映射到 agent 的权限模式
  （Codex：read-only → read-only、workspace-write → workspace-write、
  danger-full-access → agent-full-access），值相同短路、映射缺失不动、被拒绝时
  记事件并向 stderr 告警（权限不一致是安全问题，不能静默）。
- Plan 仍走 `collaboration_mode`，不会改写权限沙箱。
- 涉及文件：`src/host/backend/permission-bridge.ts`、`adapter.ts`、
  `src/host/backends/acp-provider.ts`、`src/index.ts`；扩展
  `test/acp-integration.test.mjs`、`test/permission-preset.test.mjs`。

### 修复：Codex 计划更新不再静默丢弃，未投影更新留调试痕迹

- `plan_update`（items / markdown）投影为 plan 事件；`subagent_*` 预留投影映射。
- 其余未投影的更新（terminal / compaction / cursor / session_info 等）写调试日志，
  排查「界面少了一块」时有线索，不再静默 return undefined。
- 已知限制：SDK 1.5.1 的通知 schema 不含 `subagent_spawned` / `cursor_update` /
  `terminal_output_chunk` 等变体，协议层校验即丢弃；升级 ACP SDK 后映射才会生效。
- 涉及文件：`src/host/backends/acp-provider.ts`；扩展 `test/acp-integration.test.mjs`。

### 新增：Codex 本机配置摘要进入连接自检与诊断

- 真实排障发现：Codex 的 `Internal error` 常来自本机 `config.toml`（自定义上游、
  `model_catalog_json` 指向的文件缺失），裸协议错误无法定位。
- 新增 `readCodexConfigSummary` / `formatCodexConfigSummary`：只读 model /
  model_provider / 对应 base_url / catalog 是否存在，不读任何凭据；probe 失败原因
  附带该摘要，诊断包 `extra.codex.config`  likewise 暴露。
- 涉及文件：`src/host/codex-config.ts`、`src/index.ts`；新增 `test/codex-config.test.mjs`。

### 新增：后端安装自动识别与一键启用（Orca 式「先识别、再兼容到可用」）

- 新增 `detect` 控制动作与 `src/host/detect.ts`：打开设置页自动扫一次 PATH、npm 全局
  shim、已知 exe 路径、Codex 桌面安装（WindowsApps 列目录被拒时退回 Appx 包查询）与
  登录状态；区分 **CLI / 桌面 / 两者**，给出可用判定、阻塞项与一键配置建议。
- 设置页每个后端卡片头显示识别胶囊（已识别 桌面/CLI/桌面+CLI + 版本 / 未识别到安装），
  阻塞项就地列出（未登录、catalog 缺失等），并提供「使用检测到的配置并启用」按钮，
  自动填 command/args/homeDir 并打开开关——用户不再手填路径。
- 概览芯片同步显示识别到的形态（桌面 / CLI / 桌面+CLI）。
- 本机实测：OMP CLI 19.8.6、OpenCode CLI 2.4.1、Codex **桌面**（无独立 CLI），
  并正确报出 `model_catalog_json` 缺失这一阻塞项。
- 涉及文件：`src/host/detect.ts`、`src/host/control.ts`、`src/shared/control.ts`、
  `src/index.ts`、`src/client/index.tsx`；新增 `test/detect.test.mjs`。

### 修复：打包回归测试不再经 prepack 无限递归

- `test/packaging.test.mjs` 用 `npm pack --dry-run --ignore-scripts --json` 校验包内容
  （运行产物 / locale / patch / 文档齐全、开发脚本与测试不进包、客户端版本注入一致）；
  不加 `--ignore-scripts` 会触发 prepack → check → 本测试 → pack 的递归挂起。

### 重构：ACP SDK 升级 1.5.1 → 2.16.0

- 1.5.1 的通知 schema 不含 terminal / subagent / cursor / state 等变体，协议校验层直接
  丢弃；2.16.0 覆盖这些变体，为流式终端输出与子代理投影铺路。
- 真实 OpenCode 链路复测通过（43 模型 / 建会话 / 一轮 prompt / usage / end_turn）；
  新增 `scripts/probe-opencode.mjs` 作为可复跑的链路自检。
- v1 协商下 v2 变体仍会被校验层丢弃（协议门控），映射代码为 v2 预留；测试据此断言
  「不打断整轮」而非假装有投影。

### 新增：流式工具增量投影到工具卡

- `terminal_output_chunk` / `tool_call_content_chunk` 投影为 `tool-update`；
  tool journal 对已声明的工具卡追加部分结果（保留映射等最终结果），无主增量忽略，
  不造孤儿卡片。长命令执行时界面能持续看到输出，而不是整轮空白。
- 涉及文件：`src/host/backends/acp-provider.ts`、`src/host/backend/tool-journal.ts`；
  扩展 `test/acp-integration.test.mjs`、`test/tool-journal.test.mjs`。

### 新增：Codex 协商 ACP v2，流式终端与回合结束语义对齐

- 实测 codex-acp 2.16 接受 protocolVersion 2；OpenCode 只支持 v1（v2 客户端校验其
  initialize 响应会失败）。新增 `protocol` 选项：Codex 走 v2，失败自动回退 v1 重建连接，
  OpenCode 等保持 v1 不受影响。
- v2 语义差异已对齐：prompt 响应只带 messageId，回合结束走 `state_update(idle)`
  （带 stopReason），用量走 usage_update；v1 路径行为不变。
- v2 下 `terminal_output_chunk` / `tool_call_content_chunk` 真正到达并投影为工具卡增量；
  子代理 `subagent_update` 不再被协议层丢弃。
- 涉及文件：`src/host/backends/acp-provider.ts`、`src/index.ts`；扩展
  `test/acp-integration.test.mjs`（v2 投影 / v1 回退 / v1 门控三条用例）。

### 新增：子代理投影为工具卡

- DSH 没有原生子代理事件；`subagent` 事件投影成一张「subagent:<name>」工具卡：
  spawn/running 声明（任务作参数），idle/completed/failed 收尾；收尾后再 running
  视为恢复，重新声明。重复 running 不重复声明。
- 涉及文件：`src/host/backend/tool-journal.ts`；扩展 `test/tool-journal.test.mjs`。

### 修复：一键启用写入 npx 导致宿主无 shell spawn 崩溃循环

- 现象：配置页一键启用 Codex 后，profile 配置写入 `command: npx`；DSH 以不带 shell 的
  spawn 启动后端，Windows + Node 22 的 PATH 里只有 `npx.cmd` / shell 脚本 `npx`，
  没有 `npx.exe` → `spawn npx ENOENT` 未捕获异常，宿主每 ~8 秒崩溃重启、页面无法打开。
- 修复：`detect.ts` 新增 `suggestedCommand()`，一键启用的建议命令先经
  `resolveWindowsCommand()` 展开成 `node.exe + npx-cli.js + 参数`（omp/opencode 同样处理），
  保证无 shell spawn 可启动；ACP `connect` 的 spawn 加 try/catch，启动失败转成可读的
  后端错误，绝不把同步异常逃给宿主。
- 涉及文件：`src/host/detect.ts`、`src/host/backends/acp-provider.ts`；
  扩展 `test/detect.test.mjs`。

### 修复：连接自检只握手，不再创建/遗留测试会话

- 「测试连接」改为 `probeConnection()`：只 initialize 握手（返回协议版本 / HTTP MCP /
  认证方式摘要），不建会话、不发 prompt；未启用的后端也能自检（按当前配置直接构造
  provider，不依赖路由注册）。
- 模型目录探测用的临时会话在支持 `session/delete` 的后端（Codex）上探测完即删除，
  不再污染用户的会话列表。
- 涉及文件：`src/host/backends/acp-provider.ts`、`src/host/backend/types.ts`、
  `src/index.ts`、`src/shared/control.ts`、`src/client/index.tsx`；
  扩展 `test/acp-integration.test.mjs`。

### 修复：reasoning:false 但声明了档位的模型整轮报 UNSUPPORTED_REASONING_EFFORT

- 现象：会话选 `tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k` + xhigh 整轮失败
  「does not support reasoning effort "xhigh"」。
- 根因：OMP `get_available_models` 对 `reasoning:false` 的模型不带 thinking，桥接目录
   consequently 发布 `reasoning: undefined`；DSH 核心见「模型不支持任何档位」而请求带
  xhigh，直接抛 UNSUPPORTED_REASONING_EFFORT。但 models.yml 的 `thinking.levels`
  才是 `set_thinking_level` 的合法集合（该模型声明了 low/minimal/high/xhigh/medium）。
- 修复：RPC 映射同时认 `thinking.levels` 与 `thinking.efforts`，声明了档位即发布
  reasoning（含 defaultLevel → defaultEffort）；OMP provider 再用 models.yml 补齐
  RPC 缺失的 thinking，目录与后端实际接受集合一致。
- 涉及文件：`src/host/backends/omp-rpc-client.ts`、`src/host/backends/omp-provider.ts`；
  扩展 `test/omp-integration.test.mjs`（3 条用例）。

### 修复：上下文占用再次显示 ~666K/262K（100%）的历史问题

- 现象：上下文弹层总占用 ~666K/262K=100%，但分解（系统提示词/工具定义/对话消息）
  合计仅 ~51K；底部累计 738K tok。
- 根因：OMP `get_state.contextUsage.tokens` 实测是**累计处理量**（可远超窗口）。桥接
  把它存为上下文占用后，聚合型 usage 超窗被校正时 `correctedUsage` 拿这个 666K 当
  input 上报，DSH 计量遂显示 666K/262K；分解才是真实 prompt 估算。
- 修复：OMP provider 先算尾段切片压力再报上下文占用，占用超窗时用切片压力校正
  （percent 同步重算）；adapter 侧同样防御——超窗占用用本轮最近一段切片压力兜底，
  没有切片就丢弃，不再把累计值喂给计量。
- 涉及文件：`src/host/backends/omp-provider.ts`、`src/host/backend/adapter.ts`；
  扩展 `test/omp-integration.test.mjs`（累计 666000 → 上报 50000 切片压力）。

### 修复：反引号包裹的产物路径不再丢失文件卡片

- 现象：后端回复把产物路径写在反引号里（`D:\…\genshin-summer-island.html`），界面只剩
  灰色行内代码 chip，之前做的可点击文件卡片消失。
- 根因：linkify 把全部行内代码列为保护区域；模型用反引号包路径时整段被跳过。
- 修复：行内代码若内容整段是一条磁盘上真实存在的绝对路径，同样改写成
  `[路径](</路径>)` 文件卡片链接（反斜杠统一正斜杠）；其余行内代码、围栏代码块、
  已有链接与自动链接仍原样保留。
- 涉及文件：`src/host/backend/linkify.ts`；扩展 `test/linkify.test.mjs`。

### 复盘：问题为什么反复出现，以及发布门禁

- 根因一：**测试桩编码了「我们以为的后端行为」**。OMP 累计 contextUsage、
  reasoning:false 仍接受 levels、npx 无 shell 不可 spawn、v2 prompt 响应只带 messageId、
  反引号路径——每一处都是真实契约与假设的偏差，桩按假设写所以全绿，用户一用就炸。
- 根因二：**缺少跨层不变量**。目录 efforts 必须等于后端接受集合、上下文占用不得超过
  窗口、建议命令必须可无 shell spawn、路径的各种写法都应产出卡片——此前按个案修补，
  同一类问题换一条路径复发。
- 根因三：**发布只跑单测+构建**，没有真实后端门禁，也没有运行时阻塞提示，问题留到部署后暴露。
- 对策：`test/fixtures/real/` 真实载荷夹具 + `test/real-contracts.test.mjs` 契约不变量；
  `scripts/release-gate.mjs`（`npm run gate`，`--live` 追加只读真实自检：OMP 目录、
  OpenCode/Codex 仅握手，不建会话不发 prompt）；配置总览对已启用后端的已知阻塞项置顶横幅。
- 涉及文件：`test/fixtures/real/*`、`test/real-contracts.test.mjs`、`scripts/release-gate.mjs`、
  `package.json`、`src/client/index.tsx`。

### 残留风险（部署前必读）

- Codex 真实对话依赖本机到 OpenAI 的网络出口与 `config.toml` 上游配置；握手/模型目录/
  权限沙箱/计划模式已验证，对话端到端未在本机闭环（环境侧）。
- 后端→DSH 的图片回传、elicitation/terminal/fs 客户端能力未实现（未向后台声明，故后端不会请求）。
- 卡片链接改写在 block-end 生效，旧消息不回填；会话导入覆盖 OMP/OpenCode 目录。
- v2 流式终端/子代理投影依赖后端实际发送对应变体；v1 后端按协议门控丢弃。

### 修复：流式工具结果把会话历史写坏（历史加载失败）

- 现象：打开旧会话报 `SessionFormatError: tool/result … has no advertised tool lifecycle`，
  整份历史拒绝加载。
- 根因：v4 会话校验里**第一条 surfaceOp 'append' 的 tool/result 即关闭该 call 的生命周期**；
  桥接旧版把流式部分结果与最终结果都按 append 写，第二条 append 被判孤儿 → 历史损坏。
- 修复：`tool-journal` 首条结果 append、其后部分/最终结果一律 `replace` 覆盖上一条结果
  表面节点；无主结果先补声明+tool/call 再写，绝不留孤儿；replace 失败宁可不写也不退化 append。
- 存量修复：`scripts/repair-session-log.mjs` 把同 call 的后续 append 结果改写为 replace
  （不改 seq、无需重排引用），自动备份；已对本机损坏会话执行（117 条转换、0 丢弃），
  全量会话审计 0 损坏。
- 涉及文件：`src/host/backend/tool-journal.ts`、`scripts/repair-session-log.mjs`；
  扩展 `test/tool-journal.test.mjs`、新增 `test/repair-session-log.test.mjs`。

### 修复：工具结果 replace 必须沿用消息身份（content-only 规则）

- 现象：首轮存量修复后仍报 `invalid seed event …: tool/result surface replacement may
  change only content`。
- 根因：v4 校验要求 replace 的 tool/result 除 content 外逐字段等于被覆盖那条结果
  （含 `message.id`）；桥接与首轮修复脚本都给新结果生了新 UUID → 校验拒绝。
- 修复：journal 的 replace 沿用上一条结果的 message（仅换 content）；修复脚本二次 pass
  把存量 replace 的非 content 字段规范化为被覆盖结果的值（幂等）。
- 验证：修复后的会话通过 DSH 自带 `validateSessionLog`（dsh-session-store）全量校验。
- 涉及文件：`src/host/backend/tool-journal.ts`、`scripts/repair-session-log.mjs`；
  扩展 `test/tool-journal.test.mjs`、`test/repair-session-log.test.mjs`。

### 新增：会话日志安全审计纳入发布门禁

- 会话历史损坏属致命缺陷（用户会话直接打不开），故把「桥接写入类损坏」检查进发布门禁：
  `npm run gate -- --sessions` 扫描全部已存会话日志，命中孤儿结果 / 同 call 重复 append /
  replace 身份不一致即红；`scripts/audit-session-logs.mjs [--repair]` 可独立检查或批量修复。
- 本机全量 98 份会话审计：桥接类损坏 0（损坏那份已修复并通过 DSH 自带 validateSessionLog）。
- 涉及文件：`scripts/audit-session-logs.mjs`、`scripts/release-gate.mjs`、`README.zh.md`。

### 修复：异步 spawn ENOENT 仍会带崩宿主（换环境复现的致命坑）

- 现象：另一环境（DSH 0.3.0-rc.4 / node 24）启用 Codex 后仍 `fatal uncaught exception:
  spawn npx ENOENT` 崩溃循环。栈为 `ChildProcess._handle.onexit → onErrorNT`：
  Windows 无 shell spawn 的 ENOENT 走**异步 error 事件**，上一版只 try/catch 了同步 throw，没挂 handler。
- 修复：ACP connect 给子进程挂 `once('error')`，转成可读后端失败并与 initialize 竞速；
  spawn 失败不做 v2→v1 回退（不是协议问题）。OMP/detect 原本已有 error handler，复核确认。
- 兜底：PATH 找不到 npx/npm 时，`resolveWindowsCommand` 回退到 node.exe + 自带
  `npm/bin/npx-cli.js`（execPath 旁 / APPDATA/npm / ProgramFiles/nodejs 三处候选），
  无 shell 也能启动；找不到才报可读错误。
- 涉及文件：`src/host/backends/acp-provider.ts`、`src/host/windows-command.ts`；
  扩展 `test/acp-integration.test.mjs`（异步 ENOENT 不崩）、`test/windows-command.test.mjs`（兜底）。

## 0.1.0 — 2026-12-23


### 修复：OMP 模型「已存在但不可用」——模型页藏掉了未启用模型，新增模型也不会进 enabledModels

- 现象：`~/.omp/agent/models.yml` 里已有 `laptop/deepseek-v4.1-flash-1214`，渠道页/上游差异也能看到它，但 DSH `tianque-omp` 选择器没有它，OMP TUI 也找不到、选不了。
- 根因：OMP 19.8 的 `get_available_models` / TUI 选择器 / `set_model` 都按 `config.yml` 的 `enabledModels` 白名单过滤；桥接的 OMP 控制台「模型」页只拿 `get_available_models` 当列表，于是白名单外的模型在控制台也不可见，根本没有地方可以勾选启用。渠道页新增模型只写 `models.yml`，不会写 `enabledModels`。
- 修复：
  - 模型页改为 `models.yml` 目录与 OMP 可用模型的并集（`mergeConsoleModels`）：已配置未启用的模型现在会显示为「已停用」，可直接点状态胶囊启用。
  - 纠正 `enabledModels` 语义：空数组在 OMP 里表示「不做白名单过滤 = 全部启用」，界面按真实启用状态显示；首次停用单个模型会把「全部」展开成显式白名单，并阻止把最后一个启用模型停掉（否则空数组会反转成全部启用）。
  - 控制台 `addModel` 成功后自动把 `provider/model` 追加进 `enabledModels`（仅当白名单非空）；`enabledModels` 写入、渠道字段修改、模型增删后立即 `BackendRegistry.invalidateModels('omp')` 重新发现并 `llm/models-updated`，不再等 10 分钟 TTL。
  - OMP 模型缓存指纹并入 `models.yml` / `config.yml` mtime，外部（TUI、`omp config`）改配置后下次读取即失效。
  - 控制台保存 enabledModels / 添加模型后重拉配置、可用模型与 provider 三份状态；相关请求超时放宽到 60s，容纳 `omp config` 子进程与 OMP 模型发现。

### 修复：OMP 模型缓存落盘并发冲突会遗留大量 `.models.tmp`

- 现象：`~/.dsh/tianque-backend-bridge/` 里积压数百个 `.<uuid>.models.tmp`（约 29MB）；模型目录快速刷新时 `rename` 偶尔失败、不通知宿主。
- 根因：多后端并发发现各自调用同一 `models.json` 的写临时文件 + rename；Windows 上并发替换目标文件会 EPERM/EBUSY，失败分支不清理临时文件，而且落盘失败还把内存目录更新与 `onModelsUpdated` 一起跳过。
- 修复：同一实例内串行落盘、快照在执行时取；rename 对 EPERM/EBUSY 小退避重试；失败清理自己的临时文件；内存目录与通知先于落盘并相互独立；启动时清理超过 5 分钟的旧 uuid 临时文件。

### 修复：DSH Goal 与 Computer Use 无法经宿主工具透传给外部后端

- 现象：DSH 请求的 tools 里有 `get_goal` / `create_goal` / `update_goal` / `cua_run_code`（最近桥接会话的 `request/header` 实测 50 个工具里包含它们），但桥接默认 allow 只有 `skill/read/grep/glob`，模型从来收不到这些工具。
- 根因（Goal）：`extractPrompt` 只认 `source.kind === 'user'`；`dsh-goal-round-driver` 的自动续跑提示是 `source.kind === 'goal'` 的 user 消息，被整条跳过并报 empty user prompt，goal 第一轮续跑就断。
- 根因（工具说明）：Goal 生命周期规则在 DSH 系统提示词的 `tool:goal` section，CUA 的 `cua` API 用法在 `computer-use:dsh-cua` section；外部后端有自己的 system prompt，看不到这两段，只给 schema 的话模型不会用（`cua_run_code` 描述里没有 `cua.getApp` 等方法）。
- 根因（Computer Use 图片）：CUA 截图在 DSH 工具结果里是 `ImageBlock`（attachment 引用），桥接 `executeTool` 只保留 text，图片被丢弃；用户消息里的图片块同样因为只认内联 `data/base64` 而读不到。OMP 模型 `input` 模态没有映射给 DSH，CUA 截图准入还会抛 `MODEL_DOES_NOT_SUPPORT_IMAGES`。
- 修复：
  - 默认允许的工具新增 `get_goal`、`create_goal`、`update_goal`、`cua_run_code`、`cua`（执行仍走 DSH `tools.resolve/execute`，权限、审批与 CUA 应用授权仍由 DSH 负责）。
  - `extractPrompt` 接受 `source.kind === 'goal'` 的续跑提示。
  - `DshToolBridge.refreshGuidance` 通过 `systemPrompt.assemble({ scope: agent })` 只读提取 `tool:goal` / `computer-use:dsh-cua` section，附在对应宿主工具描述后（OMP host tools 与 ACP MCP `tools/list` 共用）；取不到说明时只记 debug，不影响工具本身。
  - 宿主工具结果支持 `{type:'image', data, mimeType}`：带 attachmentId 的 DSH 图片通过 attachment store `readImage` 读字节并转 base64；读图失败降级为文本说明；用户消息/插话里的图片引用同样解析后传给后端。
  - OMP `get_available_models` 的 `input` 映射为 `BackendModel.inputModalities`，`BackendAdapter.listModels/resolveModel` 透传给 DSH；OMP 声明支持 image 的模型现在能通过 CUA 截图准入。
- 新增测试：`test/omp-console.test.mjs`、`test/console-models.test.mjs`、`test/model-cache.test.mjs`、`test/goal-cua-forwarding.test.mjs`，并补 `test/omp-config.test.mjs`（写入后缓存同步）、`test/omp-integration.test.mjs`（input 模态映射）。

### 描述：功能描述重写，随下一版本发布

- package.json 的 description、README 中英文首段统一重写：突出「每会话固定后端 + DSH 原生界面 + 模型/思考档位/Plan/权限两侧互通 + 会话导入与配置控制台」。
- 新增 `locale/en.json`、`locale/zh.json` 声明 `meta.title` 与 `meta.description`，插件页描述不再回落到英文 package 字段。
- 市场与 README 新增三张展示图（模型页、角色页、会话输入框统计），工程路径与会话 id 已打码；market.json、screenshots.json 同步登记。

### 清理：测试桩里的真实内网地址与形似真 key 的样例值

- models.yml 的测试样例里用了真实的私有域名与内网网关地址，样例 key 也形似真凭据。
  已全部换成 RFC 5737 文档网段（`192.0.2.0/24`）与明显的测试值（`sk-test-key-a` 等），
  仓库不再暴露内部地址；provider 样例名也改成中性的 `local-gateway`。

### 清理：市场截图不再携带真实会话内容

- `dsh-market/screenshots/sessions.jpg` 里有真实的会话标题、内部项目路径与会话 id，
  属于不该进公开仓库的内容，已删除，市场清单同步只保留插件配置页截图。
- 截图脚本同步加固：去掉硬编码的本机绝对路径（puppeteer-core 改为按仓库/上级目录解析，
  browser profile 改为仓库内 `.shots-profile/` 并 gitignore）；脱敏从「只打码用户名」
  扩到路径与会话 id；会话列表整块折叠；**并加了一道守卫——没走到插件自己的配置面板
  就不允许覆盖旧素材**（此前选择器随 DSH 改版失效时，会把插件列表页甚至会话页存成市场图）。

### 修复：控制端点的信任边界收敛

- 现象：控制端点没有凭据，允许来源是「任意 loopback 端口」。用户机器上任何一个
  监听在其它 loopback 端口的网页，都能用 `fetch` 驱动端点：触发 `omp update` /
  `npm install -g`、改写 `~/.omp/agent/config.yml` 与 `models.yml`（含 API Key）、
  删除后端会话。
- 根因：`ALLOWED_ORIGIN` 允许 `http://localhost:<任意端口>`，等于把端点开放给
  本机上任何本地网页；端点本身也没有任何凭据。
- 修复（三层）：
  - **来源收敛**：宿主给出 web host 的 origin（`webserver.getOrigin()`）后，只信这一个
    （外加同端口的 `localhost`/`127.0.0.1` 两种写法）与桌面壳 `tauri://localhost`；
    拿不到 origin 时（老版本宿主、测试替身）才退回宽松的 loopback 白名单。
  - **客户端自定义头**：POST 必须带 `X-Dsh-Bridge`。自定义头不是 CORS 简单头，
    浏览器会先发预检，跨站请求在浏览器层就被拦下；预检响应同步放行该头。
  - **Host 校验**：必须指向本端点的监听端口，挡 DNS rebinding。
- 附带：CORS 响应只在来源通过校验时回显 `Access-Control-Allow-Origin`（原先对无
  Origin 的请求回 `*`）；写操作在 DSH 日志里留一条带来源的记录。
- 没有引入共享密钥：client 半边跑在浏览器里，宿主的 volatile 配置引用只有 `get()`，
  无法在运行时写入插件配置，因此两侧无法同时持有同一个秘密。残余边界写进 README。
- 新增 `test/control-endpoint.test.mjs` 10 条：来源判定、写操作识别，以及缺自定义头、
  外来来源、外来 Host 头、预检、正常请求六种端点行为。

### 修复：OMP 侧的 DSH 工具改走后端原生宿主工具通道

- 现象：DSH 工具在 OMP 里只能通过会话创建时写死的 MCP 扩展暴露，工具集在会话中途
  变化（DSH 按步骤放行工具不同）不会更新；`host_tool_call` 帧一律被回成
  「DSH host tools are not enabled」。
- 根因：OMP 提供原生 `set_host_tools` 通道（`pi-coding-agent/src/modes/rpc/rpc-mode.ts`
  的 `set_host_tools` 分支），桥接没有接通，而是走了自造的 MCP 扩展路径。
- 修复：适配器把当前步骤的 DSH 工具以宿主工具声明下发给后端（`dsh_` 前缀，避免与
  OMP 内置的 read/grep/glob/bash 重名——后端注册同名宿主工具会直接报错），后端发起
  `host_tool_call` 时由宿主执行并用 `host_tool_result` 回传；`host_tool_cancel` 会中止
  进行中的调用。工具集按指纹比对，只在变化时重新下发。
- 移除：OMP 侧的 MCP 扩展生成（`DshToolBridge.ompExtension`）与 `--extension` 参数；
  ACP 后端仍走 `mcpServers`，启动时的遗留 extension 文件清理保留。
- 新增测试：`test/omp-host-tools.test.mjs`（声明下发、执行回传、异常回传、无执行器
  兜底、取消中止）、`test/adapter-host-tools.test.mjs`（适配器下发与热更新）、
  `test/tool-bridge-compat.test.mjs` 补 3 条（声明前缀、指纹、执行映射）。
- 实测（真实 omp 19.8.2 + 一个本地部署的模型）：
  `set_host_tools` 被接受，模型选中 `dsh_echo` 后 OMP 发 `host_tool_call`，
  宿主执行器收到 `{message:'hello-world'}` 并回传 `echo:hello-world`，模型把该返回值
  原样复述——宿主工具通道在真实后端上跑通。

### 修复：DSH 用户与项目指令此前被桥接整条丢弃

- 现象：用户在 DSH 里写的 AGENTS.md / 全局指令，后端模型完全看不到。
- 根因：`dsh-agent-instructions` 把规则渲染成 `source.kind === 'agent-instructions'`
  的 user 消息；而 `adapter.extractPrompt()` 只取 `source.kind === 'user'` 的最后一条
  消息，这类消息被整条跳过。
- 修复：新增 `instructionBlocksOf()` 单独挑出指令消息，内容变化时才补发一次
  （后端有自己的会话历史，重复发送既浪费上下文又让模型误以为规则被反复强调）。
- 顺带修掉一个真实故障：未提交会话的临时绑定被 `agent/pre-step` 钩子清掉后，
  适配器仍会复用缓存里的 provider，既不重建会话也不写回绑定，随后
  `store.update` 抛「no backend session binding for DSH session」把整轮打断。
  现在绑定缺失时会回收旧 provider 并重建会话。

### 修复：OMP 的 plan 模式切换被当成提示词发给模型

- 现象：会话进入 plan 模式时，后端模型会收到一条多余的 `/plan` 用户输入。
- 根因：OMP 的 `/plan` 是 **TUI-only** 内置命令（`builtin-modes.ts` 的 spec 只有
  `handleTui`，没有文本模式 `handle`）；RPC 文本模式下
  `executeAcpBuiltinSlashCommand` 因缺少 `handle` 返回 false，`/plan` 被
  `session.prompt(text)` 原样发给模型——实测 OMP 日志出现
  `Model request preparation`（inputMessages:1）证实模型确实收到了它。
- 修复：`OmpRpcClient.setPlanMode()` 不再下发 `/plan`（保留为空操作，ACP 后端
  仍走各自实现）；plan 语义改由适配器以提示段落告知后端
  （`Plan mode is active: ...`，`adapter.ts` 的 `planNotice`）。
- 新增 `test/plan-mode.test.mjs` 2 条：plan 激活时后端 prompt 带 plan 提示且不再下发
  斜杠命令；未激活时不带提示。

### 修复：DSH 辅助模型请求（压缩摘要 / 标题）在后端被拒绝

- 现象：OMP/OpenCode 会话触发上下文压缩时，`dsh-compaction-basic` 发
  `purpose: 'compaction'` 的 `ctx.llm.stream()`，桥接适配器一律抛
  `UNSUPPORTED_OPTION` → 摘要生成失败，长会话无法压缩。
- 修复：`BackendProvider` 新增可选 `promptOnce`（临时会话执行辅助请求，不写主会话历史）；
  `OmpBackendProvider.promptOnce` 用 `--no-session` 的临时进程，设置模型/档位后 prompt 并关闭。
  `adapter.stream()` 遇到 `purpose` 时改走 `streamAuxiliary()`：把**全部 messages**（含
  replay 前缀与压缩指令，而不只是最后一条用户消息）渲染成文本发给后端，用
  `BackendStreamTranslator` 投影成 StreamChunk；不建工具桥、不碰 store 绑定与主会话。
  不支持 `promptOnce` 的后端（当前 ACP）仍明确报 `UNSUPPORTED_OPTION`。
- 修复：`agent/disposed` 回调补清 `activeSteers`（插话活跃入口），避免 agent 释放后残留。
- 新增 `test/skill-invocation.test.mjs` 2 条：辅助请求渲染全部消息并走 promptOnce/临时
  provider 释放、不支持时清晰报错。
- 说明：plan/subagent 事件在 DSH 架构里本就不通过 StreamChunk 传递（DSH 原生 ACP 同样
  走 subagents 服务与会话事件），故不做违反契约的投影。

### 优化：OMP 控制台「模型」分区排版 + 上游模型发现

- 模型列表改为 provider 分组卡片（响应式双列，滚动区限高 320），每组独立全选/取消，
  支持按 id/显示名搜索；保存按钮按 `enabledModels` 是否变更禁用，并显示「有未保存的修改」。
- 四个分区 Tab 改为分段控件（选中态用 OMP 强调色），与页面主 Tab 视觉一致。
- 新增「上游模型发现」：host 侧 `ompProviders { op: 'upstream' }` 并发请求各 provider
  的 `{baseUrl}/models`（用 models.yml 的 apiKey，密钥只留主机侧；8s 超时；兼容
  `{data:[...]}` / `{models:[...]}` / 纯数组），返回每个 provider 的 ok/models/error；
  面板按 provider 展示上游数量、未收录模型，可单个「添加」进 models.yml 并自动勾选
  （点「保存模型」后启用）。实测：本地网关 3 个成功；另两个 provider 分别网络不通与拒连，
  第三个被上游限流（429），均如实显示错误。
- 新增 `test/omp-providers.test.mjs` 2 条：响应解析与本地 HTTP 桩（Bearer key 校验、
  失败 provider 错误、密钥不回显、未知 provider 拒绝）。

### 新增：OMP 配置读写控制通道（供 OMP 控制台 UI 使用）

- 控制端点新增 `ompConfig` action：`list`（`omp config list --json`，短缓存 15s，
  `force` 可刷新）/ `set`（`omp config set <key> <value>`，非字符串值 JSON 序列化）/
  `reset`（`omp config reset <key>`）。
- 新增 `src/host/omp-config.ts`（`OmpConfigService`）：键名格式与存在性校验（来自
  真实 schema 列表）、写入串行化、写后失效缓存；敏感键（token/secret/apiKey/password
  等 16 个）读取时只标 `redacted` 不返回值，写后不回显。
- 子进程默认 `shell: false` 直接传 argv：实测经 cmd.exe 转发会剥掉 JSON 双引号导致
  `["a","b"]` 变 `[a,b]`；仅 `.cmd` shim ENOENT 时回落 `shell: true`。
- 新增 `test/omp-config.test.mjs` 6 条：列表解析+脱敏+缓存/force、set 序列化与键校验、
  敏感键不回显、reset、值序列化、失败错误可读。

### 新增：OMP Provider 模型目录编辑（models.yml）与模型预设

- 控制端点新增 `ompProviders` action（list / setField / addModel / removeModel），
  新增 `src/host/omp-models.ts`（`OmpModelsService`）读写 `~/.omp/agent/models.yml`：
  provider 列表（baseUrl/api/auth/模型数）+ 脱敏 `hasApiKey`、修改 baseUrl/api/apiKey、
  增删模型；yaml Document 按路径改字段、写前备份 `models.yml.bak-ui-<时间戳>`、原子 rename。
- OMP 控制台「模型」分区新增「Provider 与模型目录」折叠面板：每个 provider 可改
  baseUrl、设置 apiKey（密码框，留空不变）、删除模型、添加模型（id + 可选显示名）。
- OMP 控制台「角色」分区新增「模型预设（modelPresets）」区块：应用 / 删除已有预设，
  或把当前角色保存为新预设（名称校验 `^[a-zA-Z][\w-]*$`）。
- 新增 `test/omp-providers.test.mjs` 4 条：列表与 apiKey 脱敏、setField 写回与备份、
  增删模型、未知 provider/字段/重复或缺失模型拒绝；真实 models.yml 实测 4 个 provider
  正确解析、输出不含 apiKey。

### 新增：运行中插话（steer）转发到 OMP

- 现象：DSH 里 OMP 回合进行中发送「插话」（steer，inbox next-step）要等整个 OMP 回合
  结束才会被 DSH 当新一步 claim——桥接的一个 DSH step 等于一整轮 OMP prompt，插话
  退化成排队。
- 修复：`OmpRpcClient` / `OmpBackendProvider` 新增 `steer(text, images)` → OMP RPC
  `steer`（`rpc-types` 原生 `steer` 命令，运行中注入当前回合）；`BackendProvider`
  增加可选 `steer?`（目前仅 OMP 实现）。
- 适配器在 `stream()` 期间登记 `activeSteers[sessionId]`，监听 DSH
  `agent/inbox/inserted`：消息进 `next-step`（steer）且来源为 `user` 时立即转发给后端，
  成功后从 DSH inbox 移除并补记 `user/message`（避免回合结束后被再次 claim 重发）；
  转发失败保留在 inbox，退回排队语义。`next-turn`（followup）与注入类来源不转发。
- 新增 `test/steer-forward.test.mjs` 2 条：运行中 steer 转发/移除/补记，以及
  followup 与非 user 来源不触发转发。

### 修复：DSH 权限预设映射到后端审批（只读/完全访问/切换失效）

- `PermissionBridge` 按 DSH 会话权限预设（`permissionPresets.current/resolve`）判定：
  - `danger-full-access + never` → 直接放行（原有逻辑保留）；
  - `read-only` 沙箱 → 后端主动发起的审批请求一律拒绝（只读类工具后端本就免审批，
    会问的都是写/执行类；原先会弹 DSH 审批，用户误点允许即可写工作区外）；
  - 其余（`workspace-write + ask`）走 DSH 审批弹窗。
- 审批卡片 reason 增加工作目录（`agent.session.header.cwd`）与「始终允许」提示语，
  并注明切换权限预设后重新询问。
- 「始终允许」缓存由 `Set` 改为 `Map<key, 预设签名>`：同一预设下同名工具免重复弹窗，
  切换预设后旧缓存自动失效。
- 新增 `test/permission-preset.test.mjs` 5 条：完全访问免问、只读拒绝、审批理由含
  工具信息+工作目录、预设切换使缓存失效、cancel/rejected/unavailable 映射。

### 修复：OMP 更新卡片无效，改走 OMP 自更新通道

- 现象：OMP 的「版本与更新」卡片只有当前版本、无最新版本且无更新按钮；填了包名也判错。
- 根因：OMP 通过 `omp update` 自更新替换二进制（`~/.bun/bin/omp.exe` 19.8.2），
  bun 全局清单仍停在 18.22.2、npm 最新 19.8.4；插件卡片的 `update.package` 默认空 →
  只探版本不查更新；即便填 `@oh-my-pi/pi-coding-agent`，安装版本读 bun 清单也永远显示有更新。
- 修复：`tooling.ts` 新增 `checkOmpSelfUpdate()`（`omp update --check`，解析
  `Current version` / `New version available`，无后者视为最新）与 `runOmpSelfUpdate()`
  （`omp update`）；`control.ts` 的 `status` / `update` 对 OMP 优先走自更新通道，
  旧版 OMP 无 `update` 子命令时回退到原 npm/bun 包逻辑。
- 客户端更新卡片：OMP 显示当前/最新版本与执行更新按钮（命令提示 `omp update`），
  并加「更新通道（stable/canary）」与「启动时自动更新」开关（写 `update.channel`/`update.auto`）。
- 实测：`checkOmpSelfUpdate('omp')` → 当前 19.8.2 / 最新 19.8.4；新增 3 条解析测试。

### 新增：OMP 标签页「OMP 控制台」可视化配置 UI

- OMP 标签页新增「OMP 控制台」卡片（位于 OMP 配置与版本卡片之间），四个分区：
  - 模型：`enabledModels` 按 provider 分组勾选、全选/清空、刷新；模型清单来自新增的
    `ompConfig { op: 'models' }`（复用 `registry.listModels('omp')`，不另起 `omp models` 慢进程）。
  - 角色：`modelRoles` 角色列表（default/smol/slow/vision/plan/commit/tiny/memory/task/
    advisor/judge/widget 及自定义项）——模型下拉 + 档位输入（datalist），组合为
    `provider/model[:effort]` 保存。
  - 能力：Computer Use（`computer.enabled/display/maxWidth/maxHeight/agentCursor/takeover`）、
    浏览器与联网（`browser.enabled/headless`、`web_search.enabled`）、审批与上下文
    （`tools.approvalMode`、`compaction.enabled/thresholdPercent`、`defaultThinkingLevel`）、
    技能（`skills.enabled`、`skills.enableSkillCommands`）。
  - 高级：搜索 713 个配置键（键名或说明）、按类型渲染编辑器（布尔开关 / 文本 / 数字 /
    数组与对象 JSON textarea + 应用），默认展示 60 条可展开全部；脱敏键只显示占位。
- 开关/下拉立即保存；文本与数字失焦或回车提交、失败回滚草稿；JSON 字段本地解析错误提示。

### 修复：`/技能名` 显式引用在 OMP/OpenCode 后端不生效

- 现象：在 DSH 输入框里用 `/技能名` 显式调用技能，OMP/OpenCode 后端只收到字面文本，
  拿不到技能正文（模型驱动的 `skill` 工具调用正常，是用户显式引用失效）。
- 根因：DSH `dsh-tool-skill` 的 `agent/pre-step` 钩子会扫描用户消息里的 `/name` 手势，
  注入 `source.kind === 'skill-invocation'` 的 `<skill_content>` user 消息
  （`@deepseek-ai/dsh-tool-skill/lib/index.js:842-875`、`SKILL_GESTURE:1044`）；
  桥接适配器 `extractPrompt()` 只取 `source.kind === 'user'` 的消息，`skillCatalogOf()`
  只认 `skill-catalog`，`skill-invocation` 注入被整体跳过。
- 修复：`adapter.ts` 新增 `skillInvocationsOf()`，把最后一条 assistant 消息之后注入的
  `skill-invocation` 文本并入发给后端的 promptText；注入消息虽在后续步骤的历史里，
  但已在 assistant 回复之前消费过，按无状态规则不再重发（插件重载也不重发）。
- 新增 `test/skill-invocation.test.mjs`：注入收集、忽略普通/catalog/plugin 来源、
  去重保序、忽略已消费注入、stream 集成验证首次注入且后续步骤不重发，共 6 条。


### 修复：OMP 高级设置把数组 / 对象配置渲染成普通文本框

- 现象：高级页里 `enabledModels`、`modelRoles`、`modelPresets` 等 `type=array/record` 的项输入框是空的；失焦或输入会把字符串写回数组/对象键，`omp config set` 校验失败。
- 根因：`ConfigControl` 只实现了 boolean / number / enum / 普通文本，没有按 `entry.type` 处理 array 与 record（与 CHANGELOG 原先描述的「数组与对象 JSON textarea」不一致）。
- 修复：新增 `JsonConfigControl`，数组 / record 用 JSON 文本框编辑，应用前先 `JSON.parse` 并校验顶层类型（数组必须是数组、record 必须是非数组对象）；解析或类型错误只在控件内报错、不调用宿主写配置；保存成功后回显格式化 JSON。另修正数字输入清空时被当成 `0` 写回、文本失焦时无条件写入的问题。
- 新增 `ENUM_OPTIONS.defaultThinkingLevel` 的 `auto` 选项；未知枚举值会自动补显当前值，避免现有配置在选择器里隐身。
- 涉及文件：`src/client/omp-tabs.tsx`。

### 修复：凭据脱敏误伤 token 计数与 secrets 开关

- 现象：高级页里 `composer.tokenRate`、`compaction.keepRecentTokens`、`memories.*TokenLimit` 等数字/布尔项显示为「已配置（不回显）」，`secrets.enabled` 也无法查看/修改。
- 根因：`SECRET_KEY` 用 `token|secret|...` 子串匹配任意键名，且不看值的类型，把所有含 Token 的上下文预算键和 `secrets.enabled` 开关都当成凭据。
- 修复：只认以敏感词结尾的键（`token` / `secret` / `apiKey` / `password` / `cookie` / `credential(s)`），并跳过 boolean / number / enum 类型；真正的字符串凭据（`auth.broker.token` 等）与含凭据的 record（`images.urls.credentials`）继续脱敏，写回缓存也不回显。新增测试覆盖 token 计数可编辑、`secrets.enabled` 可读写、`auth.broker.token` / `images.urls.credentials` 仍脱敏。
- 涉及文件：`src/host/omp-config.ts`、`test/omp-config.test.mjs`。

### 修复：OMP 角色页保存思考档位报「未知的 OMP 配置键：modelRoleEfforts」

- 现象：角色页点击思考档位并保存，顶部报错 `未知的 OMP 配置键：modelRoleEfforts`。
- 根因：OMP 19.8 的 `omp config list --json` 里没有 `modelRoleEfforts` 这个键；每个角色的档位直接编码在 `modelRoles` 选择器值末尾（如 `laptop/deepseek-v4.1-flash-1017:max`）。此前角色页把档位当独立配置写入，必然被 `omp config set` 拒绝；而且带 `:max` 后缀的现有角色值也无法在模型下拉里正确选中。
- 修复：新增 `splitRoleSelector` / `joinRoleSelector` / `applyRoleDrafts`，从 `modelRoles` 的值里拆出模型与 `:档位` 后缀供页面回显；保存时只写 `modelRoles`，把四个页面角色的模型与档位合成 `provider/model[:effort]`，并原样保留 judge/advisor/memory 等页面外角色。模型 id 本身以 `:max` 结尾时按字面模型处理，不清空已有后缀。
- 涉及文件：`src/shared/omp-roles.ts`、`src/client/omp-tabs.tsx`、`src/client/omp-console.tsx`；新增 `test/omp-roles.test.mjs`。

### 修复：从 OMP 会话「打开」后落进未分组，工作目录已有对应 Workspace 也不归属

- 现象：从 OMP 会话列表点「打开」，新建的 DSH 会话进入「未分组」，而 `Tianque3DGraph` 等目录的 Workspace 分组明明存在。
- 根因：`openEntry` 把 `uiWorkspace.connectWorkspace` 解构成局部函数 `connect` 后单独调用，丢失了 `this`；`UiWorkspaceService.connectWorkspace` 内部访问 `this.connectBlank` 抛 TypeError，被 catch 后走了 `sessions.create({ cwd })` 的兜底路径，所以只带 cwd、没有 Workspace 成员关系。
- 修复：始终以 `uiWorkspace.connectWorkspace(workspaceId)` 方法形式调用；目录没有匹配的 Workspace 时，先用 `workspaces.create({ path })` 创建（或幂等取回）该目录的 Workspace 再连接；路径归一化统一斜杠并让盘符 / UNC 路径在浏览器没有 `process` 时也按 Windows 规则忽略大小写。创建或连接失败才回退原 `sessions.create` 路径。
- 涉及文件：`src/client/index.tsx`。

### 优化：OMP 模型页补加载态、可编辑思考档位，并在“获取上游模型”时自动带入上下文

- 加载态：获取模型 / 获取上游模型 / 添加 / 删除 / 保存字段 / 保存 apiKey / 应用差异
  全部改为按钮内旋转圈 + “获取中… / 保存中… / 删除中…”文案，并按动作各自禁用，
  不再共用一个 busy 让所有按钮一起转；差异审阅的「确认应用」也不会再只靠禁止点击暗示进度。
- 思考档位：模型详情新增「思考档位」编辑器（minimal/low/medium/high/xhigh/max 多选 +
  默认档位），写入 models.yml 的 `thinking: { mode: effort, levels, defaultLevel }`；
  同时展示 OMP 实测可用档位（`get_available_models` 的 thinking.efforts），一键套用。
- 上下文自动带入：`ompProviders upstream` 现在解析上游 `/models` 的常见字段
  （`context_length` / `context_window` / `max_model_len` / `max_input_tokens` /
  `limits.context` / `top_provider.context_length`，输出上限同理，
  `input_modalities` 等模态字段），随上游模型列表返回 `meta`；差异审阅里的新增行
  显示并预填上下文与输出上限，应用时一并写进 models.yml。上游不给这些字段的网关
  （如当前 laptop 中转）保持留空，可在差异页手填。
- 模型编辑不再「先删再加」：新增 `updateModel` 操作按字段原地更新，保留 `compat` /
  `input` 等未编辑字段（旧实现对已存在模型改显示名/窗口会把整条记录重写掉）。
  显式传 `null` / 空串 / 空数组表示删除该字段；数字字段校验为正整数，档位与模态白名单校验。
- 模型列表新增“思考档位”列；渠道页模型 chip 显示上下文窗口摘要，tooltip 带显示名、窗口与档位。
- OMP 设置控制台标题栏显示插件版本（`v0.1.0`），与插件设置页共用
  `src/client/version.ts` 的构建期注入版本。
- 涉及文件：`src/shared/control.ts`、`src/shared/console-models.ts`、`src/host/omp-models.ts`、
  `src/host/control.ts`、`src/host/omp-console.ts`、`src/client/omp-ui.tsx`、
  `src/client/omp-console.tsx`、`src/client/omp-tabs.tsx`、`src/client/version.ts`；
  测试补 `test/omp-providers.test.mjs`（上游元数据、addModel 档位/模态、updateModel 原地更新与字段删除）、
  `test/console-models.test.mjs`（档位/输出上限合并）、`test/control-endpoint.test.mjs`（updateModel 属写操作）。

### 修复：OMP provider 改名后旧模型选择器让「切换模型 / 上下文压缩」整轮失败

- 现象：切换模型时报
  `Cannot switch to cli-omp/tianque-local-ai/...: context compaction failed: Model not found: AIFramware/qwen4-35b-a3b-abliterated-df2-256k`。
- 根因：OMP 的 `AIFramware` provider 改名为 `tianque-local-ai` 后，DSH 会话头与
  `sessions.json` 绑定里仍是旧选择器。OMP 的 `set_model` 按 `provider/modelId` 精确匹配
  `enabledModels` 目录，回 `Model not found`；压缩/标题等辅助请求带着同一个旧选择器，
  在切换模型前先跑，于是压缩失败把切换也一起打断。桥接原样透传旧选择器，没有任何修复。
- 修复：
  - 新增 `healModelSelector`（`src/host/backend/model-alias.ts`）：选择器仍在目录 → 原样；
    provider 段仍在（模型确实不存在）→ 原样，让后端报准确错误；provider 段已消失且 id
    段在当前目录唯一 → 映射到新 `provider/id`；多候选 / 空目录 / 无 provider 段 → 原样。
  - `resolveModel` 用修复后的选择器查找上下文窗口，并回报修复后的 id（DSH 用它比较
    窗口、决定压缩），避免「按不存在的模型算窗口」。
  - 主请求在 `providerFor` 前修复选择器，`setModel` 成功后把修复值写回绑定，旧会话
    下一次请求即自愈。
  - 辅助请求（压缩摘要 / 标题）修复后仍不在目录时丢掉模型覆盖，让 OMP 用当前模型；
    `promptOnce` 对 `set_model` 被拒也降级继续，摘要不再导致整轮失败。
  - `OmpRpcClient.setModel` 在 `Model not found` 时按 `get_available_models` 修一次再重试，
    并记录 `model selector remapped` 日志；`OmpBackendProvider.setModel` 记录真正生效的模型。
  - `BackendRegistry.ensureModels`：目录为空（冷启动）时等一次发现，已有目录立即返回；
    空目录按 TTL 负缓存，避免「后端确实没有模型」时每次解析都起发现进程。
- 测试：新增 `test/model-alias.test.mjs`、`test/stale-model-heal.test.mjs`（主请求自愈并写回绑定、
  忽略切换时用绑定模型、resolveModel 窗口、辅助请求修复/降级）；`test/omp-integration.test.mjs`
  补 `set_model` 拒绝未知模型、改名重试、不可修复时仍明确失败、`promptOnce` 降级；
  `test/model-cache.test.mjs` 补 `ensureModels` 冷启动与空目录负缓存。

### 修复：OMP provider 改名后旧模型选择器让「切换模型 / 上下文压缩」整轮失败

- 现象：`Cannot switch to cli-omp/tianque-local-ai/…: context compaction failed: Model not found: AIFramware/…`。
- 根因：上游 provider 从 `AIFramware` 改名 `tianque-local-ai` 后，DSH 会话绑定与压缩辅助请求仍带旧选择器；OMP `set_model` 精确匹配 `provider/modelId`，辅助请求也带旧模型，于是整轮切换失败。
- 修复：新增 `healModelSelector`（provider 消失且 bare model 唯一命中才映射，provider 仍在但模型缺失不乱猜）；`BackendRegistry.ensureModels` 冷启动等待一次发现、空目录按 TTL 负缓存；主请求在路由前修复选择器并写回 `sessions.json`；辅助请求优先沿用会话绑定模型、其次让 OMP 默认选择；`setModel` 遇 `Model not found` 自动重新发现并重试；OMP 辅助请求被拒时降级继续。
- 涉及文件：`src/host/backend/model-alias.ts`、`registry.ts`、`adapter.ts`、`backends/omp-provider.ts`、`backends/omp-rpc-client.ts`；新增 `test/model-alias.test.mjs`、`test/stale-model-heal.test.mjs`。

### 修复：ACP 后端（OpenCode 等）静默挂起、用量丢字段与辅助请求不可用

- 静默看门狗：上游网关报错时适配器会内部重试数分钟，DSH 侧原先跟着干等。现在 prompt / promptOnce 连续 120 秒没有任何事件即取消本轮并给出可读失败（`stallTimeoutMs` 可配，0 关闭）；正常长回合持续流式输出思考/工具事件，不会误杀。
- 会话锁：resume 撞「session in use by another client」时等 1.5 秒重试一次，仍占用则提示先在对端关闭会话；`session/load` 回退只针对「不支持 resume」，业务错误不再被换个方法重试并覆盖提示。
- 用量兼容：同时读 ACP 标准字段（`thoughtTokens` / `cachedReadTokens` / `cachedWriteTokens`）与 OpenCode 旧字段，推理与缓存 token 不再丢失。
- 辅助请求：新增 ACP `promptOnce`，压缩摘要 / 标题用独立临时会话执行并流式返回文本，不再报 `UNSUPPORTED_OPTION`。
- 能力声明：撤回没有 handler 的 `elicitation.form` 客户端能力，避免 agent 的请求落到 method-not-found。
- 连接自检：新增 `probe` 控制动作与配置页「测试连接」，拉起一次后端读模型目录，返回模型数或失败原因（未注册 / 未登录 / 超时），不发送对话。
- 版本探测：npx / bunx 等启动器不再探 `--version`（那是包管理器版本），改用参数里的固定版本；未配包名时明确提示。
- 模型发现失败留痕：`BackendRegistry.modelDiscoveryErrors()` 进诊断包与事件日志，不再静默留下空目录。
- OpenCode 上下文窗口覆盖现在可在配置页编辑（此前只有 host 配置项，UI 写不进去）；JSON 编辑器带本地草稿与正整数校验。
- 涉及文件：`src/host/backends/acp-provider.ts`、`src/host/backend/registry.ts`、`src/host/control.ts`、`src/host/tooling.ts`、`src/shared/control.ts`、`src/client/index.tsx`；扩展 `test/acp-integration.test.mjs`、`test/tooling.test.mjs`、`test/model-cache.test.mjs`、`test/control-endpoint.test.mjs`。

## 0.0.11 — 2026-12-17

### 修复：OMP 后端会话模型未下发

- 现象：模型选择器显示所选模型（如 `chcnav/deepseek-v4.1-flash-1214`），OMP 会话却
  一直跑自己的默认模型（`modelRoles.default`）；会话 jsonl 里的 `model` 与界面不符，
  换后端注册表、omp 侧 `models.yml` 都正常，问题只在插件。
- 根因：0.0.8 把 create/resume 里的 `client.setModel(...)` 直发改成走 provider 的
  `setModel`（为档位容错），但 `session.model` 仍预置成 `options.model`，新 setter 的
  相等短路使 `set_model` 一次都不下发；adapter 每轮的 `setModel` 同样被预置短路，
  永远不纠正。0.0.8 给档位改了「以 get_state 真实值为准」，模型却漏改了。
- 修复：`createSession` / `resumeSession` 的 `model` 预置改为 `get_state` 的真实值
  （与档位同一原则；get_state 未回报时为空串，确保 `setModel` 必下发）。后端已处于
  所选模型时仍走相等短路，不多发 RPC；`set_model` 被后端拒绝时整轮显式失败，
  不再静默跑错模型。
- ACP provider（claude/codex/opencode 等）不受影响：其 create/resume 的 `model` 预置
  本就取自后端 `configOptions` 的真实值，相等短路是真实的「已在该模型」判定。
- `test/omp-integration.test.mjs`：桩改为按 `get_state` 回报会话真实模型并计数
  `set_model`；新增 3 条用例——后端初始模型与请求不同必须下发、相同则跳过、
  resume 同样下发。

### 兼容：DSH 0.3.x 核心

- `engines.dsh` 与 9 个 `@deepseek-ai/dsh-*` peerDependencies 的范围从
  `>=0.2.2-rc.1 <0.3.0` 放宽为 `>=0.2.2-rc.1 <0.4.0`。插件在 0.3.0-rc.2 上实际
  运行正常，旧上界 `<0.3.0` 落后于事实；市场卡片的兼容标注同样取自该范围，
  放宽后才会如实显示支持 0.3.x。

### 市场收录：精选展示截图

- 新增 `market.json` 与 `dsh-market/screenshots/`：市场卡片轮播用的精选截图
  （插件设置页，隐私信息打码、压缩入库）。此前无精选图，市场只能回退到
  自动抓取 README 的截图。
- 新增 `scripts/market-shots.mjs`：截图工具——驱动本地 DSH Web GUI 走到插件
  设置页，对用户名等隐私串打码后压缩落盘，供展示图更新时复用。

### 界面：设置页布局改版（方案 C）

- 顶部保留一张大长概览卡：插件名 + 版本徽标 + 两后端启用芯片 + 说明文字；卡内下半
  以细分隔线分三列统计——已启用后端数（n/2 与名称）、后端会话数 · 项目数（由会话
  面板上报）、当前标签页后端的当前版本（由更新卡上报）。
- 配置卡片：卡片头为「{后端} 配置」加启用开关（开关控件、后端色轨道）；正文改双列
  网格，标签在上、输入框在下。
- 版本与更新卡片：检查更新 / 执行更新按钮收进卡片头右侧；当前版本、已安装、最新版
  与更新命令改为行内键值。
- 后端会话改为表格：会话 / 模型 / 更新 / 状态 / 操作五列；项目分组头行可点击折叠
  （名称 + 计数芯片 + 目录）；数据行带后端图标与悬停高亮；操作改为文字按钮
  （打开 / 跳转 / 删除）。表格收进圆角容器：表头淡底、行距与悬停加强、分组头行
  悬停高亮、空态为虚线占位框；会话标题后跟等宽短 ID 便于区分同名会话。
- 概览卡不做整块渐变填充：三列统计以语义色圆点标识（启用后端蓝、会话数紫、当前
  版本取对应后端强调色），列间细分隔线，数字等宽（tabular-nums），整体干净大气。
- 从后端会话列表打开 / 创建 DSH 会话时，优先落进与后端目录匹配的 Workspace
  （宿主 workspaces 服务 + uiWorkspace.connectWorkspace），导入的会话直接出现在
  侧边栏对应分组；无匹配或创建失败时回落原创建路径（进入 Ungrouped）。
- 分段 Tab 控件与键盘左右切换、主/次按钮分层保留；样式仍全部走宿主主题变量加回退
  值，行悬停与操作按钮悬停经面板根注入的小样式标签实现（内联样式无法表达伪类）。

### 修复：ds-bot 改写 sessionId 导致 `agent is not live`

- 现象：DSH 会话选中 OMP/OpenCode 路由后立刻「本轮运行失败
  `agent is not live: h:session:<hash>`」，每个新会话都复现；后端从未收到请求。
- 根因：**ds-bot 0.4.13 的 `llm/stream` 钩子 `cacheAffinitySession`**
  （`src/host/chatgpt.js:104-134`）会把所有非本地路由的请求 `options.sessionId`
  改写成 `stableCacheKey('session', sessionId)` 的 cache affinity key
  （`src/host/cache-key.js` → `h:session:<sha256 前 54 位>`），再重入
  `ctx.llm.stream(rewritten)`。它只豁免 `isLocalAgentRoute(provider)`
  （`local-*` 前缀），桥接注册的 `tianque-omp` / `tianque-opencode` 不在名单，
  适配器收到的 `options.sessionId` 已是改写后的 key，`agents.get()` 恒查不到。
  实测 `stableCacheKey('session','session-822b3ccc-…')` 与报错 id 逐字符一致。
- 修复：适配器新增 `resolveSession()`。先按原值 `agents.get()`（常规路径）；
  取不到且形如 `h:session:<hash>` 时，用同一 sha256 算法对 `agents.list()` 里
  每个真实 session id 反查，命中即精确还原，后续 store 绑定 / provider 缓存
  全部改用还原后的真实 sessionId（`resolveCacheSessionId` 导出供测试）。
- 附带：新增 `src/host/service-access.ts`（rootOf/serviceOf/unwrapService/
  rootAgentsOf），agents 服务优先从 application root 取、回退 isolate，兼容
  Cordis 4.x 严格 inject 守卫；诊断导出增加 `extra.agentRegistry`（live agent
  的 id/sessionId/status）用于同类问题定位。
- 新增 `test/session-cache-key.test.mjs`（还原、非首候选、非常规 key、无匹配）
  与 `test/service-access.test.mjs`（7 条兼容路径）。

## 0.0.10 — 2026-12-13

### 后端工具调用在界面上可见

- 适配器新增 `BackendToolJournal`：把后端的 `tool-call` / `tool-result` 投影成
  `tool/call`、`tool/result` 会话事件，界面按原生工具卡片渲染，长任务能实时看到
  后端在跑哪一步，不再整轮空白。
- `tool/call` 的 `arguments` 按会话契约写**参数 JSON 原文**（字符串）：界面用
  `PartialArguments.fromText` 解析，传对象会导致卡片构建失败、整轮不显示。
- 工具仍由后端（OMP / OpenCode）自己执行，DSH 只做只读投影，不进 DSH 的工具执行
  管线，因此不会出现「后端执行一次、DSH 再执行一次」。
- 单个工具输出超过 4000 字截断；图片与二进制内容不进卡片，避免撑大会话文件。
- 纯展示用途：会话不存在、`ctx.sessions` 不可用、表面约束不满足时全部静默降级，
  最多退化成普通追加，绝不影响整轮生成。
- 新增 `test/tool-journal.test.mjs`：事件投影与序号关联、非工具事件忽略、会话缺失
  降级、超长输出截断，共 3 条用例。

## 0.0.9 — 2026-12-11

### 适配 DSH Core 0.2.3-alpha.4 的工具 API

- 0.2.3 把工具服务搬到 `ctx.tools`，解析条件工具改为按当前步骤放行：
  `ctx.tools.executable(name, agent, toolSet)` + `ctx.tools.resolve({ agent, modelSelection, signal })`。
  旧实现只走 `ctx.get('tools').executable(name, agent)`，在新核心上 `executable` 不是函数。
- 现在优先 `ctx.get('tools')`（cordis 动态访问器，不要求 `inject`）；属性访问 `ctx.tools` 只作
  兜底并包在 try 里——未在 `inject` 声明时 cordis 会抛
  `cannot get property "tools" without inject`。同时兼容 `executable` / `get` 两种方法名。
- 每次工具调用先 `resolve` 出 toolSet（带当前步骤的 provider/model/effort），执行后 `dispose`。
- 工具服务缺失或形态不识别时**降级为不暴露工具**，不再抛错中断会话；adapter 侧给工具桥
  整体加了兜底（初始化失败只记事件与 debug 日志，本轮继续）；schema 同步也不再因为查不到
  定义而丢掉已放行的工具。
- 新增 `test/tool-bridge-compat.test.mjs`：新核心（三参 + resolve）、旧核心（两参）、
  服务缺失、resolve 失败、守卫抛错回退 `ctx.get`、两者都不可用时降级，共 7 条路径。

### 修复：上下文用量被后端累计值污染

- 后端（opencode / OMP）自报的 `usage` 是**会话累计**或**一轮多步之和**。原样透传后，
  DSH 把它当成本次请求的用量，面板出现 `~890K / 262K`、上下文 100% 的离谱数字
  （实测某 OMP 会话锚点 `total=909,781`，而同一轮 `input=8,113`）。
- `total` 一律按 DSH 契约由分量重算（输入 + 缓存读 + 缓存写 + 输出），不再回落后端自报值。
- ACP 的累计 usage 按每次 prompt 折算增量（计数回退视为后端换了会话）；OMP 本就是增量。
- 压力值（输入 + 缓存读 + 缓存写）超过模型窗口的 usage 判定为聚合值：改用后端自报的
  上下文占用（opencode 的 `usage_update` / OMP 的 `contextUsage`）作为本次 prompt 规模上报，
  输出保留本轮真实值；连占用都拿不到时才丢弃，避免继续污染面板。
- OMP 改成先报上下文占用、再报 usage；顺序反了只能用上一轮的占用做校正。
- 新增 `test/usage-normalization.test.mjs`：total 重算、聚合值替换、ACP 增量折算。

## 0.0.8 — 2026-12-08

### 修复：会话执行被插件自身打断

- **`BRIDGE_CLOSED`**：插件热重载/卸载会关闭后端连接并中断正在执行的轮次。现在用明确的
  失败码代替含糊的 `Backend turn cancelled`，并让 DSH 的 `llm-retry` 自动重试（最多 2 次、
  1s/2s 退避）。新插件实例会用 `resumeSession` 接回同一个后端会话。
- 连接/关闭路径上未清理的定时器已修复：ACP `initialize` 原先每次连接泄漏一个 120 秒定时器
  （会让进程退出多等 2 分钟，也会拖住 15 秒的模型发现超时预算）。

### 修复：思考等级（effort）错配

- ACP 的 `configOptions` 是**会话级**的，档位随模型变化。`listModels()` 现在**逐模型探测**
  真实档位（带 60 个模型上限、单次 1.5s、总计 8s 预算），结果写进 `models.json` 缓存。
  实测 45 个 opencode 模型得到 9 组不同档位；`laptop/*` 的真实档位是 low/medium/high/default，
  没有 `max`。
- 后端拒绝档位时不再让整轮失败：先按请求值下发，被拒后刷新当前模型的档位再试，仍失败则
  按档位顺序就近映射（`max → high`），最后才退回后端当前档位。`mode`（plan/build）同样容错。
- 切换模型后清空本地缓存的档位（后端会重置到新模型的默认档），避免“界面显示 max、实际跑
  default”这种不一致。

### 修复：上下文窗口

- 模型上下文窗口取自 `~/.config/opencode/opencode.json` 的 `limit.context` 与 models.dev
  缓存；缺失时切换模型会因 `no context capacity` 直接失败。现在同时支持 `opencode.contextWindows`
  显式覆盖。

### 界面

- “关于与致谢”从表单里移到保存条下方的折叠页脚，且**只在「通用」页出现**，不再每个 Tab 重复。
- 界面文案产品化：去掉实现细节（“静态说明，不随保存写入”、路由名、`requested=`、控制端点、包名映射等），
  错误提示改成用户能照做的说法。
- 保存按钮增加未保存状态：无改动时禁用，有改动时提示“有未保存的修改”，并标注保存范围
  （两个后端 + 通用设置）。
- 顶部路由冲突提示与致谢里的 CCGUI 共存说明合并表述。

### 诊断导出（问题定位）

- 设置页「通用 → 诊断」新增**导出诊断日志**：一键下载 JSON，包含插件/运行环境版本、配置
  （`apiKey`/`token`/`cookie` 等字段已脱敏）、各后端模型**真实档位与上下文窗口**、后端会话
  绑定、最近 400 条关键事件、以及 `debug.log` 尾部（未开调试时省略）。
- 关键事件常驻内存环形缓冲（不需要再开 `TIANQUE_BRIDGE_DEBUG`）：连接/模型切换/档位被拒与
  就近回落/卸载中断/后端切换被忽略/后端 stderr。
- 新增 `test/diagnostics.test.mjs` 覆盖脱敏、环形缓冲上限、导出结构与文件名。

### 发布产物

- `dist-package/` 下重新生成 `0.0.8` 的 `tgz` 与 `portable.zip`；两者都经过 `prepack`（= `npm run check`）门槛。

### 工程

- 新增进程内 ACP 协议集成测试（`test/acp-integration.test.mjs`）：逐模型档位、档位回落、
  mode 拒绝、prompt 流、运行中卸载返回 `BRIDGE_CLOSED` 而不是挂住。
- `npm test` 改用 `--experimental-test-isolation=none`，单进程跑完，不再每个文件起子进程。
- 新增 `scripts/verify-artifacts.mjs`：校验产物包含关键符号、源码不比产物新、客户端版本一致。
- `npm run check` 成为发布门槛，`prepack` 强制执行。

## 0.0.7 — 基线

- OMP / OpenCode 双后端接入、旧 CCGUI `cli-*` 会话接管、会话列表与历史导入、控制端点。
