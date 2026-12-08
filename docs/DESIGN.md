# DSH 多后端配置设计

- 日期：2026-11-30
- 状态：MVP 设计已确认
- 推荐插件名：`dsh-tianque-backend-bridge`

## 1. 背景

现有 `dsh-ccgui` 能把外部 CLI 接入 DSH，但存在两个结构性问题：

1. CLI 会话的 ACP usage 是按轮累计的数据，直接映射到 DSH 的按步统计会算错，因此 ccgui 主动不汇报用量。见 `dsh-ccgui/lib/session/read-step.js:58`。
2. CLI 有自己的 mode 时，ccgui 会让开 DSH 原生权限座位。见 `dsh-ccgui/lib/client.js:739`。

因此不建议继续在 ccgui 上扩展 OMP 完整能力，而是建立统一的后端配置框架：

- DSH 负责前端、会话持久化、权限入口和统计展示。
- 外部后端负责自己的 agent loop、工具、MCP、skills、压缩和子代理。
- 新建会话时选择后端，首次发送后后端固化。

## 2. 目标

MVP 需要实现：

1. 新建会话时选择 `DSH Native / OMP / OpenCode`。
2. 首次发送后 `backend` 不可修改。
3. 当前后端内支持模型、思考强度、Plan 模式切换。
4. DSH 原生会话 UI 不变，包括模型选择器、底部用量、权限位置和会话日志。
5. OMP 通过 RPC-ui 接入，尽量保留完整 OMP 能力。
6. OpenCode 通过 ACP 接入。
7. 外部后端审批映射到 DSH 原生审批。
8. 外部后端用量投影到 DSH 原生统计组件。
9. 提供 OMP 和 OpenCode 配置页。

## 3. 非目标

MVP 明确不做：

- 跨后端热切换。
- handoff 文档。
- 旧会话转为 subagent。
- 将 DSH 全部 tools/skills 自动注入外部后端。
- 为外部后端提供 DSH sandbox 级别的操作系统隔离。
- 自定义会话视图或替换 DSH 原生 UI。

后续如果做切换，应新建会话并显式交接，不修改已有会话的后端。

## 4. 命名

推荐命名：

| 项目 | 名称 |
|---|---|
| npm 包名 | `dsh-tianque-backend-bridge` |
| 插件 id | `tianque-backend-bridge` |
| 配置命名空间 | `tianque-backend-bridge` |
| 建议源码目录 | `<repo>/dsh-tianque-backend-bridge` |

不推荐 `dsh-tianque-dsh-bridge-agent`：

- `dsh` 重复。
- `agent` 会把多后端配置误局限成单一 Agent。
- `backend-bridge` 更准确地表达 DSH Native、OMP、OpenCode 的统一接入。

当前 `dsh-tianque-omp` 目录先保留，避免影响已有迁移包和 ccgui 参考资料。

## 5. 总体架构

```mermaid
flowchart LR
    UI[DSH 原生 UI<br/>模型菜单 / 权限 / 底部用量 / Plan]
    SESSION[DSH Session<br/>持久化 / projections / hooks]
    CORE[Backend Framework<br/>Registry / Event Translator / Permission Bridge / Usage Projector]
    NATIVE[DSH Native Provider]
    OMP[OMP Provider<br/>RPC-ui]
    OC[OpenCode Provider<br/>ACP]

    UI --> SESSION --> CORE
    CORE --> NATIVE
    CORE --> OMP
    CORE --> OC
```

框架层不直接渲染会话 UI，只负责：

- 后端注册与发现。
- DSH session 与 backend session 的映射。
- 事件、工具调用、思考内容和用量的翻译。
- 权限请求桥接。
- 模型、思考、Plan 控制。
- 后端配置和运行状态。

## 6. BackendProvider 接口

