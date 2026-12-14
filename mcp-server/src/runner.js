import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { expandPath, redactSecrets } from "./config.js";
import { getGitChangedFiles } from "./git.js";
import { createTaskLogger } from "./logger.js";

const execFileAsync = promisify(execFile);

/**
 * Centralized agy CLI flag mapping verified against `agy --help` (v1.5.25).
 */
export const CLI_FLAGS = Object.freeze({
  print: "-p",
  settings: "--settings",
  outputFormat: "--output-format",
  outputFormatValue: "stream-json",
  model: "--model",
  effort: "--effort",
  resume: "--resume",
  autoApprove: "--dangerously-skip-permissions",
});

export const SUMMARY_MAX_CHARS = 4000;
export const STDERR_TAIL_MAX_CHARS = 1500;
export const DEFAULT_WAIT_MS = 60000;
export const RECENT_EVENTS_LIMIT = 20;
export const MAX_COMPLETED_TASKS = 20;
const STDIN_PROMPT_THRESHOLD = 24000;
const WAIT_TIMEOUT_SENTINEL = Symbol("wait_timeout");

const activeTasks = new Map();
const completedTasks = new Map();

export function getActiveTaskIds() {
  return [...activeTasks.keys()];
}

function recordCompletedTask(result) {
  if (!result || !result.task_id) {
    return;
  }
  completedTasks.set(result.task_id, result);
  while (completedTasks.size > MAX_COMPLETED_TASKS) {
    const oldestKey = completedTasks.keys().next().value;
    completedTasks.delete(oldestKey);
  }
}

function buildRunningSnapshot(entry) {
  return {
    status: "running",
    task_id: entry.taskId,
    session_id: entry.getSessionId(),
    model_used: entry.modelUsed,
    effort_used: entry.effortUsed,
    duration_ms: Date.now() - entry.startedAt,
    recent_events: [...entry.recentEvents],
    summary: "",
    changed_files: [],
    log_file: entry.logFile,
    error: null,
    hint: "任务仍在后台运行中。请调用 get_cli_task_status 传入 task_id 继续等待结果，或调用 abort_cli_task 中止任务。",
  };
}

async function waitForTaskEntry(entry, waitMs, onEvent) {
  if (entry.finished && entry.finalResult) {
    return entry.finalResult;
  }

  if (typeof onEvent === "function") {
    entry.listeners.add(onEvent);
  }

  let timer = null;
  try {
    if (waitMs === 0) {
      return entry.finished && entry.finalResult ? entry.finalResult : buildRunningSnapshot(entry);
    }

    if (typeof waitMs !== "number" || !Number.isFinite(waitMs) || waitMs < 0) {
      return await entry.donePromise;
    }

    const winner = await Promise.race([
      entry.donePromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(WAIT_TIMEOUT_SENTINEL), waitMs);
      }),
    ]);

    if (winner === WAIT_TIMEOUT_SENTINEL) {
      return entry.finished && entry.finalResult ? entry.finalResult : buildRunningSnapshot(entry);
    }
    return winner;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (typeof onEvent === "function") {
      entry.listeners.delete(onEvent);
    }
  }
}

