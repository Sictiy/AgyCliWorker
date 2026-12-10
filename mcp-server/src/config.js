import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export const DEFAULT_SETTINGS_TEMPLATE = "%USERPROFILE%\\.gemini\\antigravity-cli\\byok-settings.json";
export const DEFAULT_MAGPIE_SETTINGS_TEMPLATE = "%USERPROFILE%\\.gemini\\antigravity-cli\\magpie-settings.json";
export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".gemini", "antigravity-cli", "worker-env.json");
export const VALID_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

const UNEXPANDED_PLACEHOLDER_RE = /^\$\{[A-Z0-9_]+\}$/;

export function normalizeOptionalSetting(value) {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = value.trim();
  if (!trimmed || /^(default|auto|none)$/i.test(trimmed)) {
    return "";
  }
  return trimmed;
}

function lookupEnvVar(env, varName) {
  if (env && Object.prototype.hasOwnProperty.call(env, varName) && env[varName] !== undefined) {
    return String(env[varName]);
  }
  const lowerTarget = varName.toLowerCase();
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === lowerTarget && value !== undefined) {
        return String(value);
      }
    }
  }
  if (lowerTarget === "userprofile" || lowerTarget === "home") {
    return os.homedir();
  }
  return undefined;
}

/**
 * Read a trimmed env variable while treating unexpanded `${VAR}` placeholders as empty.
 */
export function readEnvValue(env, key) {
  const raw = env?.[key];
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  if (!trimmed || UNEXPANDED_PLACEHOLDER_RE.test(trimmed)) {
    return "";
  }
  return trimmed;
}

function hasUsableEnvVar(env, key) {
  if (!env || !Object.prototype.hasOwnProperty.call(env, key) || typeof env[key] !== "string") {
    return false;
  }
  return !UNEXPANDED_PLACEHOLDER_RE.test(env[key].trim());
}

/**
 * Expand %VAR% and leading ~ in a path and resolve to an absolute path.
 */
export function expandPath(inputPath, env = process.env) {
  if (typeof inputPath !== "string") {
    throw new TypeError("Path must be a string");
  }
  const trimmed = inputPath.trim();
  if (!trimmed) {
    return "";
  }

  let expanded = trimmed.replace(/%([^%]+)%/g, (match, varName) => {
    const value = lookupEnvVar(env, varName);
    return value !== undefined ? value : match;
  });

  if (expanded === "~") {
    expanded = os.homedir();
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }

  return path.resolve(expanded);
}

/**
 * Resolve worker-env.json path, honoring AGY_WORKER_CONFIG override when set.
 */
export function getConfigPath(env = process.env) {
  const override = readEnvValue(env, "AGY_WORKER_CONFIG");
  if (override.length > 0) {
    return expandPath(override, env);
  }
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "worker-env.json");
}

/**
 * Mask secret values (and their URI-encoded forms) from text output.
 */
export function redactSecrets(text, secrets = []) {
  const raw = text === null || text === undefined ? "" : String(text);
  if (!raw || !Array.isArray(secrets) || secrets.length === 0) {
    return raw;
  }

  const candidates = new Set();
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) {
      continue;
    }
    candidates.add(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      candidates.add(encoded);
    }
  }

  let result = raw;
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  for (const token of sorted) {
    result = result.split(token).join("[REDACTED]");
  }
  return result;
}

const workerConfigSchema = z.object({
  agyBin: z.string().trim().min(1, "agyBin 不能为空").default("agy"),
  settingsPath: z.string().optional().default(""),
  apiKey: z
    .string()
    .optional()
    .default("")
    .transform((val) => normalizeOptionalSetting(val)),
  baseUrl: z
    .string()
    .optional()
    .default("")
    .transform((val) => normalizeOptionalSetting(val))
    .refine((val) => val === "" || /^https?:\/\//i.test(val), {
      message: "baseUrl 必须以 http:// 或 https:// 开头",
    }),
  defaultModel: z
    .string()
    .optional()
    .default("")
    .transform((val) => normalizeOptionalSetting(val)),
  defaultEffort: z
    .string()
    .optional()
    .default("")
    .transform((val) => normalizeOptionalSetting(val).toLowerCase())
    .refine((val) => val === "" || VALID_EFFORTS.includes(val), {
      message: `defaultEffort 仅支持 ${VALID_EFFORTS.join(" / ")}，或填写 default / 留空`,
    }),
  defaultTimeoutMs: z.number().int().positive("defaultTimeoutMs 必须为正整数").optional().default(300000),
  autoApprovePermissions: z.boolean().optional().default(true),
  extraArgs: z.array(z.string()).optional().default([]),
});