```ts
export type BackendId = 'dsh' | 'omp' | 'opencode'

export interface BackendModel {
  id: string
  name: string
  provider: string
  contextWindow?: number
  reasoning?: {
    efforts: Array<{ id: string; name: string }>
    defaultEffort?: string
  }
}

export interface BackendSession {
  id: string
  backend: BackendId
  model: string
  thinking?: string
  planMode: boolean
}

export interface BackendUsage {
  inputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  cost?: { amount: number; currency: string }
}

export interface BackendContextUsage {
  used: number
  size: number
  percent: number
}

export interface BackendProvider {
  readonly id: BackendId

  listModels(): Promise<BackendModel[]>
  createSession(options: CreateBackendSessionOptions): Promise<BackendSession>
  resumeSession(options: ResumeBackendSessionOptions): Promise<BackendSession>

  prompt(input: BackendPrompt): AsyncIterable<BackendEvent>
  cancel(): Promise<void>

  setModel(model: string): Promise<void>
  setThinking(level: string): Promise<void>
  setPlanMode(enabled: boolean): Promise<void>

  handlePermission(request: BackendPermissionRequest): Promise<BackendPermissionDecision>

  getUsage(): BackendUsage | undefined
  getContextUsage(): BackendContextUsage | undefined

  dispose(): Promise<void>
}
```

具体事件类型由各 backend 归一化，框架层只消费统一事件：

```ts
export type BackendEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call'; callId: string; name: string; arguments: unknown }
  | { type: 'tool-result'; callId: string; result: unknown; isError?: boolean }
  | { type: 'plan'; entries: unknown[] }
  | { type: 'permission'; request: BackendPermissionRequest }
  | { type: 'usage'; usage: BackendUsage }
  | { type: 'context'; usage: BackendContextUsage }
  | { type: 'complete'; stopReason: string }
  | { type: 'error'; message: string; code?: string }
```

## 7. 会话模型与不变量

会话元数据固定写入：

```text
backend: dsh | omp | opencode
backendSessionId: string
model: string
thinking: string
planMode: boolean
```

不变量：

1. `backend` 在首次发送时确定，之后不可修改。
2. 模型、思考强度、Plan 模式只能在当前后端内切换。
3. 跨后端切换 API 必须拒绝。
4. DSH Session 日志是持久化事实源。
5. backend session id 保存在 sidecar 中，用于恢复、取消和清理。
6. 外部后端拥有自己的 system prompt、tools、MCP、skills、compaction 和 subagents。
7. DSH 不把原生工具重复注入外部后端。
8. 禁用插件后，DSH Native 会话不受影响。

## 8. 接入方式：LlmAdapter 路线

MVP 不使用全局 AgentFactory 替换 DSH 原生 loop。

原因：

- DSH AgentFactory 是单槽，替换后原生后端难以按会话并存。
- 需要额外捕获和恢复原生 factory。
- 不利于“新建会话时选后端”的产品形态。

推荐沿用 `dsh-acp-adapter` 的路线：

1. OMP/OpenCode 注册为 DSH model provider。
2. 用户选择模型时 implicitly 选择后端。
3. DSH Native provider 保持默认。
4. 外部后端使用独立 preset，不加载 DSH 的 system prompt、tools 和 compaction。
5. DSH AgentLoop 只作为薄传输层，把用户输入交给 BackendProvider，再翻译后端事件。

外部后端 preset 应明确：

- 不注入 DSH system prompt。
- 不注入 DSH tools。
- 不启用 DSH compaction。
- 不启用 DSH subagent tools。
- 只保留会话、权限、统计和 UI 投影能力。

## 9. 后端实现

### 9.1 DSH Native

`DshBackendProvider` 直接包装现有 DSH agent loop：

- 模型、思考、Plan、权限、skills、MCP、压缩全部沿用 DSH 原生实现。
- 不改变现有行为。
- 作为默认后端和回归基线。

### 9.2 OMP

启动方式：

```bash
omp --mode rpc-ui --approval-mode always-ask --config <overlay.yml>
```

要点：

- 使用 RPC-ui 而不是 ACP，以保留完整统计、subagent frames、extension UI 和正常 MCP 发现。
- OMP 拥有自己的 system prompt、tools、MCP、skills、LSP、task agents。
- 模型角色通过 `modelRoles` overlay 管理。
- overlay 保存在 DSH 数据目录，不直接修改 `~/.omp/agent/config.yml`。
- 保存后用 `omp config get modelRoles --json --config <overlay>` 回读校验。
- RPC 客户端必须支持 ready、protocol v2、chunk 重组、请求关联、取消和 EOF 清理。
- RPC 当前没有 ACP 那种结构化 permission 帧，需要把 `extension_ui_request` 分类并映射到 DSH 审批。

### 9.3 OpenCode

