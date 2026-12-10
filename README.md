# AGY CLI Worker (Antigravity 插件)

适用于 Windows 环境的原生 Antigravity 插件：Antigravity 桌面端保留官方订阅账号负责需求分析、规划与验收，具体的编码、重构与单测落地通过内置 MCP Server 委派给本地 `agy` CLI（隔离的第三方 Gemini 兼容 BYOK 模式）执行。

## 快速开始（2 步即用）

无需手动 `npm install`，无需手动复制配置文件，也无需修改全局 `mcp_config.json` 或系统环境变量。

### 1. 安装插件

在终端运行以下命令安装本插件（或安装到 `~/.gemini/config/plugins/`）：

```powershell
agy plugin install D:\WorkSpaceLocal\AgyCliWorker
```

*(提示：如果后续拉取了本插件的新代码，重新执行一次 `agy plugin install D:\WorkSpaceLocal\AgyCliWorker` 更新即可。)*

### 2. 在插件中配置并启用

1. 打开 Antigravity 左侧边栏的 **Customizations > Installed**（或在 CLI 中运行 `/plugin` 进入 **Installed** 页签）。
2. 找到 **AGY CLI Worker** 并点击启用（Toggle On）。
3. 在弹出的配置窗口中填写配置即可生效：
   - **API Key**（`AGY_WORKER_API_KEY`）：第三方 Gemini 兼容 API 的密钥（若使用 `magpie` 等自定义 Settings 文件托管认证，可填 `default` 跳过环境变量注入）
   - **Base URL**（`AGY_WORKER_BASE_URL`）：第三方 Gemini 兼容 API 端点地址（若已由自定义 Settings 文件托管，可填 `default` 跳过）
   - **Settings 文件路径**（`AGY_WORKER_SETTINGS_PATH`）：传递给 `agy --settings` 的配置文件路径（支持 `~` 与 `%USERPROFILE%`）：
     - 填 **`magpie`**（或 **`~/.gemini/antigravity-cli/magpie-settings.json`**）：直接使用 Magpie 接管生成的配置文件
     - 填 **`default`**（或留空）：自动使用并初始化 `${PLUGIN_DATA}\byok-settings.json`
     - 填 **`none`**：不传递 `--settings` 参数
   - **默认模型**（`AGY_WORKER_DEFAULT_MODEL`）：默认使用的模型名称（如 `magpie/api-xulm/gemini-4-neon` 或 `gemini-3.1-pro`）；填 `default`（或留空）则沿用 `agy` CLI 或 settings 文件中的默认模型
   - **默认推理等级**（`AGY_WORKER_DEFAULT_EFFORT`）：可选 `low` / `medium` / `high` / `xhigh` / `max`；填 `default`（或留空）则使用 `agy` CLI 默认推理等级

> **自动初始化说明**：首次执行任务时，插件会自动在 `${PLUGIN_DATA}\byok-settings.json` 生成默认 `{ "modelProvider": "gemini" }` 配置；`API Key` 仅在拉起 `agy` 子进程时注入，不污染 Windows 全局环境变量，也不会出现在日志或 MCP 返回值中。

---

## PowerShell 实时监看执行日志

每次调用 `delegate_to_cli` 时，日志会实时追加写入目标工作区下的 `.agents\agy-live.log`（超过 5MB 自动轮转为 `.agents\agy-live.log.1`）。

在目标工作区根目录打开 PowerShell 终端运行：

```powershell
Get-Content .agents\agy-live.log -Wait -Tail 30
```

---

## 进阶配置（可选）

插件内置单文件打包产物 `mcp-server/dist/index.mjs`，开箱即用。如需额外覆盖 `defaultTimeoutMs`、`agyBin`、`extraArgs` 等高阶参数，或在文件里统一管理 `defaultModel` / `defaultEffort`，可在以下任一位置放置 `worker-env.json`（模板见 [config/worker-env.example.json](config/worker-env.example.json)）：

