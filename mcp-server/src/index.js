import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { VALID_EFFORTS, loadWorkerConfig, redactSecrets } from "./config.js";
import { abortAllCliTasks, abortCliTask, runCliTask } from "./runner.js";

const PROGRESS_THROTTLE_MS = 1500;

function toTextResult(payload) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function buildErrorResult({ model = "", effort = "", error }) {
  return {
    status: "error",
    task_id: null,
    session_id: null,
    model_used: model.trim() || "cli-default",
    effort_used: effort.trim().toLowerCase() || "cli-default",
    duration_ms: 0,
    summary: "",
    changed_files: [],
    log_file: null,
    error,
  };
}

export function createWorkerServer() {
  const server = new McpServer(
    {
      name: "agy-cli-worker",
      version: "0.1.0",
    },
    {
      capabilities: {
        logging: {},
      },
    }
  );

  server.registerTool(
    "delegate_to_cli",
    {
      description: "将具体编码、重构或单测任务委派给本地 agy CLI（BYOK 模式）执行，并返回精简结果与变更文件列表。",
      inputSchema: {
        task: z.string().min(1).describe("清晰、完整的子任务指令，包含目标文件路径、修改要求与验收标准。"),
        workdir: z.string().min(1).describe("目标工作区的绝对路径。CLI 将在该目录下执行。"),
        model: z.string().optional().describe("可选。指定本次执行使用的模型名称；不传则默认使用插件配置或 CLI 配置的模型。"),
        effort: z
          .enum([...VALID_EFFORTS])
          .optional()
          .describe("可选。指定本次执行的推理等级（low/medium/high/xhigh/max）；不传则继承插件默认推理等级或 CLI 默认配置。"),
        resume_session_id: z
          .string()
          .optional()
          .describe("可选。用于返工续传：传入上次 delegate_to_cli 返回的 session_id，在原上下文中继续修改。"),
        timeout_ms: z
          .number()
          .positive()
          .optional()
          .describe("可选。超时时间（毫秒），默认读取 worker-env.json 中的 defaultTimeoutMs（通常 300000）。"),
      },
    },
    async ({ task, workdir, model, effort, resume_session_id, timeout_ms }, extra) => {
      if (!path.isAbsolute(workdir)) {
        return toTextResult(
          buildErrorResult({
            model,
            effort,
            error: `workdir 必须是绝对路径，当前收到: ${workdir}`,
          })
        );
      }

      let workdirStat;
      try {
        workdirStat = fs.statSync(workdir);
      } catch {
        return toTextResult(
          buildErrorResult({
            model,
            effort,
            error: `workdir 目录不存在或无法访问: ${workdir}`,
          })
        );
      }

      if (!workdirStat.isDirectory()) {
        return toTextResult(
          buildErrorResult({
            model,
            effort,
            error: `workdir 不是目录: ${workdir}`,
          })
        );
      }

      let config;
      try {
        config = loadWorkerConfig();
      } catch (err) {
        return toTextResult(
          buildErrorResult({
            model,
            effort,
            error: redactSecrets(err.message, []),
          })
        );
      }

      const progressToken = extra?._meta?.progressToken;
      let lastProgressAt = 0;
      let progressStep = 0;

      const onEvent = (formattedLine) => {
        try {
          Promise.resolve(
            server.sendLoggingMessage({
              level: "info",
              logger: "agy-worker",
              data: formattedLine,
            })
          ).catch(() => {});
        } catch {
          // Ignore when client does not support logging notifications.
        }

        if (progressToken !== undefined && typeof extra?.sendNotification === "function") {
          const now = Date.now();
          if (now - lastProgressAt >= PROGRESS_THROTTLE_MS) {
            lastProgressAt = now;
            progressStep += 1;
            try {
              Promise.resolve(
                extra.sendNotification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: progressStep,
                    message: formattedLine,
                  },
                })
              ).catch(() => {});
            } catch {
              // Ignore progress notification failures.
            }
          }
        }
      };

      const result = await runCliTask({
        task,
        workdir,
        model,
        effort,
        resumeSessionId: resume_session_id,
        timeoutMs: timeout_ms,
        config,
        onEvent,
      });

      return toTextResult(result);
    }
  );

  server.registerTool(
    "abort_cli_task",
    {
      description: "强行终止正在运行的 agy CLI 子任务（按 task_id 终止或终止所有运行中任务）。",
      inputSchema: {
        task_id: z
          .string()
          .optional()
          .describe("可选。要终止的 task_id；若不传，则终止当前所有运行中的 CLI 任务。"),
      },
    },
    async ({ task_id }) => {
      const result = await abortCliTask(task_id);
      return toTextResult(result);
    }
  );

  return server;
}

async function main() {
  const server = createWorkerServer();
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  async function shutdown(exitCode = 0) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await abortAllCliTasks();
    } catch (err) {
      console.error(`[agy-cli-worker] shutdown cleanup error: ${err?.message || err}`);
    }
    try {
      await server.close();
    } catch {
      // Ignore close errors on exit.
    }
    process.exit(exitCode);
  }

  process.on("SIGINT", () => {
    void shutdown(0);
  });
  process.on("SIGTERM", () => {
    void shutdown(0);
  });
  process.stdin.on("close", () => {
    void shutdown(0);
  });

  await server.connect(transport);
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[agy-cli-worker] fatal error: ${err?.stack || err}`);
    process.exit(1);
  });
}