function previewText(text, maxLen = 160) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, maxLen)}...`;
}

function extractTextContent(value) {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => extractTextContent(item))
      .filter(Boolean)
      .join("");
  }
  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return value.text;
    }
    if (typeof value.content === "string" || Array.isArray(value.content)) {
      return extractTextContent(value.content);
    }
    if (typeof value.message === "string") {
      return value.message;
    }
  }
  return "";
}

function extractSessionId(obj) {
  if (!obj || typeof obj !== "object") {
    return null;
  }
  const containers = [obj, obj.init, obj.step_update, obj.result, obj.data, obj.session];
  const keys = ["session_id", "sessionId", "conversation_id", "conversationId"];
  for (const container of containers) {
    if (!container || typeof container !== "object") {
      continue;
    }
    for (const key of keys) {
      const val = container[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return null;
}

/**
 * Parse a single stdout line from agy CLI (supports agy stream-json, generic stream-json, and plain text fallback).
 */
export function parseStreamLine(rawLine) {
  const trimmed = String(rawLine ?? "").trim();
  if (!trimmed) {
    return null;
  }

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return {
      isJson: false,
      sessionId: null,
      formattedLine: `[OUT] ${trimmed}`,
      plainText: trimmed,
      finalResponse: null,
      assistantDelta: null,
      errorText: null,
    };
  }

  if (!obj || typeof obj !== "object") {
    return {
      isJson: true,
      sessionId: null,
      formattedLine: `[OUT] ${trimmed}`,
      plainText: trimmed,
      finalResponse: null,
      assistantDelta: null,
      errorText: null,
    };
  }

  const sessionId = extractSessionId(obj);

  // Format 1: agy native stream-json (`{ event: "init" | "step_update" | "result", ... }`)
  if (typeof obj.event === "string") {
    const evt = obj.event;
    if (evt === "init") {
      const model = obj.init?.model || obj.model || "default";
      return {
        isJson: true,
        sessionId,
        formattedLine: `[INIT] model=${model}${sessionId ? ` session=${sessionId}` : ""}`,
        plainText: null,
        finalResponse: null,
        assistantDelta: null,
        errorText: null,
      };
    }

    if (evt === "step_update") {
      const step = obj.step_update || {};
      const stepType = String(step.step_type || step.type || "step");
      const toolName = step.tool_name || step.toolName || step.tool?.name;
      if (toolName) {
        const stateLabel = step.state ? ` (${step.state})` : "";
        return {
          isJson: true,
          sessionId,
          formattedLine: `[TOOL: ${toolName}]${stateLabel}`,
          plainText: null,
          finalResponse: null,
          assistantDelta: null,
          errorText: null,
        };
      }

      if (typeof step.thinking === "string" && step.thinking.trim()) {
        return {
          isJson: true,
          sessionId,
          formattedLine: `[THINK] ${previewText(step.thinking)}`,
          plainText: null,
          finalResponse: null,
          assistantDelta: null,
          errorText: null,
        };
      }

      if (stepType.toLowerCase().includes("think")) {
        const snippet = step.text_delta || step.text || "";
        return {
          isJson: true,
          sessionId,
          formattedLine: `[THINK] ${previewText(snippet)}`.trim(),
          plainText: null,
          finalResponse: null,
          assistantDelta: null,
          errorText: null,
        };
      }

      const delta = typeof step.text_delta === "string" ? step.text_delta : typeof step.text === "string" ? step.text : "";
      if (delta) {
        return {
          isJson: true,
          sessionId,
          formattedLine: `[TEXT] ${previewText(delta)}`,
          plainText: null,
          finalResponse: null,
          assistantDelta: delta,
          errorText: null,
        };
      }

      return {
        isJson: true,
        sessionId,
        formattedLine: `[STEP: ${stepType}]${step.state ? ` ${step.state}` : ""}`,
        plainText: null,
        finalResponse: null,
        assistantDelta: null,
        errorText: null,
      };
    }

    if (evt === "result") {
      const res = obj.result || {};
      const status = res.status || obj.status || "done";
      const responseText =
        typeof res.response === "string"
          ? res.response
          : typeof res.result === "string"
            ? res.result
            : typeof res.text === "string"
              ? res.text
              : null;
      const errText = res.error ? String(res.error) : null;
      return {
        isJson: true,
        sessionId,
        formattedLine: `[RESULT] status=${status}`,
        plainText: null,
        finalResponse: responseText,
        assistantDelta: null,
        errorText: errText,
      };
    }

    if (evt === "error") {
      const errText = extractTextContent(obj.error?.message ?? obj.error ?? obj.message) || trimmed;
      return {
        isJson: true,
        sessionId,
        formattedLine: `[ERROR] ${previewText(errText)}`,
        plainText: null,
        finalResponse: null,
        assistantDelta: null,
        errorText: errText,
      };
    }
  }

  // Format 2: generic stream-json (`{ type: "init" | "system" | "thinking" | "tool_use" | "tool_result" | "assistant" | "result" | "error", ... }`)
  const type = typeof obj.type === "string" ? obj.type : "";
  if (type === "system" || type === "init") {
    const model = obj.model || "default";
    return {
      isJson: true,
      sessionId,
      formattedLine: `[INIT] model=${model}${sessionId ? ` session=${sessionId}` : ""}`,
      plainText: null,
      finalResponse: null,
      assistantDelta: null,
      errorText: null,
    };
  }

  if (type === "thinking") {
    const thought = extractTextContent(obj.thinking ?? obj.text ?? obj.delta);
    return {
      isJson: true,
      sessionId,
      formattedLine: `[THINK] ${previewText(thought)}`.trim(),
      plainText: null,
      finalResponse: null,
      assistantDelta: null,
      errorText: null,
    };
  }

  if (type === "tool_use" || type === "tool_call") {
    const toolName = obj.name || obj.tool_name || obj.tool?.name || "unknown";
    return {
      isJson: true,
      sessionId,
      formattedLine: `[TOOL: ${toolName}]`,
      plainText: null,
      finalResponse: null,
      assistantDelta: null,
      errorText: null,
    };
  }

  if (type === "tool_result") {
    const toolName = obj.name || obj.tool_name || obj.tool_use_id || "done";
    return {
      isJson: true,
      sessionId,
      formattedLine: `[TOOL_RESULT: ${toolName}]`,
      plainText: null,
      finalResponse: null,
      assistantDelta: null,
      errorText: null,
    };
  }

  if (type === "assistant" || type === "message" || type === "text" || type === "content_block_delta") {
    const blocks = Array.isArray(obj.message?.content)
      ? obj.message.content
      : Array.isArray(obj.content)
        ? obj.content
        : null;

    if (blocks) {
      const toolBlock = blocks.find((b) => b && (b.type === "tool_use" || b.type === "tool_call"));
      if (toolBlock) {
        return {
          isJson: true,
          sessionId,
          formattedLine: `[TOOL: ${toolBlock.name || "unknown"}]`,
          plainText: null,
          finalResponse: null,
          assistantDelta: null,
          errorText: null,
        };
      }
      const thinkBlock = blocks.find((b) => b && b.type === "thinking");
      const textParts = blocks
        .filter((b) => b && (b.type === "text" || typeof b.text === "string"))
        .map((b) => b.text)
        .join("");
      if (textParts) {
        return {
          isJson: true,
          sessionId,
          formattedLine: `[TEXT] ${previewText(textParts)}`,
          plainText: null,
          finalResponse: null,
          assistantDelta: textParts,
          errorText: null,
        };
      }
      if (thinkBlock) {
        return {
          isJson: true,
          sessionId,
          formattedLine: `[THINK] ${previewText(thinkBlock.thinking || thinkBlock.text || "")}`,
          plainText: null,
          finalResponse: null,
          assistantDelta: null,
          errorText: null,
        };
      }
    }

    const text = extractTextContent(obj.delta?.text ?? obj.text ?? obj.content ?? obj.message);
    if (text) {
      return {
        isJson: true,
        sessionId,
        formattedLine: `[TEXT] ${previewText(text)}`,
        plainText: null,
        finalResponse: null,
        assistantDelta: text,
        errorText: null,
      };
    }
  }

  if (type === "result") {
    const finalText = extractTextContent(obj.result ?? obj.response ?? obj.text ?? obj.message) || null;
    const isErr = Boolean(obj.is_error || obj.status === "error");
    const errText = isErr ? extractTextContent(obj.error ?? obj.result ?? obj.message) || "CLI returned error result" : null;
    return {
      isJson: true,
      sessionId,
      formattedLine: `[RESULT] status=${isErr ? "error" : obj.subtype || obj.status || "success"}`,
      plainText: null,
      finalResponse: isErr ? null : finalText,
      assistantDelta: null,
      errorText: errText,
    };
  }

  if (type === "error") {
    const errText = extractTextContent(obj.error?.message ?? obj.error ?? obj.message) || trimmed;
    return {
      isJson: true,
      sessionId,
      formattedLine: `[ERROR] ${previewText(errText)}`,
      plainText: null,
      finalResponse: null,
      assistantDelta: null,
      errorText: errText,
    };
  }

  return {
    isJson: true,
    sessionId,
    formattedLine: `[EVENT] ${previewText(trimmed)}`,
    plainText: null,
    finalResponse: null,
    assistantDelta: null,
    errorText: null,
  };
}

/**
 * Inspect an npm-generated .cmd/.bat wrapper to resolve the underlying Node.js entrypoint script.
 */
function resolveNodeEntryFromCmd(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8");
    const match = content.match(/["']?(?:%~?dp0)[\\/]+([^"'\r\n]+?\.(?:mjs|cjs|js))["']?/i);
    if (!match) {
      return null;
    }
    const candidate = path.resolve(path.dirname(cmdPath), match[1].replace(/[\\/]+/g, path.sep));
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Resolve agy executable safely on Windows without invoking shell: true on prompt arguments.
 */
export async function resolveExecutable(agyBin) {
  const raw = String(agyBin || "agy").trim();
  const hasPathHint = raw.includes("/") || raw.includes("\\") || raw.includes("%") || raw.startsWith("~");
  let resolvedPath = hasPathHint ? expandPath(raw) : raw;

  if (!hasPathHint && process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync("where.exe", [raw], {
        windowsHide: true,
        timeout: 5000,
      });
      const matches = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && fs.existsSync(line));

      const exeMatch = matches.find((m) => m.toLowerCase().endsWith(".exe"));
      if (exeMatch) {
        resolvedPath = exeMatch;
      } else if (matches.length > 0) {
        resolvedPath = matches[0];
      }
    } catch {
      // Keep raw binary name and let spawn report ENOENT if absent.
    }
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return {
      command: process.execPath,
      prefixArgs: [resolvedPath],
      viaCmdFallback: false,
      resolvedPath,
    };
  }

  if (ext === ".cmd" || ext === ".bat") {
    const nodeScript = resolveNodeEntryFromCmd(resolvedPath);
    if (nodeScript) {
      return {
        command: process.execPath,
        prefixArgs: [nodeScript],
        viaCmdFallback: false,
        resolvedPath: nodeScript,
      };
    }
    return {
      command: process.env.ComSpec || "cmd.exe",
      prefixArgs: ["/d", "/s", "/c", resolvedPath],
      viaCmdFallback: true,
      resolvedPath,
    };
  }

  return {
    command: resolvedPath,
    prefixArgs: [],
    viaCmdFallback: false,
    resolvedPath,
  };
}

/**
 * Construct agy CLI argument list using centralized CLI_FLAGS.
 */
export function buildCliArgs({
  task,
  settingsPath = "",
  model = "",
  effort = "",
  resumeSessionId = "",
  autoApprovePermissions = true,
  extraArgs = [],
  promptFilePath = "",
}) {
  const promptArg = promptFilePath
    ? `请完整读取并严格执行文件 ${promptFilePath} 中的全部任务指令（该文件为临时任务说明，执行完毕即可，无需修改它）。`
    : task;
  const args = [
    CLI_FLAGS.print,
    promptArg,
    CLI_FLAGS.outputFormat,
    CLI_FLAGS.outputFormatValue,
  ];

  if (settingsPath) {
    args.push(CLI_FLAGS.settings, settingsPath);
  }
  if (autoApprovePermissions) {
    args.push(CLI_FLAGS.autoApprove);
  }
  if (model) {
    args.push(CLI_FLAGS.model, model);
  }
  if (effort) {
    args.push(CLI_FLAGS.effort, effort);
  }
  if (resumeSessionId) {
    args.push(CLI_FLAGS.resume, resumeSessionId);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs);
  }

  return args;
}

/**
 * Force-kill a child process and all of its descendants (`taskkill /T /F` on Windows).
 */
export function killProcessTree(child) {
  if (!child || !child.pid) {
    return Promise.resolve();
  }

  if (process.platform === "win32") {
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
      killer.on("close", () => resolve());
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already exited processes.
        }
        resolve();
      });
    });
  }

  return new Promise((resolve) => {
    try {
      child.kill("SIGTERM");
    } catch {
      resolve();
      return;
    }
    const forceTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited processes.
      }
      resolve();
    }, 1000);
    forceTimer.unref();
    child.once("close", () => {
      clearTimeout(forceTimer);
      resolve();
    });
  });
}

function generateTaskId() {
  return `task_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;
}

