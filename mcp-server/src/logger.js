import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./config.js";

export const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Format Date as YYYY-MM-DD HH:mm:ss in local time.
 */
export function formatTimestamp(date = new Date()) {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  const seconds = pad2(date.getSeconds());
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

/**
 * Create a per-workspace UTF-8 logger writing to <workdir>/.agents/agy-live.log with rotation.
 */
export function createTaskLogger({ workdir, maxBytes = DEFAULT_MAX_LOG_BYTES, secrets = [] }) {
  const logDir = path.join(workdir, ".agents");
  const logFile = path.join(logDir, "agy-live.log");
  const backupFile = `${logFile}.1`;

  fs.mkdirSync(logDir, { recursive: true });

  function rotateIfNeeded() {
    let stats;
    try {
      stats = fs.statSync(logFile);
    } catch {
      return;
    }

    if (stats.size < maxBytes) {
      return;
    }

    try {
      fs.rmSync(backupFile, { force: true });
      fs.renameSync(logFile, backupFile);
    } catch (err) {
      if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
        fs.copyFileSync(logFile, backupFile);
        fs.truncateSync(logFile, 0);
      } else {
        throw err;
      }
    }
  }

  function appendRawLine(line) {
    rotateIfNeeded();
    const safeLine = redactSecrets(line, secrets);
    fs.appendFileSync(logFile, `${safeLine}\n`, "utf8");
  }

  return {
    logFile,
    writeStart({ taskId, modelUsed, effortUsed, resumeSessionId }) {
      const ts = formatTimestamp();
      const resumeLabel = resumeSessionId || "none";
      const effortPart = effortUsed ? `, effort: ${effortUsed}` : "";
      appendRawLine(
        `================ [${ts}] START ${taskId} (model: ${modelUsed}${effortPart}, resume: ${resumeLabel}) ================`
      );
    },
    writeLine(message) {
      const ts = formatTimestamp();
      appendRawLine(`[${ts}] ${message}`);
    },
    writeEnd({ taskId, status, durationMs, sessionId }) {
      const ts = formatTimestamp();
      const sessionLabel = sessionId || "none";
      appendRawLine(
        `================ [${ts}] END ${taskId} (status: ${status}, duration: ${durationMs}ms, session: ${sessionLabel}) ================`
      );
    },
  };
}
