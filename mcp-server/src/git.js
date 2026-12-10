import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Inspect changed files in workdir using `git status --short`.
 * Silently returns [] if workdir is not a git repo or git is unavailable.
 */
export async function getGitChangedFiles(workdir) {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.quotepath=false", "status", "--short"], {
      cwd: workdir,
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 2 * 1024 * 1024,
    });

    if (!stdout) {
      return [];
    }

    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