启动方式：

```bash
opencode acp
```

要点：

- 使用 ACP stdio。
- 模型通过 `model` config option 切换。
- 思考强度通过 `effort` config option 切换。
- Plan 通过 `mode=plan` 切换。
- 权限通过 `session/request_permission` 映射到 DSH 审批。
- OpenCode 原生 skills、agents、commands、plugins、MCP 继续由 OpenCode 管理。
- ACP `usage_update` 提供 context 和 cost；prompt usage 提供 input/output/total。
- OpenCode 不保证提供 cache read/write 细分，缺失时不显示缓存命中。

## 10. UI 设计

### 10.1 新建会话

沿用 DSH 模型选择器，按后端分组：

```text
DeepSeek Native
OMP
OpenCode
```

选择模型时，后端随之固化。第一版不额外增加复杂的创建向导。

### 10.2 会话标题

显示只读后端标识：

```text
OMP · DeepSeek Flash
OpenCode · Claude Sonnet
DSH Native · DeepSeek
```

创建后不能切后端，但模型和思考强度仍可切。

### 10.3 配置页

放在插件详情页：

- 插件 → OMP
- 插件 → OpenCode
- DSH Native 继续使用原有设置

不新增自定义会话视图。

## 11. 能力映射

| DSH 能力 | DSH Native | OMP | OpenCode |
|---|---|---|---|
| 模型切换 | 原生 | RPC `set_model` | ACP `model` |
| 思考强度 | 原生 | RPC/ACP `thinking` | ACP `effort` |
| Plan | 原生 | OMP Plan Mode | ACP `mode=plan` |
| 权限 | 原生 sandbox + 审批 | 权限桥 | ACP 权限桥 |
| Skills | DSH skills | OMP skills | OpenCode skills |
| MCP | DSH MCP | OMP 原生 MCP | OpenCode 原生 MCP |
| 子 Agent | DSH 原生 | OMP 子代理树 | OpenCode child sessions |
| 压缩 | DSH 原生 | OMP 自己压缩 | OpenCode 自己压缩 |
| 会话恢复/分叉 | 原生 | RPC session 操作 | ACP list/resume/fork |
| 底部用量 | 完整 | RPC 完整 | ACP 部分，缓存细分不保证 |
| 速度 | 原生 | RPC 事件时间计算 | ACP 流时间计算 |

## 12. 权限桥

第一版统一走 DSH 原生权限座位。

### 12.1 OMP

交互式主后端固定使用：

```bash
--approval-mode always-ask
```

映射策略：

| DSH 权限预设 | OMP 行为 |
|---|---|
| 仅可查看 | 拒绝所有 write/exec 审批请求 |
| 工作区内修改 | 弹 DSH 原生审批卡 |
| 完全权限 | 普通请求自动允许，关键危险操作仍提示 |
| 自动审查 | 有审查服务则审查，否则回退人工审批 |

OMP 始终保持 `always-ask`，DSH 切换权限时不需要重启 OMP 进程。

### 12.2 OpenCode

ACP 权限选项：

- `allow_once`
- `allow_always`
- `reject`

注意：

- DSH 的一次允许不能自动升级为 OpenCode 的项目级 `always`。
- OpenCode 的 `always` 会保存项目级规则，必须由用户明确选择。
- 外部后端不是 DSH sandbox，配置页需要明确提示。

## 13. 用量与事件投影

### 13.1 OMP

RPC `get_session_stats` 提供：

- input / output / reasoning
- cacheRead / cacheWrite
- total tokens
- cost
- contextUsage

适配层按轮次记录 baseline，再计算 delta，写入 DSH：

- `assistant/message.usage`
- token usage projection
- sessionStats
- context occupancy

### 13.2 OpenCode

ACP 提供：

- input / output / total
- context used/size
- session cost

缓存细分缺失时：

- 不显示缓存命中。
- 不把未知值当 0。
- 不伪造速度或 token 数据。

### 13.3 速度

外部后端速度统一由以下数据计算：

- prompt 开始时间。
- 第一个 text/reasoning delta 时间。
- 最后一个 delta 时间。
- 本轮 output token delta。

不能拿整轮 token 除以最后一步时间。

## 14. 配置页

### 14.1 OMP 配置页

字段：