function appendTail(current, addition, maxChars) {
  const combined = current ? `${current}\n${addition}` : addition;
  if (combined.length <= maxChars) {
    return combined;
  }
  return combined.slice(combined.length - maxChars);
}

/**
 * Execute a delegated task via local agy CLI subprocess with isolated BYOK env and dual-channel logging.
 */
export async function runCliTask({
  task,
  workdir,
  model = "",
  effort = "",
  resumeSessionId = "",
  timeoutMs,
  waitMs,
  config,
  onEvent,
}) {
  const taskId = generateTaskId();
  const startedAt = Date.now();
  const secrets = config.apiKey ? [config.apiKey] : [];

  const explicitModel = typeof model === "string" ? model.trim() : "";
  const effectiveModel = explicitModel || (config.defaultModel || "").trim();
  const modelUsed = effectiveModel || "cli-default";

  const explicitEffort = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  const effectiveEffort = explicitEffort || (config.defaultEffort || "").trim().toLowerCase();
  const effortUsed = effectiveEffort || "cli-default";

  const effectiveResume = typeof resumeSessionId === "string" ? resumeSessionId.trim() : "";
  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : config.defaultTimeoutMs;

  const logger = createTaskLogger({ workdir, secrets });
  logger.writeStart({ taskId, modelUsed, effortUsed, resumeSessionId: effectiveResume });

  let capturedSessionId = null;
  const listeners = new Set();
  if (typeof onEvent === "function") {
    listeners.add(onEvent);
  }
  const recentEvents = [];

  function emitLine(line) {
    const safeLine = redactSecrets(line, secrets);
    logger.writeLine(safeLine);
    recentEvents.push(safeLine);
    if (recentEvents.length > RECENT_EVENTS_LIMIT) {
      recentEvents.shift();
    }
    for (const listener of [...listeners]) {
      try {
        listener(safeLine);
      } catch {
        // Never allow logging/progress listener failures to break CLI execution.
      }
    }
  }

  let resolvedExec;
  try {
    resolvedExec = await resolveExecutable(config.agyBin);
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = redactSecrets(`解析 agy 可执行文件失败: ${err.message}`, secrets);
    emitLine(`[ERROR] ${message}`);
    logger.writeEnd({ taskId, status: "error", durationMs, sessionId: null });
    const errResult = {
      status: "error",
      task_id: taskId,
      session_id: null,
      model_used: modelUsed,
      effort_used: effortUsed,
      duration_ms: durationMs,
      summary: "",
      changed_files: await getGitChangedFiles(workdir),
      log_file: logger.logFile,
      error: message,
    };
    recordCompletedTask(errResult);
    return errResult;
  }

  const usePromptFile = resolvedExec.viaCmdFallback || task.length > STDIN_PROMPT_THRESHOLD;
  let promptFilePath = "";
  if (usePromptFile) {
    const promptDir = path.join(workdir, ".agents");
    fs.mkdirSync(promptDir, { recursive: true });
    promptFilePath = path.join(promptDir, `.prompt-${taskId}.md`);
    fs.writeFileSync(promptFilePath, task, "utf8");
  }

  const cliArgs = buildCliArgs({
    task,
    settingsPath: config.settingsPath,
    model: effectiveModel,
    effort: effectiveEffort,
    resumeSessionId: effectiveResume,
    autoApprovePermissions: config.autoApprovePermissions,
    extraArgs: config.extraArgs,
    promptFilePath,
  });

  // Strict auth isolation: inject BYOK credentials only in childEnv when configured and strip conflicting GOOGLE_API_KEY.
  const childEnv = { ...process.env };
  if (config.apiKey) {
    childEnv.GEMINI_API_KEY = config.apiKey;
  }
  if (config.baseUrl) {
    childEnv.GOOGLE_GEMINI_BASE_URL = config.baseUrl;
  }
  if (config.apiKey || config.baseUrl) {
    delete childEnv.GOOGLE_API_KEY;
  }

  const child = spawn(resolvedExec.command, [...resolvedExec.prefixArgs, ...cliArgs], {
    cwd: workdir,
    env: childEnv,
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const taskState = {
    taskId,
    child,
    workdir,
    startedAt,
    modelUsed,
    effortUsed,
    logFile: logger.logFile,
    getSessionId: () => capturedSessionId,
    recentEvents,
    listeners,
    aborted: false,
    timedOut: false,
    killPromise: null,
    finished: false,
    finalResult: null,
    donePromise: null,
  };
  activeTasks.set(taskId, taskState);

  if (child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end();
  }

  let finalResponse = null;
  let streamErrorText = null;
  let stderrTail = "";
  let spawnError = null;
  const assistantDeltas = [];
  const plainTextLines = [];

  const timeoutHandle =
    effectiveTimeoutMs > 0
      ? setTimeout(() => {
          taskState.timedOut = true;
          emitLine(`[TIMEOUT] 任务超过 ${effectiveTimeoutMs}ms，正在强制终止进程树...`);
          taskState.killPromise = killProcessTree(child);
        }, effectiveTimeoutMs)
      : null;

  const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });

  const stdoutDone = new Promise((resolve) => {
    stdoutRl.on("line", (line) => {
      const parsed = parseStreamLine(line);
      if (!parsed) {
        return;
      }
      if (!capturedSessionId && parsed.sessionId) {
        capturedSessionId = parsed.sessionId;
      }
      if (parsed.finalResponse !== null) {
        finalResponse = parsed.finalResponse;
      }
      if (parsed.assistantDelta) {
        assistantDeltas.push(parsed.assistantDelta);
      }
      if (parsed.plainText) {
        plainTextLines.push(parsed.plainText);
      }
      if (parsed.errorText) {
        streamErrorText = parsed.errorText;
      }
      if (parsed.formattedLine) {
        emitLine(parsed.formattedLine);
      }
    });
    stdoutRl.on("close", resolve);
  });

  const stderrDone = new Promise((resolve) => {
    stderrRl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      const safeLine = redactSecrets(trimmed, secrets);
      stderrTail = appendTail(stderrTail, safeLine, STDERR_TAIL_MAX_CHARS);
      emitLine(`[STDERR] ${safeLine}`);
    });
    stderrRl.on("close", resolve);
  });

  const exitPromise = new Promise((resolve) => {
    child.on("error", (err) => {
      spawnError = err;
      resolve({ code: null, signal: null });
    });
    child.on("close", (code, signal) => {
      resolve({ code, signal });
    });
  });

  taskState.donePromise = (async () => {
    try {
      const exitInfo = await exitPromise;
      await Promise.all([stdoutDone, stderrDone]);

      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (taskState.killPromise) {
        await taskState.killPromise;
      }

      const durationMs = Date.now() - startedAt;

      let status = "success";
      if (taskState.aborted) {
        status = "aborted";
      } else if (taskState.timedOut) {
        status = "timeout";
      } else if (spawnError || exitInfo.code !== 0 || streamErrorText) {
        status = "error";
      }

      let rawSummary = "";
      if (typeof finalResponse === "string" && finalResponse.length > 0) {
        rawSummary = finalResponse;
      } else if (assistantDeltas.length > 0) {
        rawSummary = assistantDeltas.join("");
      } else if (plainTextLines.length > 0) {
        rawSummary = plainTextLines.join("\n");
      }

      let summary = redactSecrets(rawSummary.trim(), secrets);
      if (summary.length > SUMMARY_MAX_CHARS) {
        summary = `${summary.slice(0, SUMMARY_MAX_CHARS)}\n\n[输出已截断，超过 ${SUMMARY_MAX_CHARS} 字符，完整日志见: ${logger.logFile}]`;
      }

      let errorMessage = null;
      if (status === "aborted") {
        errorMessage = "任务已被手动中止 (abort_cli_task)。";
      } else if (status === "timeout") {
        errorMessage = `任务执行超时 (${effectiveTimeoutMs}ms)，已强制终止进程树。`;
      } else if (status === "error") {
        const parts = [];
        if (spawnError) {
          parts.push(`启动 agy CLI 失败: ${spawnError.message}`);
        } else if (exitInfo.code !== 0 && exitInfo.code !== null) {
          parts.push(`agy CLI 退出码: ${exitInfo.code}`);
        }
        if (streamErrorText) {
          parts.push(streamErrorText);
        }
        if (stderrTail) {
          parts.push(`STDERR:\n${stderrTail}`);
        }
        let combinedErr = parts.join("\n") || "agy CLI 执行失败。";

        if (
          effectiveResume &&
          /(resume|conversation|session|unknown flag|unrecognized|invalid|not found|unsupported)/i.test(combinedErr)
        ) {
          combinedErr +=
            "\n提示: 当前 agy CLI 可能不支持无头模式下的会话恢复或该 session_id 已失效，请移除 resume_session_id 后作为新任务重试。";
        }

        errorMessage = redactSecrets(combinedErr, secrets);
      }

      logger.writeEnd({ taskId, status, durationMs, sessionId: capturedSessionId });

      const changedFiles = await getGitChangedFiles(workdir);

      const finalResult = {
        status,
        task_id: taskId,
        session_id: capturedSessionId,
        model_used: modelUsed,
        effort_used: effortUsed,
        duration_ms: durationMs,
        summary,
        changed_files: changedFiles,
        log_file: logger.logFile,
        error: errorMessage,
      };

      taskState.finished = true;
      taskState.finalResult = finalResult;
      recordCompletedTask(finalResult);
      activeTasks.delete(taskId);
      return finalResult;
    } finally {
      if (promptFilePath) {
        try {
          fs.rmSync(promptFilePath, { force: true });
        } catch {
          // Ignore temp prompt cleanup failures.
        }
      }
    }
  })();

  return await waitForTaskEntry(taskState, waitMs, onEvent);
}

