import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { expandPath, getConfigPath, loadWorkerConfig, redactSecrets } from "../src/config.js";
import { getGitChangedFiles } from "../src/git.js";
import { createTaskLogger } from "../src/logger.js";
import {
  CLI_FLAGS,
  SUMMARY_MAX_CHARS,
  abortCliTask,
  buildCliArgs,
  getActiveTaskIds,
  getCliTaskStatus,
  parseStreamLine,
  runCliTask,
} from "../src/runner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "..", "src", "index.js");
const DIST_ENTRY = path.resolve(__dirname, "..", "dist", "index.mjs");

function makeTempDir(prefix = "agy-worker-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMockScript(dir, filename, body) {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, body, "utf8");
  return filePath;
}

function makeBaseConfig(agyBin, overrides = {}) {
  return {
    agyBin,
    settingsPath: "",
    apiKey: "sk-secret-test-key-999",
    baseUrl: "https://example-gemini.local/v1beta",
    defaultModel: "",
    defaultTimeoutMs: 15000,
    autoApprovePermissions: true,
    extraArgs: [],
    ...overrides,
  };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("config.js: expands paths, honors AGY_WORKER_CONFIG, validates required fields, and redacts secrets", () => {
  const tempDir = makeTempDir();
  try {
    const fakeEnv = {
      USERPROFILE: tempDir,
      CUSTOM_DIR: path.join(tempDir, "sub"),
    };
    assert.equal(expandPath("%USERPROFILE%\\.gemini\\x.json", fakeEnv), path.join(tempDir, ".gemini", "x.json"));
    assert.equal(expandPath("~/foo/bar.json", fakeEnv), path.join(os.homedir(), "foo", "bar.json"));

    const configPath = path.join(tempDir, "worker-env.json");
    const settingsPath = path.join(tempDir, "byok-settings.json");
    fs.writeFileSync(settingsPath, JSON.stringify({ modelProvider: "gemini" }), "utf8");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        agyBin: "agy",
        settingsPath: "%USERPROFILE%\\byok-settings.json",
        apiKey: "sk-abc-123",
        baseUrl: "https://api.example.com",
      }),
      "utf8"
    );

    assert.equal(
      getConfigPath({ ...fakeEnv, AGY_WORKER_CONFIG: "%CUSTOM_DIR%\\my.json" }),
      path.join(tempDir, "sub", "my.json")
    );

    const loaded = loadWorkerConfig({ env: { ...fakeEnv, AGY_WORKER_CONFIG: configPath } });
    assert.equal(loaded.settingsPath, settingsPath);
    assert.equal(loaded.defaultTimeoutMs, 300000);
    assert.equal(loaded.autoApprovePermissions, true);

    const badConfigPath = path.join(tempDir, "bad-worker-env.json");
    fs.writeFileSync(badConfigPath, JSON.stringify({ apiKey: "", baseUrl: "ftp://invalid" }), "utf8");
    assert.throws(
      () => loadWorkerConfig({ configPath: badConfigPath, skipSettingsExistCheck: true }),
      /配置校验失败/
    );

    const masked = redactSecrets("token=sk-secret/key+1 encoded=sk-secret%2Fkey%2B1", ["sk-secret/key+1"]);
    assert.equal(masked, "token=[REDACTED] encoded=[REDACTED]");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("logger.js: creates .agents/agy-live.log, redacts secrets, and rotates above maxBytes", () => {
  const tempDir = makeTempDir();
  try {
    const logger = createTaskLogger({
      workdir: tempDir,
      maxBytes: 180,
      secrets: ["sk-very-secret-key"],
    });

    logger.writeStart({ taskId: "task_1", modelUsed: "cli-default", resumeSessionId: "" });
    logger.writeLine("using sk-very-secret-key to authenticate");
    logger.writeLine("second line pushing file over rotation threshold xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
    logger.writeEnd({ taskId: "task_1", status: "success", durationMs: 42, sessionId: "sess_1" });

    assert.equal(fs.existsSync(logger.logFile), true);
    assert.equal(fs.existsSync(`${logger.logFile}.1`), true);

    const combined = `${fs.readFileSync(`${logger.logFile}.1`, "utf8")}\n${fs.readFileSync(logger.logFile, "utf8")}`;
    assert.equal(combined.includes("sk-very-secret-key"), false);
    assert.match(combined, /\[REDACTED\]/);
    assert.match(combined, /START task_1 \(model: cli-default, resume: none\)/);
    assert.match(combined, /END task_1 \(status: success, duration: 42ms, session: sess_1\)/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner.js: parseStreamLine handles agy stream-json, generic stream-json, and invalid JSON fallback", () => {
  const initParsed = parseStreamLine(
    JSON.stringify({
      event: "init",
      conversation_id: "conv_123",
      init: { model: "gemini-2.5-pro" },
    })
  );
  assert.equal(initParsed.sessionId, "conv_123");
  assert.match(initParsed.formattedLine, /^\[INIT\] model=gemini-2\.5-pro/);

  const toolParsed = parseStreamLine(
    JSON.stringify({
      event: "step_update",
      step_update: { conversation_id: "conv_123", tool_name: "edit_file", state: "ACTIVE" },
    })
  );
  assert.equal(toolParsed.formattedLine, "[TOOL: edit_file] (ACTIVE)");

  const genericTool = parseStreamLine(JSON.stringify({ type: "tool_use", name: "read_file", session_id: "sess_9" }));
  assert.equal(genericTool.sessionId, "sess_9");
  assert.equal(genericTool.formattedLine, "[TOOL: read_file]");

  const resultParsed = parseStreamLine(
    JSON.stringify({
      event: "result",
      result: { conversation_id: "conv_123", status: "SUCCESS", response: "Done!" },
    })
  );
  assert.equal(resultParsed.finalResponse, "Done!");
  assert.equal(resultParsed.formattedLine, "[RESULT] status=SUCCESS");

  const plainParsed = parseStreamLine("not valid json {oops");
  assert.equal(plainParsed.isJson, false);
  assert.equal(plainParsed.plainText, "not valid json {oops");
  assert.equal(plainParsed.formattedLine, "[OUT] not valid json {oops");
});

test("runner.js: isolates env, routes model priority, extracts session_id, redacts secrets, and truncates long summary", async () => {
  const tempDir = makeTempDir();
  const prevGoogleKey = process.env.GOOGLE_API_KEY;
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GOOGLE_API_KEY = "desktop-google-key-should-be-deleted-in-child";
  delete process.env.GEMINI_API_KEY;

  try {
    const mockScript = writeMockScript(
      tempDir,
      "mock-agy.mjs",
      `
      const args = process.argv.slice(2);
      const longText = "A".repeat(4500) + " SECRET:" + process.env.GEMINI_API_KEY;
      console.log(JSON.stringify({
        event: "init",
        conversation_id: "conv_alpha_001",
        init: { model: "mock-model" }
      }));
      console.log("plain non-json progress line with " + process.env.GEMINI_API_KEY);
      console.log(JSON.stringify({
        event: "step_update",
        step_update: { step_type: "thinking", thinking: "checking env" }
      }));
      console.log(JSON.stringify({
        event: "step_update",
        step_update: { tool_name: "write_file", state: "DONE" }
      }));
      console.error("stderr leak test " + process.env.GEMINI_API_KEY);
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_alpha_001",
          status: "SUCCESS",
          response: JSON.stringify({
            args,
            geminiKey: process.env.GEMINI_API_KEY,
            baseUrl: process.env.GOOGLE_GEMINI_BASE_URL,
            hasGoogleApiKey: Object.prototype.hasOwnProperty.call(process.env, "GOOGLE_API_KEY"),
            preview: longText
          })
        }
      }));
      `
    );

    const events = [];
    const config = makeBaseConfig(mockScript, { defaultModel: "" });
    const res1 = await runCliTask({
      task: "implement feature",
      workdir: tempDir,
      config,
      onEvent: (line) => events.push(line),
    });

    assert.equal(res1.status, "success");
    assert.equal(res1.session_id, "conv_alpha_001");
    assert.equal(res1.model_used, "cli-default");
    assert.equal(res1.error, null);
    assert.equal(res1.summary.length > SUMMARY_MAX_CHARS, true);
    assert.match(res1.summary, /\[输出已截断/);
    assert.equal(res1.summary.includes(config.apiKey), false);
    assert.equal(events.some((e) => e.includes("[TOOL: write_file]")), true);
    assert.equal(events.some((e) => e.includes(config.apiKey)), false);

    const logContent = fs.readFileSync(res1.log_file, "utf8");
    assert.equal(logContent.includes(config.apiKey), false);
    assert.match(logContent, /\[REDACTED\]/);

    // Parent process.env must remain untouched.
    assert.equal(process.env.GOOGLE_API_KEY, "desktop-google-key-should-be-deleted-in-child");
    assert.equal(process.env.GEMINI_API_KEY, undefined);

    // Check model routing: defaultModel used when model omitted; explicit model overrides defaultModel; no --model when both empty.
    const argsNoModel = buildCliArgs({ task: "t", settingsPath: "", model: "", autoApprovePermissions: true });
    assert.equal(argsNoModel.includes(CLI_FLAGS.model), false);

    const mockEchoArgs = writeMockScript(
      tempDir,
      "mock-echo.mjs",
      `
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_echo",
          status: "SUCCESS",
          response: JSON.stringify({
            args: process.argv.slice(2),
            geminiKeyMatched: process.env.GEMINI_API_KEY === "sk-secret-test-key-999",
            baseUrl: process.env.GOOGLE_GEMINI_BASE_URL,
            hasGoogleApiKey: Object.prototype.hasOwnProperty.call(process.env, "GOOGLE_API_KEY")
          })
        }
      }));
      `
    );

    const resDefaultModel = await runCliTask({
      task: "task with default model",
      workdir: tempDir,
      config: makeBaseConfig(mockEchoArgs, { defaultModel: "gemini-default-x" }),
    });
    const parsedDefault = JSON.parse(resDefaultModel.summary);
    assert.equal(resDefaultModel.model_used, "gemini-default-x");
    assert.equal(parsedDefault.args.includes("--model"), true);
    assert.equal(parsedDefault.args[parsedDefault.args.indexOf("--model") + 1], "gemini-default-x");
    assert.equal(parsedDefault.geminiKeyMatched, true);
    assert.equal(parsedDefault.baseUrl, "https://example-gemini.local/v1beta");
    assert.equal(parsedDefault.hasGoogleApiKey, false);

    const resExplicitModel = await runCliTask({
      task: "task with explicit model",
      workdir: tempDir,
      model: "gemini-override-y",
      config: makeBaseConfig(mockEchoArgs, { defaultModel: "gemini-default-x" }),
    });
    const parsedExplicit = JSON.parse(resExplicitModel.summary);
    assert.equal(resExplicitModel.model_used, "gemini-override-y");
    assert.equal(parsedExplicit.args[parsedExplicit.args.indexOf("--model") + 1], "gemini-override-y");
  } finally {
    if (prevGoogleKey === undefined) {
      delete process.env.GOOGLE_API_KEY;
    } else {
      process.env.GOOGLE_API_KEY = prevGoogleKey;
    }
    if (prevGeminiKey !== undefined) {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner.js: passes --resume for resume_session_id and surfaces fallback hint on resume error", async () => {
  const tempDir = makeTempDir();
  try {
    const mockResumeOk = writeMockScript(
      tempDir,
      "mock-resume-ok.mjs",
      `
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_resumed_1",
          status: "SUCCESS",
          response: JSON.stringify(process.argv.slice(2))
        }
      }));
      `
    );

    const okRes = await runCliTask({
      task: "follow up fix",
      workdir: tempDir,
      resumeSessionId: "conv_prev_77",
      config: makeBaseConfig(mockResumeOk),
    });
    assert.equal(okRes.status, "success");
    const passedArgs = JSON.parse(okRes.summary);
    const resumeIdx = passedArgs.indexOf(CLI_FLAGS.resume);
    assert.notEqual(resumeIdx, -1);
    assert.equal(passedArgs[resumeIdx + 1], "conv_prev_77");

    const mockResumeFail = writeMockScript(
      tempDir,
      "mock-resume-fail.mjs",
      `
      console.error("unknown flag: --resume in print mode");
      process.exit(2);
      `
    );
    const failRes = await runCliTask({
      task: "follow up fix",
      workdir: tempDir,
      resumeSessionId: "conv_prev_77",
      config: makeBaseConfig(mockResumeFail),
    });
    assert.equal(failRes.status, "error");
    assert.match(failRes.error, /移除 resume_session_id/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner.js: timeout kills entire process tree including grandchild process", async () => {
  const tempDir = makeTempDir();
  let grandchildPid = null;
  try {
    const pidFile = path.join(tempDir, "grandchild.pid");
    const mockHang = writeMockScript(
      tempDir,
      "mock-hang.mjs",
      `
      import { spawn } from "node:child_process";
      import fs from "node:fs";
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");
      console.log(JSON.stringify({ event: "init", conversation_id: "conv_hang", init: { model: "m" } }));
      setInterval(() => {}, 1000);
      `
    );

    const res = await runCliTask({
      task: "long task",
      workdir: tempDir,
      timeoutMs: 800,
      config: makeBaseConfig(mockHang),
    });

    assert.equal(res.status, "timeout");
    assert.equal(getActiveTaskIds().length, 0);
    assert.match(res.error, /超时/);

    assert.equal(fs.existsSync(pidFile), true);
    grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    assert.equal(isPidAlive(grandchildPid), false);
  } finally {
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {}
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner.js: abortCliTask aborts specific running task and clears process tree", async () => {
  const tempDir = makeTempDir();
  let grandchildPid = null;
  try {
    const pidFile = path.join(tempDir, "abort-grandchild.pid");
    const mockAbortable = writeMockScript(
      tempDir,
      "mock-abortable.mjs",
      `
      import { spawn } from "node:child_process";
      import fs from "node:fs";
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");
      console.log(JSON.stringify({ event: "init", conversation_id: "conv_abort", init: { model: "m" } }));
      setInterval(() => {}, 1000);
      `
    );

    const taskPromise = runCliTask({
      task: "abortable task",
      workdir: tempDir,
      timeoutMs: 20000,
      config: makeBaseConfig(mockAbortable),
    });

    const deadline = Date.now() + 5000;
    while ((!fs.existsSync(pidFile) || getActiveTaskIds().length === 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const activeIds = getActiveTaskIds();
    assert.equal(activeIds.length, 1);
    const abortRes = await abortCliTask(activeIds[0]);
    assert.deepEqual(abortRes.aborted_task_ids, activeIds);
    assert.equal(abortRes.message, "已终止 1 个任务");

    const taskRes = await taskPromise;
    assert.equal(taskRes.status, "aborted");
    assert.equal(getActiveTaskIds().length, 0);

    grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.equal(isPidAlive(grandchildPid), false);
  } finally {
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {}
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("git.js: returns changed files inside git repo and [] outside git repo", async () => {
  const nonGitDir = makeTempDir("agy-nongit-");
  const gitDir = makeTempDir("agy-git-");
  try {
    const nonGitFiles = await getGitChangedFiles(nonGitDir);
    assert.deepEqual(nonGitFiles, []);

    execFileSync("git", ["init"], { cwd: gitDir, windowsHide: true, stdio: "ignore" });
    fs.writeFileSync(path.join(gitDir, "hello.txt"), "world\n", "utf8");
    const gitFiles = await getGitChangedFiles(gitDir);
    assert.deepEqual(gitFiles, ["?? hello.txt"]);
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    fs.rmSync(gitDir, { recursive: true, force: true });
  }
});

test("MCP server stdio integration: lists tools, runs delegate_to_cli, emits logging notifications without leaking apiKey", async () => {
  const tempDir = makeTempDir("agy-mcp-e2e-");
  const mockCli = writeMockScript(
    tempDir,
    "mock-mcp-agy.mjs",
    `
    console.log(JSON.stringify({ event: "init", conversation_id: "conv_mcp_1", init: { model: "m-test" } }));
    console.log(JSON.stringify({ event: "step_update", step_update: { tool_name: "read_file", state: "DONE" } }));
    console.log(JSON.stringify({
      event: "result",
      result: { conversation_id: "conv_mcp_1", status: "SUCCESS", response: "MCP integration OK " + process.env.GEMINI_API_KEY }
    }));
    `
  );
  const settingsPath = path.join(tempDir, "byok-settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ modelProvider: "gemini" }), "utf8");

  const configPath = path.join(tempDir, "worker-env.json");
  const secretKey = "sk-mcp-e2e-super-secret";
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      agyBin: mockCli,
      settingsPath,
      apiKey: secretKey,
      baseUrl: "https://example-gemini.local",
      defaultModel: "",
      defaultTimeoutMs: 15000,
      autoApprovePermissions: true,
      extraArgs: [],
    }),
    "utf8"
  );

  const client = new Client({ name: "test-client", version: "1.0.0" });
  const receivedLogs = [];
  client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
    receivedLogs.push(notification.params);
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      AGY_WORKER_CONFIG: configPath,
    },
    stderr: "pipe",
  });

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["abort_cli_task", "delegate_to_cli", "get_cli_task_status"]);
    const delegateTool = listed.tools.find((t) => t.name === "delegate_to_cli");
    const serializedSchema = JSON.stringify(delegateTool.inputSchema);
    assert.equal(serializedSchema.includes("exclusiveMinimum"), false);
    assert.equal(serializedSchema.includes("minLength"), false);
    assert.equal(serializedSchema.includes('"enum"'), false);

    const callResult = await client.callTool({
      name: "delegate_to_cli",
      arguments: {
        task: "verify mcp flow",
        workdir: tempDir,
      },
    });

    assert.equal(callResult.content.length, 1);
    const payload = JSON.parse(callResult.content[0].text);
    assert.equal(payload.status, "success");
    assert.equal(payload.session_id, "conv_mcp_1");
    assert.equal(payload.summary.includes(secretKey), false);
    assert.match(payload.summary, /MCP integration OK \[REDACTED\]/);
    assert.equal(receivedLogs.some((l) => String(l.data).includes("[TOOL: read_file]")), true);
    assert.equal(receivedLogs.some((l) => String(l.data).includes(secretKey)), false);
  } finally {
    await client.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("config.js: supports plugin-native env variables without worker-env.json, auto-creates byok-settings.json, and rejects unexpanded placeholders", () => {
  const tempDir = makeTempDir("agy-plugin-cfg-");
  const pluginDataDir = path.join(tempDir, "plugin-data");
  try {
    const fakeHomeEnv = {
      USERPROFILE: tempDir,
      HOME: tempDir,
      PLUGIN_DATA: pluginDataDir,
      AGY_WORKER_API_KEY: "sk-plugin-native-key",
      AGY_WORKER_BASE_URL: "https://plugin-native.local/v1",
    };

    const loaded = loadWorkerConfig({ env: fakeHomeEnv });
    assert.equal(loaded.configPath, null);
    assert.equal(loaded.apiKey, "sk-plugin-native-key");
    assert.equal(loaded.baseUrl, "https://plugin-native.local/v1");
    assert.equal(loaded.defaultModel, "");
    assert.equal(loaded.defaultEffort, "");
    assert.equal(loaded.settingsPath, path.join(pluginDataDir, "byok-settings.json"));
    assert.equal(fs.existsSync(loaded.settingsPath), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(loaded.settingsPath, "utf8")), { modelProvider: "gemini" });

    const loadedWithDefaults = loadWorkerConfig({
      env: {
        ...fakeHomeEnv,
        AGY_WORKER_DEFAULT_MODEL: "gemini-3.1-pro",
        AGY_WORKER_DEFAULT_EFFORT: "HIGH",
      },
    });
    assert.equal(loadedWithDefaults.defaultModel, "gemini-3.1-pro");
    assert.equal(loadedWithDefaults.defaultEffort, "high");

    const loadedSentinel = loadWorkerConfig({
      env: {
        ...fakeHomeEnv,
        AGY_WORKER_DEFAULT_MODEL: "default",
        AGY_WORKER_DEFAULT_EFFORT: "Default",
      },
    });
    assert.equal(loadedSentinel.defaultModel, "");
    assert.equal(loadedSentinel.defaultEffort, "");

    assert.throws(
      () =>
        loadWorkerConfig({
          env: {
            ...fakeHomeEnv,
            AGY_WORKER_DEFAULT_EFFORT: "ultra",
          },
        }),
      /defaultEffort 仅支持/
    );

    assert.throws(
      () =>
        loadWorkerConfig({
          env: {
            USERPROFILE: tempDir,
            PLUGIN_DATA: pluginDataDir,
            AGY_WORKER_API_KEY: "${AGY_WORKER_API_KEY}",
            AGY_WORKER_BASE_URL: "${AGY_WORKER_BASE_URL}",
          },
        }),
      /Customizations > Installed > AGY CLI Worker/
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Bundled dist/index.mjs MCP stdio integration: works with only plugin env variables (zero config file copy)", async () => {
  assert.equal(fs.existsSync(DIST_ENTRY), true, "dist/index.mjs must exist before running tests (run npm run build)");
  const tempDir = makeTempDir("agy-dist-e2e-");
  const pluginDataDir = path.join(tempDir, "plugin-data");
  const mockCli = writeMockScript(
    tempDir,
    "mock-dist-agy.mjs",
    `
    console.log(JSON.stringify({ event: "init", conversation_id: "conv_dist_1", init: { model: "m-dist" } }));
    console.log(JSON.stringify({
      event: "result",
      result: { conversation_id: "conv_dist_1", status: "SUCCESS", response: "Bundled OK args=" + JSON.stringify(process.argv.slice(2)) }
    }));
    `
  );

  const secretKey = "sk-dist-bundle-secret";
  const client = new Client({ name: "dist-test-client", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY],
    env: {
      ...process.env,
      PLUGIN_DATA: pluginDataDir,
      AGY_WORKER_API_KEY: secretKey,
      AGY_WORKER_BASE_URL: "https://dist-gemini.local",
      AGY_WORKER_DEFAULT_MODEL: "gemini-3.1-pro",
      AGY_WORKER_DEFAULT_EFFORT: "high",
      AGY_WORKER_BIN: mockCli,
    },
    stderr: "pipe",
  });

  try {
    await client.connect(transport);
    const callResult = await client.callTool({
      name: "delegate_to_cli",
      arguments: {
        task: "verify single-file dist bundle",
        workdir: tempDir,
      },
    });

    const payload = JSON.parse(callResult.content[0].text);
    assert.equal(payload.status, "success");
    assert.equal(payload.session_id, "conv_dist_1");
    assert.equal(payload.model_used, "gemini-3.1-pro");
    assert.equal(payload.effort_used, "high");
    assert.match(payload.summary, /Bundled OK/);
    const expectedSettings = path.join(pluginDataDir, "byok-settings.json");
    assert.equal(fs.existsSync(expectedSettings), true);
    const passedArgs = JSON.parse(payload.summary.slice("Bundled OK args=".length));
    assert.equal(passedArgs.includes(expectedSettings), true);
    assert.equal(passedArgs[passedArgs.indexOf("--model") + 1], "gemini-3.1-pro");
    assert.equal(passedArgs[passedArgs.indexOf("--effort") + 1], "high");
    assert.equal(payload.summary.includes(secretKey), false);
  } finally {
    await client.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner.js: routes effort priority (explicit effort > defaultEffort > omitted) and outputs effort_used", async () => {
  const tempDir = makeTempDir("agy-effort-");
  try {
    const mockEchoArgs = writeMockScript(
      tempDir,
      "mock-effort.mjs",
      `
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_effort",
          status: "SUCCESS",
          response: JSON.stringify(process.argv.slice(2))
        }
      }));
      `
    );

    const resOmitted = await runCliTask({
      task: "effort omitted",
      workdir: tempDir,
      config: makeBaseConfig(mockEchoArgs, { defaultEffort: "" }),
    });
    assert.equal(resOmitted.effort_used, "cli-default");
    assert.equal(JSON.parse(resOmitted.summary).includes(CLI_FLAGS.effort), false);

    const resDefault = await runCliTask({
      task: "effort default",
      workdir: tempDir,
      config: makeBaseConfig(mockEchoArgs, { defaultEffort: "medium" }),
    });
    assert.equal(resDefault.effort_used, "medium");
    const defaultArgs = JSON.parse(resDefault.summary);
    assert.equal(defaultArgs[defaultArgs.indexOf(CLI_FLAGS.effort) + 1], "medium");

    const resExplicit = await runCliTask({
      task: "effort explicit",
      workdir: tempDir,
      effort: "xhigh",
      config: makeBaseConfig(mockEchoArgs, { defaultEffort: "medium" }),
    });
    assert.equal(resExplicit.effort_used, "xhigh");
    const explicitArgs = JSON.parse(resExplicit.summary);
    assert.equal(explicitArgs[explicitArgs.indexOf(CLI_FLAGS.effort) + 1], "xhigh");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner.js: chunked wait_ms returns running snapshot and getCliTaskStatus resumes and caches completed result", async () => {
  const tempDir = makeTempDir("agy-chunked-");
  try {
    const mockSlow = writeMockScript(
      tempDir,
      "mock-slow.mjs",
      `
      console.log(JSON.stringify({ event: "init", conversation_id: "conv_slow_1", init: { model: "m-slow" } }));
      console.log(JSON.stringify({ event: "step_update", step_update: { tool_name: "read_file", state: "ACTIVE" } }));
      setTimeout(() => {
        console.log(JSON.stringify({
          event: "result",
          result: { conversation_id: "conv_slow_1", status: "SUCCESS", response: "Slow task completed cleanly" }
        }));
      }, 1100);
      `
    );

    const first = await runCliTask({
      task: "slow task",
      workdir: tempDir,
      waitMs: 250,
      timeoutMs: 10000,
      config: makeBaseConfig(mockSlow),
    });

    assert.equal(first.status, "running");
    assert.ok(first.task_id);
    assert.equal(first.session_id, "conv_slow_1");
    assert.equal(Array.isArray(first.recent_events), true);
    assert.equal(first.recent_events.some((e) => e.includes("[TOOL: read_file]")), true);

    const finalRes = await getCliTaskStatus({ taskId: first.task_id, waitMs: 5000 });
    assert.equal(finalRes.status, "success");
    assert.equal(finalRes.task_id, first.task_id);
    assert.equal(finalRes.session_id, "conv_slow_1");
    assert.equal(finalRes.summary, "Slow task completed cleanly");
    assert.equal(getActiveTaskIds().length, 0);

    // Calling getCliTaskStatus again returns the cached completed result.
    const cachedRes = await getCliTaskStatus({ taskId: first.task_id, waitMs: 100 });
    assert.equal(cachedRes.status, "success");
    assert.equal(cachedRes.summary, "Slow task completed cleanly");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Bundled dist/index.mjs MCP stdio integration: wait_ms polling via get_cli_task_status completes long task", async () => {
  assert.equal(fs.existsSync(DIST_ENTRY), true, "dist/index.mjs must exist before running tests (run npm run build)");
  const tempDir = makeTempDir("agy-dist-poll-");
  const pluginDataDir = path.join(tempDir, "plugin-data");
  const mockSlow = writeMockScript(
    tempDir,
    "mock-dist-slow.mjs",
    `
    console.log(JSON.stringify({ event: "init", conversation_id: "conv_dist_poll", init: { model: "m-poll" } }));
    setTimeout(() => {
      console.log(JSON.stringify({
        event: "result",
        result: { conversation_id: "conv_dist_poll", status: "SUCCESS", response: "Polled dist task done" }
      }));
    }, 900);
    `
  );

  const client = new Client({ name: "dist-poll-client", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY],
    env: {
      ...process.env,
      PLUGIN_DATA: pluginDataDir,
      AGY_WORKER_API_KEY: "sk-dist-poll-secret",
      AGY_WORKER_BASE_URL: "https://dist-poll.local",
      AGY_WORKER_BIN: mockSlow,
    },
    stderr: "pipe",
  });

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((t) => t.name).sort(),
      ["abort_cli_task", "delegate_to_cli", "get_cli_task_status"]
    );

    const startRes = await client.callTool({
      name: "delegate_to_cli",
      arguments: {
        task: "long running dist task",
        workdir: tempDir,
        wait_ms: 250,
      },
    });
    const startPayload = JSON.parse(startRes.content[0].text);
    assert.equal(startPayload.status, "running");
    assert.ok(startPayload.task_id);

    const pollRes = await client.callTool({
      name: "get_cli_task_status",
      arguments: {
        task_id: startPayload.task_id,
        wait_ms: 5000,
      },
    });
    const pollPayload = JSON.parse(pollRes.content[0].text);
    assert.equal(pollPayload.status, "success");
    assert.equal(pollPayload.session_id, "conv_dist_poll");
    assert.equal(pollPayload.summary, "Polled dist task done");
  } finally {
    await client.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("config.js: supports magpie shortcut, explicit settings path, default fallback, and none without requiring apiKey/baseUrl in custom mode", () => {
  const tempDir = makeTempDir("agy-magpie-cfg-");
  const pluginDataDir = path.join(tempDir, "plugin-data");
  const cliDir = path.join(tempDir, ".gemini", "antigravity-cli");
  const magpiePath = path.join(cliDir, "magpie-settings.json");
  try {
    // Missing magpie-settings.json throws clear error.
    assert.throws(
      () =>
        loadWorkerConfig({
          env: {
            USERPROFILE: tempDir,
            PLUGIN_DATA: pluginDataDir,
            AGY_WORKER_SETTINGS_PATH: "magpie",
            AGY_WORKER_API_KEY: "default",
            AGY_WORKER_BASE_URL: "default",
          },
        }),
      /未找到 settingsPath 指定的文件/
    );

    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(magpiePath, JSON.stringify({ modelProvider: "custom", model: "magpie/api-xulm/gemini-4-neon" }), "utf8");

    const loadedMagpie = loadWorkerConfig({
      env: {
        USERPROFILE: tempDir,
        PLUGIN_DATA: pluginDataDir,
        AGY_WORKER_SETTINGS_PATH: "magpie",
        AGY_WORKER_API_KEY: "default",
        AGY_WORKER_BASE_URL: "default",
      },
    });
    assert.equal(loadedMagpie.settingsPath, magpiePath);
    assert.equal(loadedMagpie.apiKey, "");
    assert.equal(loadedMagpie.baseUrl, "");

    const loadedExplicit = loadWorkerConfig({
      env: {
        USERPROFILE: tempDir,
        PLUGIN_DATA: pluginDataDir,
        AGY_WORKER_SETTINGS_PATH: "%USERPROFILE%\\.gemini\\antigravity-cli\\magpie-settings.json",
      },
    });
    assert.equal(loadedExplicit.settingsPath, magpiePath);

    const loadedDefault = loadWorkerConfig({
      env: {
        USERPROFILE: tempDir,
        PLUGIN_DATA: pluginDataDir,
        AGY_WORKER_SETTINGS_PATH: "default",
        AGY_WORKER_API_KEY: "sk-byok-ok",
        AGY_WORKER_BASE_URL: "https://byok.example.com",
      },
    });
    assert.equal(loadedDefault.settingsPath, path.join(pluginDataDir, "byok-settings.json"));
    assert.equal(fs.existsSync(loadedDefault.settingsPath), true);

    const loadedNone = loadWorkerConfig({
      env: {
        USERPROFILE: tempDir,
        PLUGIN_DATA: pluginDataDir,
        AGY_WORKER_SETTINGS_PATH: "none",
        AGY_WORKER_API_KEY: "sk-byok-ok",
        AGY_WORKER_BASE_URL: "https://byok.example.com",
      },
    });
    assert.equal(loadedNone.settingsPath, "");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner.js & bundled dist/index.mjs: passes --settings magpie-settings.json without injecting empty GEMINI_API_KEY/BASE_URL", async () => {
  assert.equal(fs.existsSync(DIST_ENTRY), true, "dist/index.mjs must exist before running tests (run npm run build)");
  const tempDir = makeTempDir("agy-magpie-e2e-");
  const pluginDataDir = path.join(tempDir, "plugin-data");
  const cliDir = path.join(tempDir, ".gemini", "antigravity-cli");
  const magpiePath = path.join(cliDir, "magpie-settings.json");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(magpiePath, JSON.stringify({ modelProvider: "custom" }), "utf8");

  const mockCli = writeMockScript(
    tempDir,
    "mock-magpie-agy.mjs",
    `
    console.log(JSON.stringify({ event: "init", conversation_id: "conv_magpie_1", init: { model: "magpie-model" } }));
    console.log(JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv_magpie_1",
        status: "SUCCESS",
        response: JSON.stringify({
          args: process.argv.slice(2),
          hasGeminiKey: Object.prototype.hasOwnProperty.call(process.env, "GEMINI_API_KEY"),
          hasBaseUrl: Object.prototype.hasOwnProperty.call(process.env, "GOOGLE_GEMINI_BASE_URL")
        })
      }
    }));
    `
  );

  // Direct runCliTask check with clean env (no GEMINI_API_KEY/GOOGLE_GEMINI_BASE_URL in parent)
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevBaseUrl = process.env.GOOGLE_GEMINI_BASE_URL;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_GEMINI_BASE_URL;

  const client = new Client({ name: "magpie-dist-client", version: "1.0.0" });
  const childProcessEnv = { ...process.env };
  delete childProcessEnv.GEMINI_API_KEY;
  delete childProcessEnv.GOOGLE_GEMINI_BASE_URL;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY],
    env: {
      ...childProcessEnv,
      USERPROFILE: tempDir,
      PLUGIN_DATA: pluginDataDir,
      AGY_WORKER_SETTINGS_PATH: "magpie",
      AGY_WORKER_API_KEY: "default",
      AGY_WORKER_BASE_URL: "default",
      AGY_WORKER_BIN: mockCli,
    },
    stderr: "pipe",
  });

  try {
    const directRes = await runCliTask({
      task: "magpie direct test",
      workdir: tempDir,
      config: makeBaseConfig(mockCli, { settingsPath: magpiePath, apiKey: "", baseUrl: "" }),
    });
    assert.equal(directRes.status, "success");
    const directSummary = JSON.parse(directRes.summary);
    assert.equal(directSummary.args[directSummary.args.indexOf("--settings") + 1], magpiePath);
    assert.equal(directSummary.hasGeminiKey, false);
    assert.equal(directSummary.hasBaseUrl, false);

    await client.connect(transport);
    const callRes = await client.callTool({
      name: "delegate_to_cli",
      arguments: {
        task: "magpie dist test",
        workdir: tempDir,
      },
    });
    const payload = JSON.parse(callRes.content[0].text);
    assert.equal(payload.status, "success");
    assert.equal(payload.session_id, "conv_magpie_1");
    const distSummary = JSON.parse(payload.summary);
    assert.equal(distSummary.args[distSummary.args.indexOf("--settings") + 1], magpiePath);
    assert.equal(distSummary.hasGeminiKey, false);
    assert.equal(distSummary.hasBaseUrl, false);
  } finally {
    await client.close();
    if (prevGeminiKey !== undefined) {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    }
    if (prevBaseUrl !== undefined) {
      process.env.GOOGLE_GEMINI_BASE_URL = prevBaseUrl;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner.js: writes temp prompt file for long task (>24k chars), passes its path in -p, and cleans up afterwards", async () => {
  const tempDir = makeTempDir("agy-long-prompt-");
  try {
    const mockPromptFileReader = writeMockScript(
      tempDir,
      "mock-prompt-file.mjs",
      `
      import fs from "node:fs";
      const args = process.argv.slice(2);
      const pIdx = args.indexOf("-p");
      const promptArg = pIdx >= 0 ? args[pIdx + 1] : "";
      const match = promptArg.match(/(\\S+\\.prompt-task_[^\\s]+\\.md)/);
      const promptFile = match ? match[1] : "";
      const fileContent = promptFile && fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_long_prompt",
          status: "SUCCESS",
          response: JSON.stringify({
            promptFile,
            contentLength: fileContent.length,
            hasTailMarker: fileContent.endsWith("LONG_TAIL_MARKER")
          })
        }
      }));
      `
    );

    const longTask = `${"X".repeat(25000)}LONG_TAIL_MARKER`;
    const res = await runCliTask({
      task: longTask,
      workdir: tempDir,
      config: makeBaseConfig(mockPromptFileReader),
    });

    assert.equal(res.status, "success");
    const info = JSON.parse(res.summary);
    assert.ok(info.promptFile.includes(`${path.sep}.agents${path.sep}.prompt-${res.task_id}.md`));
    assert.equal(info.contentLength, longTask.length);
    assert.equal(info.hasTailMarker, true);
    assert.equal(fs.existsSync(info.promptFile), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
