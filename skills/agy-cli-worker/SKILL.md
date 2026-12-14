---
name: agy-cli-worker
description: >-
  Use when delegating concrete coding, refactoring, or unit-test implementation
  subtasks to the local agy CLI via the delegate_to_cli and abort_cli_task MCP
  tools while keeping the primary Antigravity agent focused on planning,
  decomposition, and final verification.
---

# agy-cli-worker 执行委派规范

## 1. 职责边界

- **主 Agent（当前会话）**：负责需求分析、方案设计、任务拆解、代码审阅、运行测试与最终验收。
- **本地 CLI Worker（`delegate_to_cli`）**：负责具体的代码编写、局部重构、单测补全等落地执行工作。
- **禁止绕过委派使用内置 Subagent**：需要跨文件编码、重构或补测时，必须调用 MCP 工具 `delegate_to_cli`，不要直接调用内置 `invoke_subagent`。

## 2. 派活规范

1. **必填参数清晰完整**：
   - `workdir`：每次调用 `delegate_to_cli` 均**必须传入**目标工作区的绝对路径（例如 `D:\WorkSpaceLocal\MyProject`）。
   - `task`：必须自包含，明确列出目标文件路径、修改要求、约束条件与验收标准；对于大篇幅文稿、长文档评审等场景，请把文件路径写进 `task` 让 `agy` 自行读取，不要把数万字全文直接贴入参数。
2. **严格串行派发与长任务分段等待**：
   - 同一工作区内必须**串行**调用 `delegate_to_cli`——等待上一个任务真正完成后再发起下一个任务，避免并发改写同一份代码造成冲突。
   - 为避免长任务超过 100 秒触发断连，`delegate_to_cli` 默认单次最多等待 `60000ms`（可通过 `wait_ms` 调整）。若返回 `status: "running"`，说明 `agy` CLI 仍在后台正常执行；此时**必须持续调用 `get_cli_task_status`**（传入 `task_id`）分段等待直至返回最终状态（`success` / `error` / `timeout` / `aborted`），不要重复调用 `delegate_to_cli` 重派任务。
3. **超时与失控中断**：
   - 复杂大任务可按需传入 `timeout_ms`（默认读取 `worker-env.json` 中的 `defaultTimeoutMs`）。
   - 若任务长时间卡住或明显偏离方向，立即调用 `abort_cli_task`（传入 `task_id` 或留空终止全部运行中任务）强制清理子进程树。

## 3. 模型与推理等级选择策略

- **常规任务**：不传 `model` 与 `effort` 参数，默认继承插件配置（`AGY_WORKER_DEFAULT_MODEL` / `AGY_WORKER_DEFAULT_EFFORT`）或 `agy` CLI 自身默认配置。使用 Magpie 托管配置时，不要手写无前缀的短模型名（必须使用完整的 `magpie/...` 名称，或直接省略 `model` 继承插件默认值）。
- **按难度动态覆盖**：仅当任务明显偏简单（如格式化、简单单测补全）或明显偏复杂（如跨多文件核心逻辑重构）时，才主动传入 `model` 或 `effort`（可选 `low` / `medium` / `high` / `xhigh` / `max`）参数进行覆盖。

## 4. 验收与返工续传

1. `delegate_to_cli` 返回后，先检查返回值中的 `status`、`summary`、`changed_files` 与 `error`（必要时可查阅 `log_file` 对应的 `.agents/agy-live.log`）。
2. 主 Agent 应通过终端查看 `git diff` 并运行实际测试命令做独立验收，不能仅凭 Worker 口头总结放行。
3. **优先返工续传**：若验收发现小问题需要微调，且上次返回了非空的 `session_id`，**优先将该 `session_id` 填入 `resume_session_id`** 进行返工修改，保留原有上下文；不要一上来重派全量任务。
4. 若 `error` 提示当前 `agy` CLI 版本在无头模式下不支持 `--resume` 或会话恢复失败，则去掉 `resume_session_id`，结合当前已改代码状态重新派发一个自包含的新任务。
