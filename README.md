# dsh-tianque-backend-bridge

[中文](#中文) | [English](#english)

---

## 中文

为 DSH 会话接入外部 agent 后端（Oh My Pi、OpenCode/ACP、Codex/ACP）：新建会话时选定固定后端——`DSH Native`、`OMP`（`omp --mode rpc-ui`）、`OpenCode`（`opencode acp`）或 `Codex`（`codex-acp`），界面仍是 DSH 原生会话、模型选择器、权限入口与底部统计；模型、思考档位、Plan 模式与权限请求在两侧互通，并支持后端会话导入、后端版本与更新检查、连接自检及独立配置控制台。

![插件设置 · OMP 后端：可执行文件、工作目录、版本与更新、后端会话导入](dsh-market/screenshots/settings-omp.jpg)

![插件设置 · 模型：模型列表、上下文与启用状态；版本与更新](dsh-market/screenshots/settings-models.png)

![插件设置 · 角色：默认与推理角色的模型和思考档位；后端会话列表](dsh-market/screenshots/settings-roles.png)

![会话输入框：后端徽标、模型选择与底部统计（轮次/步数、token、缓存命中、上下文占用）](dsh-market/screenshots/composer-stats.png)

- 每个会话绑定一个后端，首次回复后固定，避免中途串台。
- 配置页可查看后端版本、检查更新、测试连接，并管理 OMP / OpenCode / Codex 的会话。
- 打开既有后端会话时导入尾部历史，DSH 侧不再是空白会话。

当前版本 `0.2.0`，验证环境为 DSH `0.2.3-alpha.4`、OMP `19.8.6`、OpenCode `2.4.1`；Codex 走 `@agentclientprotocol/codex-acp@2.16.1`（默认关闭，需在配置页启用并重载插件）。

### 安装

```bash
# npm（发布后）
dsh plugin --profile <name> add dsh-tianque-backend-bridge

# 本地 tgz
dsh plugin --profile <name> add ./dsh-tianque-backend-bridge-0.0.10.tgz
```

要求 DSH `>= 0.2.2-rc.1`、Node `>= 22`。插件目录需位于 `~/.dsh/profiles/` 之下，才能解析宿主提供的 `@deepseek-ai/*` 包。

### 约束

- 首次产生 assistant 回复后，会话后端固定，切换请求只返回一次性提示。
- 模型、思考强度和 Plan 只能在当前后端内切换。
- 外部后端拥有自己的 system prompt、tools、MCP、skills 和 compaction，其进程不受 DSH sandbox 限制。

更完整的中文安装、开发与排错说明见 [README.zh.md](README.zh.md)，设计细节见 [docs/DESIGN.md](docs/DESIGN.md)。

---

## English

Bind DSH sessions to external agent backends (Oh My Pi, OpenCode/ACP, Codex/ACP): pick a fixed backend per session — `DSH Native`, `OMP` (`omp --mode rpc-ui`), `OpenCode` (`opencode acp`) or `Codex` (`codex-acp`) — while keeping the native DSH conversation UI, model picker, permission prompts and status bar; models, thinking effort, plan mode and permission requests stay in sync on both sides, with backend session import, version and update checks, a connection self-test, and a dedicated settings console.

![Plugin settings · OMP backend: executable, working directory, version and updates, backend session import](dsh-market/screenshots/settings-omp.jpg)

![Plugin settings · Models: model list, context and enabled status; version and updates](dsh-market/screenshots/settings-models.png)

![Plugin settings · Roles: default and reasoning role models with thinking tiers; backend session list](dsh-market/screenshots/settings-roles.png)

![Session composer: backend badge, model picker and bottom stats (rounds/steps, tokens, cache hit, context)](dsh-market/screenshots/composer-stats.png)

- Each session is bound to one backend and stays there after its first assistant reply.
- The settings page shows backend versions, checks for updates, tests connectivity and manages OMP / OpenCode / Codex sessions.
- Opening an existing backend session imports its recent history, so the DSH side is no longer blank.

Version `0.2.0`. Verified with DSH `0.2.3-alpha.4`, OMP `19.8.6` and OpenCode `2.4.1`; Codex runs through `@agentclientprotocol/codex-acp@2.16.1` (opt-in, enable it in settings and reload the plugin).

### Install

```bash
# npm (after publish)
dsh plugin --profile <name> add dsh-tianque-backend-bridge

# local tarball
dsh plugin --profile <name> add ./dsh-tianque-backend-bridge-0.0.10.tgz
```

Requires DSH `>= 0.2.2-rc.1` and Node `>= 22`. The plugin must live under `~/.dsh/profiles/` so it can resolve the host-provided `@deepseek-ai/*` packages.

### Constraints

- Once a session produces its first assistant reply, its backend is fixed; switch requests only return a one-time notice.
- Model, thinking effort and Plan mode can only change within the current backend.
- External backends keep their own system prompt, tools, MCP servers, skills and compaction. Their processes are not confined by the DSH sandbox.

See [README.zh.md](README.zh.md) for detailed Chinese install and troubleshooting notes, and [docs/DESIGN.md](docs/DESIGN.md) for the design.

## 致谢 / Acknowledgements

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：宿主与插件 API。
- [Oh My Pi (OMP)](https://omp.sh)、[OpenCode](https://opencode.ai)：外部后端。
- [dsh-ccgui](https://github.com/zhukunpenglinyutong/dsh-ccgui)：旧会话模型与迁移兼容性参考。
- [dsh-acp-adapter](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter)、[dsh-pi-agent](https://github.com/Micheleww/dsh-pi-agent)：ACP 接入设计参考。

第三方组件与许可证见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## License

MIT