1. 插件持久化数据目录：`${PLUGIN_DATA}\worker-env.json`
2. 全局 CLI 目录：`%USERPROFILE%\.gemini\antigravity-cli\worker-env.json`
3. 通过环境变量 `AGY_WORKER_CONFIG` 指定自定义路径

若只设置高阶参数，插件配置弹窗中填入的 `API Key` 和 `Base URL` 会自动覆盖合并，无需重复填写。

### 长任务防断连机制

为避免 `agy` CLI 耗时超过 100 秒导致客户端断连或超时：

- **分段等待与断点续查**：`delegate_to_cli` 默认单次最多等待 `60000ms`（60 秒）；若任务仍在执行，会安全返回 `status: "running"` 与 `task_id`（后台子进程继续运行不中断），主 Agent 自动调用 `get_cli_task_status` 续等直至完成。
- **10 秒保活心跳**：等待期间若连续 10 秒没有 CLI 输出，MCP Server 会主动发送 `[HEARTBEAT]` 日志与 `notifications/progress` 进度通知保活。
- **不限工具调用上限**：`mcp_config.json` 已配置 `"timeoutSeconds": -1` 并启用三工具 `eager` 预加载，总耗时仅由 `timeout_ms`（默认 300000ms）控制。

### 默认开启的 Subagent 拦截 Hook

插件根目录内置 [hooks.json](hooks.json)，**启用插件后默认拦截主 Agent 调用内置 `invoke_subagent`**，并引导其改用 `delegate_to_cli` 委派给本地 `agy` CLI。如需临时关闭，可将插件目录 `hooks.json` 中的 `"enabled": true` 改为 `false`。

---

## 目录结构

```text
AgyCliWorker/
├── plugin.json                         # Antigravity 原生插件清单
├── mcp_config.json                     # 插件内置 MCP Server 与变量声明（自动注册）
├── hooks.json                          # 默认开启：拦截内置 invoke_subagent 的 PreToolUse Hook
├── assets/logo.svg                     # 插件图标
├── README.md                           # 本说明文档
├── config/
│   ├── byok-settings.example.json      # 高阶手动配置参考
│   └── worker-env.example.json         # 高阶参数覆盖参考
├── mcp-server/
│   ├── dist/index.mjs                  # 零依赖单文件打包产物（插件直接运行）
│   ├── build.mjs                       # esbuild 打包脚本
│   ├── package.json
│   ├── src/                            # Node.js ESM 源码
│   └── test/runner.test.js             # 单元测试与 MCP stdio 集成测试
├── skills/agy-cli-worker/SKILL.md      # 主 Agent 派活、选模、长任务等待与返工续传规范
└── hooks/block-subagent.example.json   # Hook 配置备份参考
```

## 常见报错排查

1. **`配置校验失败 ... 请在 Antigravity 插件配置中填写 API Key 和 Base URL`**
   - 打开 **Customizations > Installed > AGY CLI Worker**，确认 `API Key` 和 `Base URL`（需以 `http://` 或 `https://` 开头）已正确填写并保存；修改后可在 **MCP Servers** 中重启或刷新 `agy-cli-worker_worker`。
2. **第三方接口返回 `401` / `403` / `404`**
   - 检查 `API Key` 和 `Base URL` 是否正确且对应端点兼容 Gemini 协议；本插件不做 OpenAI-to-Gemini 协议转换。
3. **`resume_session_id` 恢复会话报错**
   - `delegate_to_cli` 会在检测到恢复失败时给出提示；若当前 `agy` 版本在无头模式下不支持 `--resume` 或原会话已失效，请去掉 `resume_session_id` 后作为新任务重试。
4. **任务超时或残留进程**
   - 超时（默认 300000ms）或调用 `abort_cli_task` 时，服务端会自动执行 `taskkill /PID <pid> /T /F` 清理整个子进程树。若单次任务耗时较长，可在调用 `delegate_to_cli` 时增大 `timeout_ms`。

## 开发者构建与测试

```powershell
cd D:\WorkSpaceLocal\AgyCliWorker\mcp-server
npm install
npm run build
npm test
```