function parseJsonConfigFile(filePath) {
  try {
    const rawText = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("配置文件根节点必须是 JSON 对象");
    }
    return parsed;
  } catch (err) {
    throw new Error(`读取或解析配置文件失败 (${filePath}): ${err.message}`);
  }
}

/**
 * Load and validate worker configuration from native plugin variables and/or optional worker-env.json.
 */
export function loadWorkerConfig(options = {}) {
  const env = options.env ?? process.env;
  const skipSettingsExistCheck = Boolean(options.skipSettingsExistCheck);

  const explicitEnvConfig = readEnvValue(env, "AGY_WORKER_CONFIG");
  const explicitConfigPath = options.configPath
    ? expandPath(options.configPath, env)
    : explicitEnvConfig
      ? expandPath(explicitEnvConfig, env)
      : "";

  let fileData = {};
  let loadedConfigPath = null;

  if (explicitConfigPath) {
    if (!fs.existsSync(explicitConfigPath)) {
      throw new Error(
        `未找到指定的 worker 配置文件: ${explicitConfigPath}。请检查 AGY_WORKER_CONFIG 或创建该文件。`
      );
    }
    fileData = parseJsonConfigFile(explicitConfigPath);
    loadedConfigPath = explicitConfigPath;
  } else {
    const pluginDataDir = readEnvValue(env, "PLUGIN_DATA");
    const candidates = [];
    if (pluginDataDir) {
      candidates.push(path.join(expandPath(pluginDataDir, env), "worker-env.json"));
    }
    candidates.push(path.join(os.homedir(), ".gemini", "antigravity-cli", "worker-env.json"));

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        fileData = parseJsonConfigFile(candidate);
        loadedConfigPath = candidate;
        break;
      }
    }
  }

  let hasExplicitSettingsPath = Object.prototype.hasOwnProperty.call(fileData, "settingsPath");
  const mergedRaw = { ...fileData };

  if (hasUsableEnvVar(env, "AGY_WORKER_API_KEY")) {
    mergedRaw.apiKey = env.AGY_WORKER_API_KEY;
  }

  if (hasUsableEnvVar(env, "AGY_WORKER_BASE_URL")) {
    mergedRaw.baseUrl = env.AGY_WORKER_BASE_URL;
  }

  const envBin = readEnvValue(env, "AGY_WORKER_BIN");
  if (envBin) {
    mergedRaw.agyBin = envBin;
  }

  if (hasUsableEnvVar(env, "AGY_WORKER_DEFAULT_MODEL")) {
    mergedRaw.defaultModel = env.AGY_WORKER_DEFAULT_MODEL;
  }

  if (hasUsableEnvVar(env, "AGY_WORKER_DEFAULT_EFFORT")) {
    mergedRaw.defaultEffort = env.AGY_WORKER_DEFAULT_EFFORT;
  }

  const envTimeout = readEnvValue(env, "AGY_WORKER_TIMEOUT_MS");
  if (envTimeout) {
    const parsedTimeout = Number(envTimeout);
    mergedRaw.defaultTimeoutMs = Number.isFinite(parsedTimeout) ? parsedTimeout : envTimeout;
  }

  if (hasUsableEnvVar(env, "AGY_WORKER_SETTINGS_PATH")) {
    mergedRaw.settingsPath = env.AGY_WORKER_SETTINGS_PATH;
    hasExplicitSettingsPath = true;
  }

  const envAutoApprove = readEnvValue(env, "AGY_WORKER_AUTO_APPROVE").toLowerCase();
  if (envAutoApprove === "true") {
    mergedRaw.autoApprovePermissions = true;
  } else if (envAutoApprove === "false") {
    mergedRaw.autoApprovePermissions = false;
  }

  const validation = workerConfigSchema.safeParse(mergedRaw);
  if (!validation.success) {
    const details = validation.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    const hasMissingAuth = validation.error.issues.some((issue) => {
      const key = issue.path[0];
      return key === "apiKey" || key === "baseUrl";
    });
    const guidance = hasMissingAuth
      ? "请在 Antigravity 插件配置中（Customizations > Installed > AGY CLI Worker）填写 API Key 和 Base URL，或提供 worker-env.json。"
      : "请检查插件变量或 worker-env.json 配置。";
    const sourceLabel = loadedConfigPath ? ` (${loadedConfigPath})` : "";
    throw new Error(`配置校验失败${sourceLabel}: ${details}。${guidance}`);
  }

  const data = validation.data;
  const trimmedSettings = data.settingsPath.trim();

  let settingsMode = "default";
  let customSettingsInput = "";
  if (hasExplicitSettingsPath) {
    if (trimmedSettings === "" || /^none$/i.test(trimmedSettings)) {
      settingsMode = "none";
    } else if (/^(default|auto)$/i.test(trimmedSettings)) {
      settingsMode = "default";
    } else if (/^magpie$/i.test(trimmedSettings)) {
      settingsMode = "custom";
      customSettingsInput = DEFAULT_MAGPIE_SETTINGS_TEMPLATE;
    } else {
      settingsMode = "custom";
      customSettingsInput = trimmedSettings;
    }
  }

  const isCustomSettingsPath = settingsMode === "custom";
  if (!isCustomSettingsPath && (!data.apiKey || !data.baseUrl)) {
    const missing = [];
    if (!data.apiKey) {
      missing.push("apiKey: apiKey 必填且不能为空");
    }
    if (!data.baseUrl) {
      missing.push("baseUrl: baseUrl 必填且不能为空");
    }
    const sourceLabel = loadedConfigPath ? ` (${loadedConfigPath})` : "";
    throw new Error(
      `配置校验失败${sourceLabel}: ${missing.join("; ")}。请在 Antigravity 插件配置中（Customizations > Installed > AGY CLI Worker）填写 API Key 和 Base URL，或提供 worker-env.json（若使用 magpie 等自定义 settings 托管认证，可先配置 Settings 文件路径）。`
    );
  }

  let resolvedSettingsPath = "";
  if (settingsMode === "none") {
    resolvedSettingsPath = "";
  } else if (settingsMode === "default") {
    const pluginDataDir = readEnvValue(env, "PLUGIN_DATA");
    const defaultSettingsPath = pluginDataDir
      ? path.join(expandPath(pluginDataDir, env), "byok-settings.json")
      : path.join(os.homedir(), ".gemini", "antigravity-cli", "byok-settings.json");

    if (!skipSettingsExistCheck && !fs.existsSync(defaultSettingsPath)) {
      fs.mkdirSync(path.dirname(defaultSettingsPath), { recursive: true });
      fs.writeFileSync(defaultSettingsPath, `${JSON.stringify({ modelProvider: "gemini" }, null, 2)}\n`, "utf8");
    }
    resolvedSettingsPath = defaultSettingsPath;
  } else {
    resolvedSettingsPath = expandPath(customSettingsInput, env);
    if (!skipSettingsExistCheck && !fs.existsSync(resolvedSettingsPath)) {
      throw new Error(
        `未找到 settingsPath 指定的文件: ${resolvedSettingsPath}。请确认该配置文件已存在（例如 magpie-settings.json），或修正配置中的 Settings 文件路径。`
      );
    }
  }

  return {
    configPath: loadedConfigPath,
    agyBin: data.agyBin,
    settingsPath: resolvedSettingsPath,
    apiKey: data.apiKey,
    baseUrl: data.baseUrl,
    defaultModel: data.defaultModel,
    defaultEffort: data.defaultEffort,
    defaultTimeoutMs: data.defaultTimeoutMs,
    autoApprovePermissions: data.autoApprovePermissions,
    extraArgs: data.extraArgs,
  };
}
