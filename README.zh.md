# dsh-tianque-backend-bridge

让 DeepSeek Harness 在新建会话时选择固定后端：

- `DSH Native`
- `OMP`（`omp --mode rpc-ui`）
- `OpenCode`（`opencode acp`）

插件保留 DSH 原生会话 UI、模型选择器、权限入口和底部统计，只增加后端适配层与配置页。

## 状态

当前为 `0.0.8` beta。外部后端进程不受 DSH sandbox 限制；工具桥、OMP extension 和模型 provider 兼容性仍可能调整。

建议验证环境：DSH `0.2.2-rc.5`、OMP `19.4.0`、OpenCode `2.4.1`。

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

打包产物在 `dist-package/`：

| 文件 | 大小 | 用途 |
|---|---|---|
| `dsh-tianque-backend-bridge-0.0.8.tgz` | ~0.9 MB | 标准 npm 包，**推荐**（依赖由 pnpm 解析） |
| `dsh-tianque-backend-bridge-0.0.8-portable.zip` | ~6 MB | 自包含运行时依赖，用于离线/无网络环境 |

### 环境要求

- DSH（Desktop 应用或核心）`>= 0.2.2-rc.1`，Node `>= 22`。
- 不要把 `dsh` 全局 CLI 的旧版本（如 `0.1.5-rc.1`）当作验证环境：核心 API 差异会导致插件无法正常工作。
- 运行时需要宿主提供的 `@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-llm`；DSH 通过 `~/.dsh/profiles/node_modules` 共享这些包，所以**插件目录必须位于 `~/.dsh/profiles/` 之下**才能解析到。

### 方式一：tgz（推荐，已验证）

```bash
dsh plugin --profile <name> add <path-to>/dsh-tianque-backend-bridge-0.0.8.tgz
```

`pnpm` 会把 `@agentclientprotocol/sdk`、`yaml` 等运行时依赖装进插件自身的 `node_modules`，宿主包则从 `~/.dsh/profiles/node_modules` 解析。

### 方式二：便携目录（离线）

解压 `-portable.zip` 到 `~/.dsh/profiles/` 之下（例如 `~/.dsh/profiles/desktop/plugins/dsh-tianque-backend-bridge`），再在 DSH Desktop 的“插件 → 添加插件 → 本地目录”选择该目录。

目录内已带生产依赖，无需再 `npm install`；注意不要解压到 `%TEMP%` 等 `~/.dsh` 之外的路径，否则宿主包解析不到。

> 注意：`file:` 方式安装的包可能被 DSH 启动自愈当作 orphan 卸载（表现为“装了、重启就没了”）。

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

- 配置页按后端分 Tab（OMP / OpenCode / 通用），会话列表懒加载（展开才查询）
- 后端版本显示、更新检查（npm / bun 映射可配）、执行更新（固定白名单命令，活动会话时禁用）
- 后端会话管理：列表、打开为新会话（已绑定则跳转）、删除（后端 + DSH 会话都删，带确认弹窗）
- 打开既有后端会话时导入历史：把 OMP / OpenCode 会话尾部的真实对话（最近 60 条、单条 8 千字、总计 12 万字以内）按 DSH 事件模型写成 turn/step + 用户/助手消息，界面不再是空白新会话；会话标题回填成后端标题，会话顶部有一张上下文提示卡写明来源与导入条数；导入失败也会在会话里写明原因
- 诊断导出：设置页「通用 → 诊断」一键下载 JSON（版本、脱敏后的配置、各模型真实档位与上下文窗口、会话绑定、最近 400 条关键事件、debug.log 尾部），不需要开调试环境变量
- 控制通道：host 在 `127.0.0.1:39400`（被占用时顺延 10 个端口）起本地 HTTP 端点，client 直接 `fetch` 同步取结果；不写插件配置、不轮询
- DSH LlmAdapter 后端路由：设计标识 `tianque-omp` / `tianque-opencode` / `tianque-claude` / `tianque-kimi` / `tianque-codex` / `tianque-pi` / `tianque-codebuddy`
- 三层命名：设计标识 `tianque-*`、内部规范 key（`omp`、`pi`…）、CCGUI 迁移别名 `cli-*`（只存在于识别层，不进 `sessions.json`）
- `cli-*` 旧会话默认接管（无开关）；与其他插件路由冲突时在配置页提示，不静默跳过
- 通用 ACP provider：模型、effort、plan/build、权限、文本/思考、usage/context（opencode 与 legacy agent 共用）
- OpenCode 模型上下文窗口：ACP 只给 id/name，宿主从 `~/.cache/opencode/models.json`（models.dev 缓存）与 `~/.config/opencode/opencode.json` 的 `provider.<id>.models.<id>.limit.context` 补齐，供 DSH 计算压缩预算；也可用 `opencode.contextWindows`（模型 id → 窗口）显式覆盖。三个来源都没有该模型时会退回「无窗口」，切换模型时的压缩会直接失败，需要补 opencode 侧 `limit.context`
- OMP RPC-ui：模型、thinking、plan 命令、权限、文本/思考、usage/context
- 会话后端 sidecar：首次回复后钉住后端，切换请求降级为一次性提示并继续使用已绑定后端；`sessions.json` 启动自愈
- DSH 工具桥：ACP 后端走 `mcpServers`（按 agentCapabilities 校验），OMP 走会话级 `--extension`，启动清理遗留 extension 文件
- DSH skill catalog 注入；外部模型通过 DSH `skill` / `dsh_skill` 加载技能
- CCGUI 旧会话恢复：接管 7 个 `cli-*` 会话并从 replayState 恢复后端会话（别名与设计标识归一化对齐）

暂未实现：

- 外部工具调用镜像成 DSH 原生工具卡
- DSH tools 的全量透传（当前默认只开放 skill/read/grep/glob）
- 跨后端切换、handoff、旧会话转 subagent
- 配置页开关的热更新（当前修改后需重启插件）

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

> 自举注意：DSH 桌面版的本地插件 HMR 会把 `lib/` 下的产物变化热重载成新插件实例。
> 如果正在用本插件托管的会话（`tianque-opencode` / `tianque-omp`）跑 `npm run build`，
> 重载会关闭该会话的后端连接，当前这一轮会以 `BRIDGE_CLOSED`（插件已重载或卸载，本轮已中断）结束。
> 构建/测试请换用其它 provider 的会话，或接受这一轮被中断后重发。

## 命名

- npm 包名：`dsh-tianque-backend-bridge`
- 插件 id：`tianque-backend-bridge`
- 配置命名空间：`tianque-backend-bridge`