- omp 可执行文件路径。
- OMP profile。
- 版本、登录状态、连接状态。
- 主后端开关。
- `modelRoles`。
- fallback chains。
- task agent model overrides。
- MCP、skills、extensions 状态。
- 生成的 overlay 路径。
- 检查连接和测试一轮。

存储：

- DSH settings service 保存插件配置。
- overlay 写入 DSH 数据目录，例如 `~/.dsh/omp/profiles/<id>/config.yml`。
- 原子写入，写后回读校验。
- 不保存 API key、token 或 cookie。

### 14.2 OpenCode 配置页

字段：

- opencode 可执行文件路径。
- 版本、登录状态、连接状态。
- Provider/Model 目录。
- Agent/Mode 配置。
- Permissions 规则预览。
- Skills、MCP、plugins 状态。
- 检查连接和测试一轮。

OpenCode 继续使用自己的 provider 凭证和配置，DSH 不复制 token。

## 15. 模块划分

```text
src/host/backend/
  types.ts
  registry.ts
  session-store.ts
  event-translator.ts
  permission-bridge.ts
  usage-projector.ts

src/host/backends/
  dsh.ts
  opencode-acp.ts
  omp-rpc.ts

src/client/
  BackendConfigSection.tsx
  OmpConfigSection.tsx
  OpenCodeConfigSection.tsx
```

## 16. 实施顺序

### 阶段 1：框架骨架

- BackendProvider 接口。
- BackendRegistry。
- Session sidecar。
- 会话 `backend` 元数据。
- DSH Native provider。
- 原生 UI 回归基线。

### 阶段 2：OpenCode ACP

- `opencode acp` 生命周期。
- model / effort / mode。
- ACP 事件翻译。
- ACP 权限桥。
- ACP usage/context 投影。

### 阶段 3：OMP RPC-ui

- RPC 客户端和 v2 framing。
- OMP session 管理。
- model / thinking / plan。
- OMP 权限桥。
- OMP 完整用量投影。
- OMP subagent frames。

### 阶段 4：配置页

- OMP 角色 overlay。
- OpenCode 配置状态。
- 连接检查。
- 原子保存和回读校验。

### 阶段 5：生命周期加固

- resume。
- cancel。
- 进程树清理。
- Windows 路径和 stdio 隔离。
- 插件禁用后的原生 DSH 回归。

## 17. 验收标准

1. 新建会话时可以选择 DSH Native、OMP、OpenCode。
2. 首次发送后后端不可修改。
3. 当前后端内可以切模型、思考强度和 Plan。
4. DSH 原生底部用量组件仍然存在。
5. DSH 原生权限位置不变。
6. OMP/OpenCode 权限请求出现在 DSH 原生审批区域。
7. OMP token/cache/cost/context 能投影到底部统计。
8. OpenCode 不伪造缺失的缓存数据。
9. OMP 配置页可以修改 modelRoles 并回读成功。
10. OpenCode 配置页可以读取模型、effort、mode 和连接状态。
11. 禁用插件后 DSH Native 会话完全不受影响。
12. 不出现 ccgui 与 bridge 同时接管同一 OMP/OpenCode 路由的情况。

## 18. 风险

- DSH 版本 API 变化较快，实施前必须锁定 Desktop 实际 DSH 版本。
- OMP RPC 权限请求不是结构化 permission 帧，需要额外适配和测试。
- OpenCode ACP 的缓存细分不完整，底部统计只能显示后端真实提供的数据。
- 外部后端进程不受 DSH sandbox 限制，权限桥不等于操作系统隔离。
- 后端原生 skills 与 DSH skills 是两套体系，MVP 不做全量桥接。
- 外部后端的 compaction、subagents 和 tools 由后端自己负责，DSH 不应重复注入。

## 19. 参考资料

- OMP RPC：https://omp.sh/docs/rpc
- OMP ACP：https://omp.sh/docs/acp
- OMP SDK：https://omp.sh/docs/sdk
- OpenCode ACP：https://opencode.ai/docs/cli/acp/
- OpenCode Permissions：https://opencode.ai/docs/permissions/
- OpenCode Skills：https://opencode.ai/docs/skills/
- dsh-acp-adapter：https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter
- dsh-pi-agent：https://github.com/Micheleww/dsh-pi-agent
- DSH Subagent：https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/subagent