/**
 * Query or continue waiting for an active or recently completed CLI task.
 */
export async function getCliTaskStatus({ taskId, waitMs = DEFAULT_WAIT_MS, onEvent } = {}) {
  let resolvedId = typeof taskId === "string" ? taskId.trim() : "";

  if (!resolvedId) {
    if (activeTasks.size === 1) {
      resolvedId = activeTasks.keys().next().value;
    } else {
      return {
        status: activeTasks.size > 0 ? "running" : "idle",
        active_task_ids: [...activeTasks.keys()],
        recent_completed_task_ids: [...completedTasks.keys()],
        message:
          activeTasks.size > 0
            ? `当前有 ${activeTasks.size} 个运行中任务，请传入 task_id 查询。`
            : "当前没有运行中的 CLI 任务。",
      };
    }
  }

  if (completedTasks.has(resolvedId)) {
    return completedTasks.get(resolvedId);
  }

  const entry = activeTasks.get(resolvedId);
  if (entry) {
    return await waitForTaskEntry(entry, waitMs, onEvent);
  }

  return {
    status: "not_found",
    task_id: resolvedId,
    error: `未找到任务: ${resolvedId}`,
  };
}

/**
 * Abort a specific running task or all active tasks when taskId is omitted.
 */
export async function abortCliTask(taskId) {
  const targetId = typeof taskId === "string" ? taskId.trim() : "";

  if (targetId) {
    const entry = activeTasks.get(targetId);
    if (!entry) {
      return {
        aborted_task_ids: [],
        message: `未找到运行中的任务: ${targetId}`,
      };
    }
    entry.aborted = true;
    entry.killPromise = killProcessTree(entry.child);
    await entry.killPromise;
    return {
      aborted_task_ids: [targetId],
      message: "已终止 1 个任务",
    };
  }

  const entries = [...activeTasks.values()];
  if (entries.length === 0) {
    return {
      aborted_task_ids: [],
      message: "当前没有运行中的 CLI 任务",
    };
  }

  const abortedIds = entries.map((e) => e.taskId);
  await Promise.all(
    entries.map((entry) => {
      entry.aborted = true;
      entry.killPromise = killProcessTree(entry.child);
      return entry.killPromise;
    })
  );

  return {
    aborted_task_ids: abortedIds,
    message: `已终止 ${abortedIds.length} 个任务`,
  };
}

/**
 * Clean up all active child processes during MCP server shutdown.
 */
export async function abortAllCliTasks() {
  return abortCliTask(undefined);
}
