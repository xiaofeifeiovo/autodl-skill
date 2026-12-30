import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  assertNoSymlinksUnderBase,
  realUserHome,
  safeConfigDir,
  upstreamConfigDir,
} from "./auth.mjs";
import { SKILL_ROOT } from "./locate.mjs";

export const EXIT_CODE = {
  OK: 0,
  GENERIC: 1,
  USAGE: 2,
  AUTH: 3,
  NOT_FOUND: 4,
  GUARD_BLOCKED: 5,
  NO_STOCK: 6,
  TIMEOUT: 7,
  SSH: 8,
};

export const RETRY_CREATE_LIMITS = Object.freeze({
  defaultInterval: "15s",
  minIntervalSeconds: 10,
  maxIntervalSeconds: 300, // 5m
  defaultMaxWait: "10m",
  minMaxWaitSeconds: 10,
  maxMaxWaitSeconds: 1800, // 30m
  maxCandidates: 7,
});

/**
 * Offline Pro GPU catalog mirrored 1-to-1 from pinned `@minato-aqukin/autodl-cli@0.3.1`
 * (`src/core/catalog.ts`) so `retry-create` can validate & deduplicate candidates up front
 * without importing upstream at module load time (preserving `doctor` before `npm ci`).
 */
export const PRO_GPU_SPECS = Object.freeze([
  Object.freeze({
    id: "h800",
    displayName: "H800-80G",
    aliases: Object.freeze(["h800", "h800-80g"]),
  }),
  Object.freeze({
    id: "v-48g",
    displayName: "4090-48G",
    aliases: Object.freeze(["4090", "4090-48g", "v-48g"]),
  }),
  Object.freeze({
    id: "4090D",
    displayName: "4090D",
    aliases: Object.freeze(["4090d"]),
  }),
  Object.freeze({
    id: "v-48g-350w",
    displayName: "3090-48G",
    aliases: Object.freeze(["3090", "3090-48g", "v-48g-350w"]),
  }),
  Object.freeze({
    id: "pro6000-p",
    displayName: "PRO6000-96G",
    aliases: Object.freeze(["pro6000", "rtx-pro-6000", "pro6000-96g"]),
  }),
  Object.freeze({
    id: "v-32g-p",
    displayName: "4080(S)-32G",
    aliases: Object.freeze(["4080", "4080s", "4080-32g"]),
  }),
  Object.freeze({
    id: "5090-p",
    displayName: "5090-32G",
    aliases: Object.freeze(["5090", "5090-32g"]),
  }),
]);

export function resolveKnownGpuSpec(input) {
  if (typeof input !== "string") return undefined;
  const needle = input.trim().toLowerCase();
  if (!needle) return undefined;
  return PRO_GPU_SPECS.find(
    (spec) =>
      spec.id.toLowerCase() === needle ||
      spec.displayName.toLowerCase() === needle ||
      spec.aliases.some((alias) => alias.toLowerCase() === needle),
  );
}

const VALID_GPU_HINT_LIST = PRO_GPU_SPECS.map((s) => `${s.displayName}(${s.id})`).join("、");

export const OFFICIAL_BASE_URL = "https://api.autodl.com";

/** Hard upper ceilings even if ~/.config/autodl-safe/policy.json overrides defaults. */
const HARD_CEILINGS = {
  maxTtlSeconds: 24 * 3600,
  maxGpus: 4,
  maxDiskGb: 500,
  minBalanceYuanFloor: 1,
};

export const DEFAULT_POLICY = Object.freeze({
  defaultTtl: "2h",
  maxTtl: "4h",
  maxGpus: 1,
  maxDiskGb: 100,
  minBalanceYuan: 5,
  allowedGpus: null, // null = any Pro GPU spec; or non-empty array of normalized aliases/ids
  allowRelease: true, // conditional `rm` requiring prior `stop` + explicit confirm flags
  allowGitTokenForwarding: false,
});

const ALLOWED_POLICY_KEYS = new Set(Object.keys(DEFAULT_POLICY));

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/i;
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 };
const INT_PATTERN = /^\d+$/;
const NUMBER_PATTERN = /^\d+(?:\.\d+)?$/;
const ENV_PAIR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

const IS_CASE_INSENSITIVE_PLATFORM =
  process.platform === "darwin" || process.platform === "win32";

export class PolicyError extends Error {
  constructor(message, hint, { code = "GUARD_BLOCKED", exitCode = EXIT_CODE.GUARD_BLOCKED } = {}) {
    super(message);
    this.name = "PolicyError";
    this.code = code;
    this.hint = hint;
    this.exitCode = exitCode;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
    };
  }
}

export function parseDurationSeconds(input, { bareUnit = "m" } = {}) {
  if (typeof input !== "string" || !input.trim()) return null;
  const match = DURATION_PATTERN.exec(input.trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] ?? bareUnit).toLowerCase();
  const factor = UNIT_SECONDS[unit];
  if (!Number.isFinite(value) || !factor) return null;
  const seconds = Math.round(value * factor);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

export function policyFilePath(home) {
  return join(safeConfigDir(home), "policy.json");
}

/**
 * Load optional human-edited policy overrides from `~/.config/autodl-safe/policy.json`.
 *
 * Security invariants:
 * - Resolves against `os.userInfo().homedir` (never HOME or XDG_CONFIG_HOME).
 * - Refuses symlinks (file or parent directories) and group/world-writable policy files.
 * - Fails CLOSED on any unknown key, invalid type, out-of-range value, or empty allowedGpus.
 * - Automatically clamps `defaultTtl` down to `maxTtl` if `maxTtl` is lowered without
 *   setting `defaultTtl` explicitly (while rejecting explicit `defaultTtl > maxTtl`).
 */
export function loadPolicy(home) {
  const policy = { ...DEFAULT_POLICY };
  const baseHome = home ?? realUserHome();
  const file = policyFilePath(baseHome);

  try {
    assertNoSymlinksUnderBase(file, baseHome, { expectTargetFile: true });
  } catch (err) {
    throw new PolicyError(
      `安全策略文件路径异常：${err.message}`,
      "请确保 ~/.config/autodl-safe/policy.json 及其上级配置目录均不是符号链接。",
    );
  }

  let fd;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if (err?.code === "ENOENT") return policy;
    if (err?.code === "ELOOP") {
      throw new PolicyError(
        `安全策略文件 ${file} 不能是符号链接，已拒绝加载`,
        "请将其替换为普通文件并设置权限 600。",
      );
    }
    throw new PolicyError(
      `无法打开安全策略文件 ${file}：${err.message}`,
      "请检查文件权限后重试。",
    );
  }

  let content;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new PolicyError(
        `安全策略文件 ${file} 不能是非普通文件，已拒绝加载`,
        "请将其替换为普通文件并设置权限 600。",
      );
    }
    if (process.platform !== "win32" && (st.mode & 0o022) !== 0) {
      throw new PolicyError(
        `安全策略文件 ${file} 权限过宽（允许组或其他用户写入），已拒绝加载`,
        "请运行 chmod 600 或 chmod 644 收紧策略文件权限。",
      );
    }
    content = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  let raw;
  try {
    raw = JSON.parse(content);
  } catch (err) {
    throw new PolicyError(
      `安全策略文件 ${file} JSON 解析失败：${err.message}`,
      "修复 JSON 格式，或删除该文件恢复默认安全策略。",
    );
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyError(
      `安全策略文件 ${file} 顶层必须是 JSON 对象`,
      "修复 policy.json 格式，或删除该文件恢复默认安全策略。",
    );
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_POLICY_KEYS.has(key)) {
      throw new PolicyError(
        `安全策略文件 ${file} 包含未知或已移除的配置项 "${key}"`,
        `仅允许配置以下字段：${[...ALLOWED_POLICY_KEYS].join(", ")}。`,
      );
    }
  }

  if ("maxTtl" in raw) {
    if (typeof raw.maxTtl !== "string") {
      throw new PolicyError(
        `policy.json 中 maxTtl 必须是时长字符串（如 "4h"），收到 ${typeof raw.maxTtl}`,
        "请修正 policy.json 中的 maxTtl。",
      );
    }
    const sec = parseDurationSeconds(raw.maxTtl);
    if (!sec || sec > HARD_CEILINGS.maxTtlSeconds) {
      throw new PolicyError(
        `policy.json 中 maxTtl "${raw.maxTtl}" 无效或超过硬顶上限 24h`,
        "请将 maxTtl 设置为不超过 24h 的有效时长。",
      );
    }
    policy.maxTtl = raw.maxTtl.trim();
  }

  const maxTtlSec = parseDurationSeconds(policy.maxTtl);

  if ("defaultTtl" in raw) {
    if (typeof raw.defaultTtl !== "string") {
      throw new PolicyError(
        `policy.json 中 defaultTtl 必须是时长字符串（如 "2h"），收到 ${typeof raw.defaultTtl}`,
        "请修正 policy.json 中的 defaultTtl。",
      );
    }
    const defSec = parseDurationSeconds(raw.defaultTtl);
    if (!defSec || defSec > maxTtlSec) {
      throw new PolicyError(
        `policy.json 中 defaultTtl "${raw.defaultTtl}" 无效或大于 maxTtl (${policy.maxTtl})`,
        "请确保 defaultTtl 为有效时长且不超过 maxTtl。",
      );
    }
    policy.defaultTtl = raw.defaultTtl.trim();
  } else {
    // If maxTtl was tightened below the built-in defaultTtl (e.g. maxTtl: "1h"),
    // clamp defaultTtl so auto-injection never violates maxTtl.
    const defaultSec = parseDurationSeconds(policy.defaultTtl);
    if (defaultSec > maxTtlSec) {
      policy.defaultTtl = policy.maxTtl;
    }
  }

  if ("maxGpus" in raw) {
    if (!Number.isInteger(raw.maxGpus) || raw.maxGpus < 1 || raw.maxGpus > HARD_CEILINGS.maxGpus) {
      throw new PolicyError(
        `policy.json 中 maxGpus 必须是 1–${HARD_CEILINGS.maxGpus} 的整数，收到 ${JSON.stringify(raw.maxGpus)}`,
        `请将 maxGpus 设置在 1 到 ${HARD_CEILINGS.maxGpus} 之间。`,
      );
    }
    policy.maxGpus = raw.maxGpus;
  }

  if ("maxDiskGb" in raw) {
    if (
      !Number.isInteger(raw.maxDiskGb) ||
      raw.maxDiskGb < 0 ||
      raw.maxDiskGb > HARD_CEILINGS.maxDiskGb
    ) {
      throw new PolicyError(
        `policy.json 中 maxDiskGb 必须是 0–${HARD_CEILINGS.maxDiskGb} 的整数，收到 ${JSON.stringify(raw.maxDiskGb)}`,
        `请将 maxDiskGb 设置在 0 到 ${HARD_CEILINGS.maxDiskGb} 之间。`,
      );
    }
    policy.maxDiskGb = raw.maxDiskGb;
  }

  if ("minBalanceYuan" in raw) {
    if (
      typeof raw.minBalanceYuan !== "number" ||
      !Number.isFinite(raw.minBalanceYuan) ||
      raw.minBalanceYuan < HARD_CEILINGS.minBalanceYuanFloor
    ) {
      throw new PolicyError(
        `policy.json 中 minBalanceYuan 必须是 ≥ ${HARD_CEILINGS.minBalanceYuanFloor} 的有限数字，收到 ${JSON.stringify(raw.minBalanceYuan)}`,
        `请将 minBalanceYuan 设置为不少于 ¥${HARD_CEILINGS.minBalanceYuanFloor} 的数字。`,
      );
    }
    policy.minBalanceYuan = raw.minBalanceYuan;
  }

  if ("allowedGpus" in raw) {
    if (raw.allowedGpus === null) {
      policy.allowedGpus = null;
    } else if (Array.isArray(raw.allowedGpus)) {
      if (raw.allowedGpus.length === 0) {
        throw new PolicyError(
          `policy.json 中 allowedGpus 不能为空数组 []（如需不限制请设为 null）`,
          '请填入允许的 GPU 规格列表（如 ["4090", "4090d"]）或设为 null。',
        );
      }
      const normalized = [];
      for (const item of raw.allowedGpus) {
        if (typeof item !== "string" || !item.trim()) {
          throw new PolicyError(
            `policy.json 中 allowedGpus 每一项必须是非空字符串，收到 ${JSON.stringify(item)}`,
            '请修正 allowedGpus 数组内容（如 ["4090", "4090d"]）。',
          );
        }
        normalized.push(item.trim().toLowerCase());
      }
      policy.allowedGpus = normalized;
    } else {
      throw new PolicyError(
        `policy.json 中 allowedGpus 必须是字符串数组或 null，收到 ${typeof raw.allowedGpus}`,
        '请将 allowedGpus 设为 null 或字符串数组（如 ["4090"]）。',
      );
    }
  }

  if ("allowRelease" in raw) {
    if (typeof raw.allowRelease !== "boolean") {
      throw new PolicyError(
        `policy.json 中 allowRelease 必须是布尔值（true/false），收到 ${JSON.stringify(raw.allowRelease)}`,
        "请使用 JSON 布尔值 true 或 false，不要使用字符串。",
      );
    }
    policy.allowRelease = raw.allowRelease;
  }

  if ("allowGitTokenForwarding" in raw) {
    if (typeof raw.allowGitTokenForwarding !== "boolean") {
      throw new PolicyError(
        `policy.json 中 allowGitTokenForwarding 必须是布尔值（true/false），收到 ${JSON.stringify(raw.allowGitTokenForwarding)}`,
        "请使用 JSON 布尔值 true 或 false，不要使用字符串。",
      );
    }
    policy.allowGitTokenForwarding = raw.allowGitTokenForwarding;
  }

  return policy;
}

const TWO_LEVEL_GROUPS = new Set(["guard", "image", "files", "queue"]);

const BLOCKED_EXPLANATIONS = {
  "files rm": {
    msg: "安全护栏已拦截 `files rm`：远程递归删除不可恢复。",
    hint: "如确需清理远端文件，必须先征得用户明确同意后由人工处理。",
  },
  "guard cancel": {
    msg: "安全护栏已拦截 `guard cancel`：禁止取消定时自动关机（TTL）。",
    hint: "如需延长运行时长，请使用 `guard ttl <id> <时长>` 重新设置（不超过最大 TTL 上限）。",
  },
  pull: {
    msg: "安全护栏已拦截 `pull`：上游 `pull` 实现缺少 SFTP 远端文件名路径穿越（safeName）校验，不可信远端目录可能覆盖本机任意文件。",
    hint: "请改用带安全文件名校验与 SHA-256 校验的传输队列：`queue add <id> <remote> <local> --download --checksum --wait --json`。",
  },
  ssh: {
    msg: "安全护栏已拦截交互式 `ssh`（且 `--print` 会输出明文密码）。",
    hint: "Agent 执行命令请使用 `exec <id> <command>`；人类需要交互终端请直接在本地终端使用原始 `autodl ssh`。",
  },
  tui: {
    msg: "安全护栏已拦截交互式 `tui`。",
    hint: "请使用非交互子命令（如 `ls --json`、`account --json`、`stock --json`）。",
  },
  mcp: {
    msg: "安全护栏已拦截 `mcp`：本工具面向 CLI + Skill 模式，不启动 MCP Server。",
    hint: "直接调用 `autodl-safe` 子命令并搭配 `--json` 使用即可。",
  },
  login: {
    msg: "安全护栏已拦截 `login`：不允许通过 Agent 写入明文配置文件。",
    hint: "请由人类在本地终端运行 `node scripts/autodl-safe.mjs auth set` 将 Token 存入 macOS Keychain（或 0600 隔离文件）。",
  },
  logout: {
    msg: "安全护栏已拦截 `logout`。",
    hint: "请由人类在本地终端运行 `node scripts/autodl-safe.mjs auth clear` 清除凭证。",
  },
};

const GLOBAL_OPTIONS = {
  "--json": { type: "boolean" },
  "--verbose": { type: "boolean" },
  "--no-color": { type: "boolean" },
  "--lang": { type: "enum", values: ["zh", "en"] },
  "--help": { type: "help" },
  "-h": { type: "help", canonical: "--help" },
  "--token": {
    type: "blocked",
    msg: "安全护栏已拦截 `--token`：禁止通过命令行参数传递 Token。",
    hint: "请由人工运行 `node scripts/autodl-safe.mjs auth set` 将 Token 存入 Keychain / 0600 文件。",
  },
  "--base-url": {
    type: "blocked",
    msg: "安全护栏已拦截 `--base-url`：禁止动态覆盖 API 地址，以防止 Token 外泄。",
    hint: `本封装已将 API 地址固定为官方 ${OFFICIAL_BASE_URL}。`,
  },
  "--no-sweep": {
    type: "blocked",
    msg: "安全护栏已拦截 `--no-sweep`：禁止跳过超时实例清理检查。",
    hint: "移除 `--no-sweep` 后重试。",
  },
};

const BLOCKED_START_OPT = (cmdName) => ({
  type: "blocked",
  msg: `安全护栏已拦截 \`${cmdName} --start\`：该参数开机不会自动设置 TTL 定时关机。`,
  hint: "请先征得用户确认后执行 `start <id> --ttl 2h --wait --confirm-billing --json` 安全开机，再执行当前命令。",
});

const BLOCKED_RUN_PULL_OPT = {
  type: "blocked",
  msg: "安全护栏已拦截 `run --pull` / `--pull-to`：上游 `run --pull` 复用缺少 SFTP 文件名路径穿越校验的 `pull` 实现。",
  hint: "如需回传产物，请使用 `run ... --on-finish keep --ttl 2h --confirm-billing --json`，任务完成后用 `queue add <id> <remote> ./outputs --download --checksum --wait --json` 安全下载并核验，再执行 `stop <id> --json` 并用 `ls --json` 确认 shutdown。",
};

/**
 * Strict per-command schema matching `@minato-aqukin/autodl-cli@0.3.1` verbatim.
 * Raw arguments are NEVER forwarded; `evaluatePolicy` parses against this schema
 * and reconstructs a canonical argv array with `--opt=val` and `--` before positionals.
 */
const COMMAND_SCHEMAS = {
  account: { minPos: 0, maxPos: 0, options: {} },
  balance: { minPos: 0, maxPos: 0, options: {} },
  whoami: { minPos: 0, maxPos: 0, options: {} },
  gpus: { minPos: 0, maxPos: 0, options: {} },
  regions: { minPos: 0, maxPos: 0, options: {} },
  images: {
    minPos: 0,
    maxPos: 0,
    options: {
      "--base": { type: "boolean" },
      "--page": { type: "int", min: 1 },
      "--page-size": { type: "int", min: 1 },
    },
  },
  stock: {
    minPos: 0,
    maxPos: 0,
    options: {
      "--gpu": { type: "string" },
      "--region": { type: "string", variadic: true },
      "--all": { type: "boolean" },
    },
  },
  ls: {
    minPos: 0,
    maxPos: 0,
    options: {
      "--status": { type: "string" },
    },
  },
  list: {
    minPos: 0,
    maxPos: 0,
    options: {
      "--status": { type: "string" },
    },
  },
  info: {
    minPos: 1,
    maxPos: 1,
    firstPosIsId: true,
    options: {
      "--show-password": {
        type: "blocked",
        msg: "安全护栏已拦截 `info --show-password`：禁止向 Agent 输出实例 root 密码与 Jupyter Token 明文。",
        hint: "移除 `--show-password` 即可查看脱敏后的实例详情。",
      },
    },
  },
  create: {
    minPos: 0,
    maxPos: 0,
    billing: true,
    requireGpu: true,
    options: {
      "--confirm-billing": { type: "boolean", wrapperOnly: true },
      "--gpu": { type: "string" },
      "--num": { type: "int" },
      "--image": { type: "string" },
      "--cuda": { type: "string" },
      "--region": { type: "string", variadic: true },
      "--disk": { type: "int" },
      "--name": { type: "string" },
      "--ttl": { type: "duration" },
      "--start-command": { type: "string" },
      "--min-balance": { type: "number" },
      "--wait": { type: "boolean" },
      "--no-stock-check": { type: "boolean" },
    },
  },
  "retry-create": {
    minPos: 0,
    maxPos: 0,
    builtin: true,
    billing: true,
    options: {
      "--confirm-billing": { type: "boolean", wrapperOnly: true },
      "--gpu": { type: "string", conflictsWith: "--gpu-candidates" },
      "--gpu-candidates": { type: "string", conflictsWith: "--gpu" },
      "--interval": { type: "duration" },
      "--max-wait": { type: "duration" },
      "--num": { type: "int" },
      "--image": { type: "string" },
      "--cuda": { type: "string" },
      "--region": { type: "string", variadic: true },
      "--disk": { type: "int" },
      "--name": { type: "string" },
      "--ttl": { type: "duration" },
      "--start-command": { type: "string" },
      "--min-balance": { type: "number" },
      "--wait": { type: "boolean" },
      "--no-stock-check": { type: "boolean" },
    },
  },
  start: {
    minPos: 1,
    maxPos: 1,
    firstPosIsId: true,
    billing: true,
    options: {
      "--confirm-billing": { type: "boolean", wrapperOnly: true },
      "--ttl": { type: "duration" },
      "--start-command": { type: "string" },
      "--wait": { type: "boolean" },
    },
  },
  stop: {
    minPos: 1,
    maxPos: 1,
    firstPosIsId: true,
    options: {},
  },
  rm: {
    minPos: 1,
    maxPos: 1,
    firstPosIsId: true,
    options: {
      "--confirm-downloaded": { type: "boolean", wrapperOnly: true },
      "--confirm-no-reuse": { type: "boolean", wrapperOnly: true },
      "--yes": { type: "boolean" },
      "-y": { type: "boolean", canonical: "--yes" },
      "--force": {
        type: "blocked",
        msg: "安全护栏已拦截 `rm --force`：禁止跳过关机步骤强行释放实例。",
        hint: "请先执行 `stop <id> --json` 并通过 `ls --json` 确认状态已变为 shutdown，再执行带安全确认参数的 `rm`。",
      },
    },
  },
  release: {
    minPos: 1,
    maxPos: 1,
    firstPosIsId: true,
    options: {
      "--confirm-downloaded": { type: "boolean", wrapperOnly: true },
      "--confirm-no-reuse": { type: "boolean", wrapperOnly: true },
      "--yes": { type: "boolean" },
      "-y": { type: "boolean", canonical: "--yes" },
      "--force": {
        type: "blocked",
        msg: "安全护栏已拦截 `release --force`：禁止跳过关机步骤强行释放实例。",
        hint: "请先执行 `stop <id> --json` 并通过 `ls --json` 确认状态已变为 shutdown，再执行带安全确认参数的 `release`。",
      },
    },
  },
  exec: {
    minPos: 2,
    maxPos: Number.POSITIVE_INFINITY,
    firstPosIsId: true,
    options: {
      "--start": BLOCKED_START_OPT("exec"),
      "--cwd": { type: "string" },
      "--timeout": { type: "duration" },
      "--env": { type: "env", variadic: true },
      "--pty": { type: "boolean" },
    },
  },
  push: {
    minPos: 2,
    maxPos: 3,
    firstPosIsId: true,
    options: {
      "--start": BLOCKED_START_OPT("push"),
      "--ignore": { type: "string", variadic: true },
    },
  },
  run: {
    minPos: 1,
    maxPos: Number.POSITIVE_INFINITY,
    billing: true,
    requireGpu: true,
    options: {
      "--confirm-billing": { type: "boolean", wrapperOnly: true },
      "--gpu": { type: "string" },
      "--num": { type: "int" },
      "--image": { type: "string" },
      "--cuda": { type: "string" },
      "--region": { type: "string", variadic: true },
      "--disk": { type: "int" },
      "--name": { type: "string" },
      "--ttl": { type: "duration" },
      "--sync": { type: "string" },
      "--workdir": { type: "string" },
      "--pull": BLOCKED_RUN_PULL_OPT,
      "--pull-to": BLOCKED_RUN_PULL_OPT,
      "--on-finish": { type: "onFinish" },
      "--timeout": { type: "duration" },
      "--min-balance": { type: "number" },
      "--env": { type: "env", variadic: true },
    },
  },
  deploy: {
    minPos: 1,
    maxPos: 1,
    billing: true,
    options: {
      "--confirm-billing": { type: "boolean", wrapperOnly: true },
      "--gpu": { type: "string" },
      "--instance": { type: "string" },
      "--branch": { type: "string" },
      "--dir": { type: "string" },
      "--setup": { type: "string", conflictsWith: "--no-setup" },
      "--no-setup": { type: "boolean", conflictsWith: "--setup" },
      "--start": { type: "string" },
      "--detach": { type: "boolean" },
      "--git-token": {
        type: "blocked",
        msg: "安全护栏已拦截 `--git-token`：禁止在命令行参数传递 Git 凭证（且失败时可能残留于远端 .git/config）。",
        hint: "部署私有仓库请由人工单独操作，或在本地同步代码后改用 `run --sync` / `push`。",
      },
      "--no-accel": { type: "boolean" },
      "--num": { type: "int" },
      "--image": { type: "string" },
      "--region": { type: "string", variadic: true },
      "--disk": { type: "int" },
      "--name": { type: "string" },
      "--ttl": { type: "duration" },
      "--on-finish": { type: "onFinish" },
      "--timeout": { type: "duration" },
      "--min-balance": { type: "number" },
      "--no-stock-check": { type: "boolean" },
      "--env": { type: "env", variadic: true },
    },
  },
  "guard ttl": {
    minPos: 2,
    maxPos: 2,
    firstPosIsId: true,
    options: {},
  },
  "guard idle": {
    minPos: 1,
    maxPos: 1,
    firstPosIsId: true,
    options: {
      "--threshold": { type: "number", min: 0 },
      "--samples": { type: "int", min: 1 },
      "--interval": { type: "duration" },
      "--dry-run": { type: "boolean" },
    },
  },
  "guard list": { minPos: 0, maxPos: 0, options: {} },
  "guard sweep": { minPos: 0, maxPos: 0, options: {} },
  "image save": {
    minPos: 2,
    maxPos: 2,
    firstPosIsId: true,
    options: {},
  },
  "files ls": {
    minPos: 1,
    maxPos: 2,
    firstPosIsId: true,
    options: {
      "--start": BLOCKED_START_OPT("files ls"),
    },
  },
  "files mkdir": {
    minPos: 2,
    maxPos: 2,
    firstPosIsId: true,
    options: {
      "--start": BLOCKED_START_OPT("files mkdir"),
    },
  },
  "files mv": {
    minPos: 3,
    maxPos: 3,
    firstPosIsId: true,
    options: {
      "--start": BLOCKED_START_OPT("files mv"),
    },
  },
  "queue add": {
    minPos: 3,
    maxPos: 3,
    firstPosIsId: true,
    options: {
      "--download": { type: "boolean" },
      "--sync": { type: "boolean" },
      "--checksum": { type: "boolean" },
      "--wait": { type: "boolean" },
    },
  },
  "queue ls": { minPos: 0, maxPos: 0, options: {} },
  "queue resume": {
    minPos: 1,
    maxPos: 1,
    firstPosIsId: true,
    options: {},
  },
  "queue cancel": {
    minPos: 1,
    maxPos: 1,
    firstPosIsId: true,
    options: {},
  },
  "queue resolve": {
    minPos: 2,
    maxPos: 2,
    firstPosIsId: true,
    options: {
      "--all": { type: "boolean" },
    },
  },
};

/** Commands that can run without resolving an AutoDL API token. */
const TOKEN_OPTIONAL_COMMANDS = new Set(["gpus", "regions", "guard list"]);

function normalizeComparePath(p) {
  let out = resolve(p);
  if (out.length > 1 && out.endsWith(sep)) {
    out = out.slice(0, -1);
  }
  return IS_CASE_INSENSITIVE_PLATFORM ? out.toLowerCase() : out;
}

function isSameOrInsidePath(childPath, parentPath) {
  const c = normalizeComparePath(childPath);
  const p = normalizeComparePath(parentPath);
  if (p === sep) return true;
  return c === p || c.startsWith(`${p}${sep}`);
}

function isStrictAncestorPath(ancestorPath, descendantPath) {
  const a = normalizeComparePath(ancestorPath);
  const d = normalizeComparePath(descendantPath);
  if (a === d) return false;
  if (a === sep) return true;
  return d.startsWith(`${a}${sep}`);
}

/**
 * Returns true if `candidateCanonical` is any dot-entry directly under `homeCanonical`
 * (e.g., `~/.ssh`, `~/.zshenv`, `~/.config/...`, `~/.kaggle`, `~/.wandb`, `~/.cargo/...`).
 */
function isHomeDotEntry(candidateCanonical, homeCanonical) {
  const candNorm = normalizeComparePath(candidateCanonical);
  const homeNorm = normalizeComparePath(homeCanonical);
  const prefix = homeNorm === sep ? sep : `${homeNorm}${sep}`;
  if (!candNorm.startsWith(prefix)) return false;
  const rest = candNorm.slice(prefix.length);
  const firstSegment = rest.split(sep)[0];
  return Boolean(firstSegment && firstSegment.startsWith("."));
}

/**
 * Resolve a local path to its canonical real path, following BOTH existing AND
 * dangling symlinks (up to 40 hops) so `./data -> ~/.ssh/newfile` cannot evade
 * sensitive directory checks.
 */
export function resolveCanonicalPath(targetPath, depth = 0) {
  if (depth > 40) {
    throw new PolicyError(
      `安全护栏已拦截过深或循环符号链接路径：${targetPath}`,
      "请使用不带循环符号链接的常规路径。",
    );
  }

  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
      throw new PolicyError(
        `安全护栏无法解析本地路径 ${abs}：${err.message}`,
        "请检查路径权限或符号链接状态后重试。",
      );
    }
  }

  // Walk upward to locate either a dangling symlink or the nearest existing ancestor.
  const tail = [];
  let cursor = abs;
  while (true) {
    let lst;
    try {
      lst = lstatSync(cursor);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        throw new PolicyError(
          `安全护栏无法检查本地路径 ${cursor}：${err.message}`,
          "请检查路径权限后重试。",
        );
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return tail.length > 0 ? join(cursor, ...tail.reverse()) : cursor;
      }
      tail.push(basename(cursor));
      cursor = parent;
      continue;
    }

    if (lst.isSymbolicLink()) {
      const linkTarget = readlinkSync(cursor);
      const redirected = resolve(dirname(cursor), linkTarget);
      const combined = tail.length > 0 ? join(redirected, ...tail.reverse()) : redirected;
      return resolveCanonicalPath(combined, depth + 1);
    }

    // `cursor` exists and is not a symlink — resolve its real path and re-append tail.
    const realBase = realpathSync(cursor);
    return tail.length > 0 ? join(realBase, ...tail.reverse()) : realBase;
  }
}

function tryStatDevIno(p) {
  try {
    const st = statSync(p, { bigint: true });
    return { dev: st.dev, ino: st.ino, isDirectory: st.isDirectory(), isFile: st.isFile() };
  } catch {
    return null;
  }
}

function ancestorDevInos(p) {
  const result = [];
  let cursor = resolve(p);
  while (true) {
    const info = tryStatDevIno(cursor);
    if (info) result.push(info);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return result;
}

function expandTildePath(rawPath, home) {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || (process.platform === "win32" && rawPath.startsWith("~\\"))) {
    return join(home, rawPath.slice(2));
  }
  if (rawPath.startsWith("~")) {
    throw new PolicyError(
      `安全护栏已拦截跨用户主目录路径：${rawPath}`,
      "请使用当前项目目录内的相对或绝对路径。",
    );
  }
  return rawPath;
}

/**
 * Explicit safe workspace subtrees under dot-directories (e.g., T3 Code / Codex worktrees).
 * Only strict children inside these directories are exempted from the blanket `~/.*` block,
 * and only when none of the parent components are symlinks. Sibling secrets like
 * `~/.t3/userdata`, `~/.codex/auth.json`, `~/.codex/config.toml` remain blocked.
 */
const ALLOWED_WORKTREE_PARENTS = new Map([
  [".t3", new Set(["worktrees", "scratch"])],
  [".codex", new Set(["worktrees"])],
]);

function isSafeNonSymlinkDir(dirPath) {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isInsideAllowedWorktreeRoot(candidateCanonical, homeCanonical) {
  for (const [dotDir, subDirs] of ALLOWED_WORKTREE_PARENTS) {
    const dotPath = join(homeCanonical, dotDir);
    if (!isSafeNonSymlinkDir(dotPath)) continue;
    for (const sub of subDirs) {
      const subPath = join(dotPath, sub);
      if (!isSafeNonSymlinkDir(subPath)) continue;
      if (isStrictAncestorPath(resolveCanonicalPath(subPath), candidateCanonical)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Credential/config dot-directories scanned recursively (up to depth 4) for GNU Stow
 * symlinks (e.g. `~/.ssh/id_ed25519 -> ~/dotfiles/ssh/id_ed25519`, `~/.config/gh -> ~/dotfiles/gh`)
 * and hardlinks to nested credential files (including `~/.config/gcloud/legacy_credentials/<acct>/adc.json`).
 *
 * Non-credential dot-directories such as `~/.local/bin` and agent skill registries
 * (`~/.cursor/skills`, `~/.codex/skills`, `~/.claude/skills`, etc.) are deliberately NOT
 * reverse-followed into user workspaces, while direct access to `~/.*` remains blocked.
 */
const CREDENTIAL_NESTED_DOT_DIRS = new Set([
  ".ssh",
  ".config",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".cargo",
  ".azure",
  ".kaggle",
  ".wandb",
  ".huggingface",
  ".npm",
  ".git",
  ".1password",
  ".password-store",
]);

const PRIORITY_DOT_DIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".cargo",
  ".azure",
  ".kaggle",
  ".wandb",
  ".huggingface",
  ".cache",
  ".npm",
  ".git",
  ".1password",
  ".password-store",
  // Scan `.config` last (and give every top-level dot-dir its own independent budget)
  // so large subtrees inside `~/.config` can never starve `.aws`, `.kube`, or `.cache/huggingface`.
  ".config",
];

const PRIORITY_CONFIG_SUBDIRS = new Set([
  "gcloud",
  "gh",
  "git",
  "op",
  "rclone",
  "autodl-safe",
  "autodl-cli",
  "fish",
  "hub",
  "helm",
  "pip",
  "uv",
  "huggingface",
  "wandb",
  "kaggle",
]);

const SKIP_NESTED_SUBDIRS = new Map([
  [".npm", new Set(["_cacache", "_logs", "_npx"])],
  [".kube", new Set(["cache", "http-cache"])],
  [".cache", new Set(["hub", "datasets", "xet", "modules"])],
  [
    ".config",
    new Set([
      "Code",
      "Cursor",
      "chromium",
      "google-chrome",
      "BraveSoftware",
      "Electron",
      "discord",
      "Slack",
      "obsidian",
      // Non-credential symlink registries inside `~/.config` that link to user projects/units.
      "yarn",
      "systemd",
    ]),
  ],
]);

/** High-value credential filenames always visited before bulk files or subdirectories. */
const PRIORITY_CREDENTIAL_FILENAMES = new Set([
  "credentials",
  "credentials.json",
  ".credentials.json",
  "credentials.toml",
  "credentials.db",
  "config",
  "config.json",
  "config.toml",
  "token",
  "stored_tokens",
  "adc.json",
  "application_default_credentials.json",
  "hosts.yml",
  "auth.json",
  "oauth_creds.json",
  "mcp.json",
  "mcp_config.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "netrc",
  ".netrc",
  ".env",
]);

/** Non-secret prompt documents (`*.md`) symlinked into agent dot-dirs (e.g. `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`). */
const AGENT_PROMPT_DOC_PATTERN = /\.md$/i;

/** Subdirectory names inside `~/.config/<app>/` that are agent skill symlink registries, not credentials. */
const SKIP_CONFIG_DEPTH2_SUBDIRS = new Set(["skills"]);

/** Narrow credential subtrees inside otherwise non-credential dot-directories. */
const NESTED_CREDENTIAL_SUBPATHS = new Map([[".cache", ["huggingface"]]]);

/** Agent dot-directories where top-level credential files (both hardlinks and file symlinks) are protected. */
const AGENT_TOPLEVEL_CREDENTIAL_DIRS = new Set([
  ".claude",
  ".codex",
  ".gemini",
  ".cursor",
  ".t3",
]);

const AGENT_SKIP_TOPLEVEL_DIRS = new Set(["skills", "extensions", "plugins", "bin", "worktrees", "scratch"]);

const NESTED_SCAN_MAX_DEPTH = 4;
const NESTED_SCAN_PER_DIR_LIMIT = 500;
const NESTED_SCAN_PER_TOP_DIR_LIMIT = 2_000;
const NESTED_SCAN_PER_CONFIG_SUBDIR_LIMIT = 500;

/**
 * Enumerate real `~/.*` entries in `homeCanonical` and resolve each one so that
 * symlinked dotfiles (e.g., `~/.aws -> ~/dotfiles/aws`, `~/.zshrc -> ~/dotfiles/zshrc`),
 * nested stow symlinks in credential dirs (e.g., `~/.ssh/id_ed25519 -> ~/dotfiles/ssh/id_ed25519`,
 * `~/.config/gh -> ~/dotfiles/gh`), and hardlinked credentials (up to depth 4 inside
 * credential dirs such as `~/.config/gcloud/legacy_credentials/<acct>/adc.json`) are
 * protected by canonical path, ancestor (`~/dotfiles`), and `(dev, ino)` checks.
 */
function collectHomeDotSensitiveRoots(homeCanonical) {
  const roots = [];
  let entries;
  try {
    entries = readdirSync(homeCanonical, { withFileTypes: true });
  } catch {
    return roots;
  }

  const addIfSpecific = (p) => {
    let canonical;
    try {
      canonical = resolveCanonicalPath(p);
    } catch {
      return null;
    }
    // Never add `/`, `~`, or an ancestor of `~` (e.g., from a bizarre `~/.loop -> ~` link).
    if (isSameOrInsidePath(homeCanonical, canonical)) return null;
    roots.push(canonical);
    return canonical;
  };

  const dotEntries = entries.filter(
    (entry) => entry.name.startsWith(".") && entry.name !== "." && entry.name !== "..",
  );

  // Order high-value credential/config dot-directories first so bounded scan budget always covers them.
  const priorityIndex = new Map(PRIORITY_DOT_DIRS.map((name, idx) => [name, idx]));
  dotEntries.sort((a, b) => {
    const pa = priorityIndex.has(a.name) ? priorityIndex.get(a.name) : Number.MAX_SAFE_INTEGER;
    const pb = priorityIndex.has(b.name) ? priorityIndex.get(b.name) : Number.MAX_SAFE_INTEGER;
    return pa - pb || a.name.localeCompare(b.name);
  });

  const visitedDirInos = new Set();

  const markVisitedDir = (dirPath) => {
    const info = tryStatDevIno(dirPath);
    if (!info || !info.isDirectory) return false;
    const key = `${info.dev}:${info.ino}`;
    if (visitedDirInos.has(key)) return false;
    visitedDirInos.add(key);
    return true;
  };

  const scanNestedDotDir = (dirPath, topDotName, depth, skipSubs, budget) => {
    if (depth > NESTED_SCAN_MAX_DEPTH || budget.remaining <= 0) return;
    let dirCanonical;
    try {
      dirCanonical = resolveCanonicalPath(dirPath);
    } catch {
      return;
    }
    if (isSameOrInsidePath(homeCanonical, dirCanonical)) return;
    if (!markVisitedDir(dirCanonical)) return;

    let children;
    try {
      children = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    // Always visit priority credential files, symlinks, and priority `~/.config` subdirs
    // BEFORE bulk regular files or arbitrary subdirectories (so 2,000 filler files in `~/.aws`,
    // 500+ stray files in `~/.config`, or large caches in `~/.kube/cache` / `~/.cache/huggingface/hub`
    // can never exhaust the scan budget before credentials are reached!).
    const entryRank = (entry) => {
      if (!entry.isDirectory()) {
        if (PRIORITY_CREDENTIAL_FILENAMES.has(entry.name.toLowerCase())) return 0;
        if (entry.isSymbolicLink()) return 1;
        return 3;
      }
      if (depth === 1 && topDotName === ".config" && PRIORITY_CONFIG_SUBDIRS.has(entry.name)) {
        return 2;
      }
      return 4;
    };
    children.sort((a, b) => entryRank(a) - entryRank(b) || a.name.localeCompare(b.name));

    const limit = Math.min(children.length, NESTED_SCAN_PER_DIR_LIMIT);
    for (let i = 0; i < limit; i++) {
      if (budget.remaining <= 0) break;
      const child = children[i];
      if (child.name === "." || child.name === "..") continue;
      if (depth === 1 && skipSubs?.has(child.name)) continue;
      if (depth === 2 && topDotName === ".config" && SKIP_CONFIG_DEPTH2_SUBDIRS.has(child.name)) {
        continue;
      }

      const childPath = join(dirPath, child.name);
      budget.remaining--;

      // Give each depth-1 subdirectory inside `~/.config` its own capped sub-budget so
      // a single noisy app dir (e.g. 4,500 files under `~/.config/noisy`) can never
      // starve sibling credential dirs like `~/.config/gcloud` or `~/.config/gh`.
      const childBudget =
        depth === 1 && topDotName === ".config"
          ? { remaining: NESTED_SCAN_PER_CONFIG_SUBDIR_LIMIT }
          : budget;

      if (child.isSymbolicLink()) {
        // Protect stow / dotfile symlink targets inside credential/config dirs (and their ancestors).
        const targetCanon = addIfSpecific(childPath);
        if (depth < NESTED_SCAN_MAX_DEPTH && targetCanon) {
          const targetStat = tryStatDevIno(targetCanon);
          if (targetStat?.isDirectory) {
            scanNestedDotDir(targetCanon, topDotName, depth + 1, null, childBudget);
          }
        }
        continue;
      }

      if (child.isDirectory()) {
        if (depth < NESTED_SCAN_MAX_DEPTH) {
          scanNestedDotDir(childPath, topDotName, depth + 1, null, childBudget);
        }
        continue;
      }

      if (child.isFile()) {
        // Protect nested regular files that have hardlinks (`nlink > 1`) pointing in from outside `~/.*`.
        try {
          const lst = lstatSync(childPath);
          if (lst.nlink > 1) {
            addIfSpecific(childPath);
          }
        } catch {
          // Ignore unreadable/vanished entries.
        }
      }
    }
  };

  /**
   * Inside agent dot-directories (`.claude`, `.gemini`, `.cursor`, etc.), protect both
   * top-level hardlinked files AND top-level symlinked credential files (e.g.,
   * `~/.claude/.credentials.json -> ~/dotfiles/claude-creds.json`,
   * `~/.gemini/oauth_creds.json -> ~/dotfiles/gemini-oauth.json`,
   * `~/.cursor/mcp.json -> ~/dotfiles/cursor-mcp.json`), without reverse-blocking
   * directory symlinks under `skills/`, `plugins/`, or `extensions/`.
   */
  const scanTopLevelAgentCredentials = (dirPath, allowedSubs = null) => {
    let subEntries;
    try {
      subEntries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const sub of subEntries) {
      if (allowedSubs?.has(sub.name) && !sub.isSymbolicLink() && sub.isDirectory()) continue;
      if (AGENT_SKIP_TOPLEVEL_DIRS.has(sub.name)) continue;
      const subPath = join(dirPath, sub.name);
      if (sub.isFile()) {
        try {
          if (lstatSync(subPath).nlink > 1) {
            addIfSpecific(subPath);
          }
        } catch {
          // Ignore unreadable/vanished entries.
        }
      } else if (sub.isSymbolicLink()) {
        // Deny by default for all top-level file symlinks (including `settings.json`, `config.json`,
        // `.credentials.json`, `oauth_creds.json`, `mcp.json`, `auth.json`), skipping ONLY markdown
        // prompt documents (`*.md`, e.g. `~/.claude/CLAUDE.md -> ~/proj/CLAUDE.md`).
        if (AGENT_PROMPT_DOC_PATTERN.test(sub.name)) continue;
        const st = tryStatDevIno(subPath);
        if (!st || !st.isDirectory) {
          addIfSpecific(subPath);
        }
      }
    }
  };

  for (const entry of dotEntries) {
    const full = join(homeCanonical, entry.name);
    const allowedSubs = ALLOWED_WORKTREE_PARENTS.get(entry.name);

    if (allowedSubs && !entry.isSymbolicLink() && entry.isDirectory()) {
      // Protect every sibling inside `.t3` / `.codex` except the explicitly allowed worktree roots
      // without reverse-following nested skill/plugin symlinks into user workspaces.
      let subEntries = [];
      try {
        subEntries = readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        if (allowedSubs.has(sub.name) && !sub.isSymbolicLink() && sub.isDirectory()) continue;
        // Skip non-secret markdown prompt symlinks (e.g. `~/.codex/AGENTS.md -> ~/proj/AGENTS.md`)
        // while keeping direct access to `~/.codex/AGENTS.md` blocked via `isHomeDotEntry`.
        if (sub.isSymbolicLink() && AGENT_PROMPT_DOC_PATTERN.test(sub.name)) {
          const st = tryStatDevIno(join(full, sub.name));
          if (!st || !st.isDirectory) continue;
        }
        addIfSpecific(join(full, sub.name));
      }
      continue;
    }

    const topCanon = addIfSpecific(full);
    if (!topCanon) continue;

    if (
      CREDENTIAL_NESTED_DOT_DIRS.has(entry.name) &&
      (entry.isDirectory() || (entry.isSymbolicLink() && tryStatDevIno(topCanon)?.isDirectory))
    ) {
      // Each top-level credential dir gets its own independent scan budget.
      const topBudget = { remaining: NESTED_SCAN_PER_TOP_DIR_LIMIT };
      scanNestedDotDir(topCanon, entry.name, 1, SKIP_NESTED_SUBDIRS.get(entry.name) ?? null, topBudget);
      continue;
    }

    const narrowSubpaths = NESTED_CREDENTIAL_SUBPATHS.get(entry.name);
    if (narrowSubpaths) {
      for (const subName of narrowSubpaths) {
        const subPath = join(topCanon, subName);
        if (tryStatDevIno(subPath)?.isDirectory) {
          const subBudget = { remaining: NESTED_SCAN_PER_TOP_DIR_LIMIT };
          scanNestedDotDir(subPath, entry.name, 1, SKIP_NESTED_SUBDIRS.get(entry.name) ?? null, subBudget);
        }
      }
      continue;
    }

    if (AGENT_TOPLEVEL_CREDENTIAL_DIRS.has(entry.name) && !entry.isSymbolicLink() && entry.isDirectory()) {
      scanTopLevelAgentCredentials(topCanon, allowedSubs);
    }
  }

  return roots;
}

/**
 * Validate a local path for upload or download against:
 * - Any dot-entry directly under home (`~/.*`, checked on BOTH raw resolved path and
 *   canonical path, plus resolved targets of actual `~/.*` entries for symlinked dotfiles
 *   and hardlinks), with explicit narrow exceptions for `~/.t3/worktrees/*`,
 *   `~/.t3/scratch/*`, and `~/.codex/worktrees/*`
 * - All of `~/Library` (Keychains, LaunchAgents, Application Support, Messages, etc.)
 * - System roots (`/etc`, `/System`, `/usr`, `/bin`, `/sbin`, `/Library`) and `SKILL_ROOT`
 * - Existing/dangling symlinks, case-insensitive variants, and `(dev, ino)` aliases
 * - For downloads: safe current working directory containment and non-file target
 *
 * Returns `targetRawResolved` (expanded & resolved absolute path, preserving symlink
 * basename) so callers forward the EXACT path that was validated to upstream.
 */
export function assertSafeLocalPath(
  rawPath,
  { direction, home = realUserHome(), cwd = process.cwd(), skillRoot = SKILL_ROOT } = {},
) {
  if (!rawPath || typeof rawPath !== "string") return rawPath;

  const expanded = expandTildePath(rawPath, home);
  const homeCanonical = resolveCanonicalPath(home);
  const cwdCanonical = resolveCanonicalPath(cwd);
  const targetRawResolved = resolve(cwd, expanded);
  const targetCanonical = resolveCanonicalPath(targetRawResolved);
  const skillRootCanonical = resolveCanonicalPath(skillRoot);

  const sensitiveRoots = [
    join(homeCanonical, ".config"),
    join(homeCanonical, ".ssh"),
    join(homeCanonical, "Library"),
    ...collectHomeDotSensitiveRoots(homeCanonical),
    skillRootCanonical,
    "/etc",
    "/private/etc",
    "/System",
    "/usr",
    "/bin",
    "/sbin",
    "/Library",
  ];

  const checkNotRootOrHome = (candidate, label) => {
    const norm = normalizeComparePath(candidate);
    if (norm === normalizeComparePath(sep) || norm === normalizeComparePath(homeCanonical)) {
      throw new PolicyError(
        `安全护栏已拦截${label}根目录或整个主目录：${candidate}`,
        "请指定具体的项目子目录或文件路径。",
      );
    }
  };

  checkNotRootOrHome(targetCanonical, direction === "upload" ? "上传" : "下载到");

  // Deny any dot-entry directly under home (`~/.*`) on BOTH raw resolved path (catches
  // symlinked dotfiles like `~/.aws -> ~/dotfiles/aws`) AND canonical path (catches
  // symlinks inside workspaces pointing into `~/.*`), except strict children of allowed
  // agent worktree roots (`~/.t3/worktrees/*`, `~/.t3/scratch/*`, `~/.codex/worktrees/*`).
  const inAllowedWorktree = isInsideAllowedWorktreeRoot(targetCanonical, homeCanonical);
  if (
    !inAllowedWorktree &&
    (isHomeDotEntry(targetCanonical, homeCanonical) ||
      isHomeDotEntry(targetRawResolved, home) ||
      isHomeDotEntry(targetRawResolved, homeCanonical))
  ) {
    throw new PolicyError(
      `安全护栏已拦截访问主目录隐藏路径：${targetRawResolved}`,
      "禁止将主目录下的隐藏文件/配置目录（~/.*）上传到远端实例或被远端下载覆盖（仅放行 ~/.t3/worktrees/*、~/.t3/scratch/* 与 ~/.codex/worktrees/* 内的工作区）。",
    );
  }

  // Collect device/inode identities for target and its ancestors to defeat hardlinks / case / firmlink aliases.
  const targetInfo = tryStatDevIno(targetCanonical);
  const targetAncestors = ancestorDevInos(targetCanonical);
  const homeInfo = tryStatDevIno(homeCanonical);
  if (targetInfo && homeInfo && targetInfo.dev === homeInfo.dev && targetInfo.ino === homeInfo.ino) {
    throw new PolicyError(
      `安全护栏已拦截${direction === "upload" ? "上传" : "下载到"}用户主目录：${targetCanonical}`,
      "请指定具体的项目子目录或文件路径。",
    );
  }

  const dedupedSensitiveCanonical = [];
  const seenSens = new Set();
  for (const sensitive of sensitiveRoots) {
    const sensCanonical = resolveCanonicalPath(sensitive);
    const key = normalizeComparePath(sensCanonical);
    if (seenSens.has(key)) continue;
    seenSens.add(key);
    dedupedSensitiveCanonical.push(sensCanonical);
  }

  for (const sensCanonical of dedupedSensitiveCanonical) {
    // 1. Direct or nested match (case-folded on macOS/Windows).
    if (isSameOrInsidePath(targetCanonical, sensCanonical)) {
      throw new PolicyError(
        `安全护栏已拦截访问敏感路径：${targetCanonical}`,
        "禁止将本机凭证、配置目录、~/Library、系统目录或 Skill 目录上传到远端实例或被远端下载覆盖。",
      );
    }

    // 2. Device/inode match against target or any ancestor of target (target is inside sensitive
    //    or hardlinked directly to a sensitive dotfile).
    const sensInfo = tryStatDevIno(sensCanonical);
    if (sensInfo) {
      if (targetAncestors.some((a) => a.dev === sensInfo.dev && a.ino === sensInfo.ino)) {
        throw new PolicyError(
          `安全护栏已拦截访问敏感路径（inode 匹配）：${targetCanonical}`,
          "禁止将本机凭证、配置目录、~/Library、系统目录或 Skill 目录上传到远端实例或被远端下载覆盖。",
        );
      }
    }

    // 3. Target is an ancestor containing a sensitive directory (blocked for BOTH upload AND download).
    if (isStrictAncestorPath(targetCanonical, sensCanonical)) {
      throw new PolicyError(
        `安全护栏已拦截${direction === "upload" ? "上传" : "下载到"}包含敏感目录的父路径：${targetCanonical}`,
        "请只使用具体的项目子目录，避免暴露或覆盖凭证目录、配置目录或 Skill 目录。",
      );
    }
    if (targetInfo?.isDirectory) {
      const sensAncestors = ancestorDevInos(sensCanonical);
      if (sensAncestors.some((a) => a.dev === targetInfo.dev && a.ino === targetInfo.ino)) {
        throw new PolicyError(
          `安全护栏已拦截${direction === "upload" ? "上传" : "下载到"}包含敏感目录的父路径（inode 匹配）：${targetCanonical}`,
          "请只使用具体的项目子目录，避免暴露或覆盖凭证目录、配置目录或 Skill 目录。",
        );
      }
    }
  }

  // 4. Downloads MUST stay inside a safe current working directory and cannot target an existing file.
  if (direction === "download") {
    checkNotRootOrHome(cwdCanonical, "在危险工作目录下下载到");
    const cwdInAllowedWorktree = isInsideAllowedWorktreeRoot(cwdCanonical, homeCanonical);
    if (!cwdInAllowedWorktree && isHomeDotEntry(cwdCanonical, homeCanonical)) {
      throw new PolicyError(
        `安全护栏已拦截下载：当前工作目录 ${cwdCanonical} 位于主目录隐藏路径（~/.*）内。`,
        "请先切换到独立的项目工作目录后再执行下载（仅放行 ~/.t3/worktrees/*、~/.t3/scratch/* 与 ~/.codex/worktrees/*）。",
      );
    }
    const cwdAncestors = ancestorDevInos(cwdCanonical);
    const skillNorm = normalizeComparePath(skillRootCanonical);
    for (const sensCanonical of dedupedSensitiveCanonical) {
      const isSkillRoot = normalizeComparePath(sensCanonical) === skillNorm;
      // Only exempt SKILL_ROOT from the cwd ancestor check (so `~/Desktop/codeworkspace`
      // can download into `./projA/outputs`). Every other sensitive root (e.g. parent of
      // home, or `~/dotfiles` containing symlinked `~/.aws`) still blocks ancestor cwds.
      if (
        isSameOrInsidePath(cwdCanonical, sensCanonical) ||
        (!isSkillRoot && isStrictAncestorPath(cwdCanonical, sensCanonical))
      ) {
        throw new PolicyError(
          `安全护栏已拦截下载：当前工作目录 ${cwdCanonical} 位于或包含敏感路径/Skill 目录。`,
          "请先切换到独立的项目工作目录后再执行下载。",
        );
      }
      const sensInfo = tryStatDevIno(sensCanonical);
      if (sensInfo && cwdAncestors.some((a) => a.dev === sensInfo.dev && a.ino === sensInfo.ino)) {
        throw new PolicyError(
          `安全护栏已拦截下载：当前工作目录 ${cwdCanonical} 位于敏感路径或 Skill 目录内（inode 匹配）。`,
          "请先切换到独立的项目工作目录后再执行下载。",
        );
      }
    }

    if (!isSameOrInsidePath(targetCanonical, cwdCanonical)) {
      throw new PolicyError(
        `安全护栏已拦截越界下载目标：${targetCanonical} 不在当前工作目录 ${cwdCanonical} 之内。`,
        "为防止覆盖本机配置文件或可执行文件，下载目标必须位于当前项目工作目录内（如 ./outputs 或 .）。",
      );
    }

    if (targetInfo && !targetInfo.isDirectory) {
      throw new PolicyError(
        `安全护栏已拦截下载目标 ${targetCanonical}：目标已存在且不是目录。`,
        "请指定一个新的或已存在的输出目录（如 ./outputs）。",
      );
    }
  }

  return targetRawResolved;
}

const QUEUE_JOB_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUEUE_NAMESPACE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Re-validate persisted transfer queue job paths before allowing `queue resume`
 * or `queue resolve`, blocking post-enqueue symlink swaps and unchecked TUI/foreign jobs.
 */
export function validatePersistedQueueJob(
  jobId,
  { home = realUserHome(), cwd = process.cwd(), skillRoot = SKILL_ROOT } = {},
) {
  if (typeof jobId !== "string" || !QUEUE_JOB_ID_PATTERN.test(jobId)) {
    throw new PolicyError(`传输任务 ID "${jobId}" 格式无效（须为 UUID）`, undefined, {
      code: "USAGE",
      exitCode: EXIT_CODE.USAGE,
    });
  }

  const transfersRoot = join(upstreamConfigDir(home), "transfers");
  try {
    assertNoSymlinksUnderBase(transfersRoot, home, { expectTargetFile: false });
  } catch (err) {
    throw new PolicyError(
      `安全护栏已拦截：传输队列目录路径异常（${err.message}）。`,
      "请检查 ~/.config/autodl-cli/transfers 目录状态。",
    );
  }

  let entries;
  try {
    entries = readdirSync(transfersRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new PolicyError(
        `安全护栏已拦截：未在本地传输队列中找到任务 ${jobId} 的记录，无法校验其路径安全性。`,
        "请先运行 `queue ls --json` 确认任务 ID 是否存在。",
        { code: "NOT_FOUND", exitCode: EXIT_CODE.NOT_FOUND },
      );
    }
    throw new PolicyError(`无法读取传输队列目录：${err.message}`);
  }

  const matched = [];
  for (const entry of entries) {
    if (entry.name === "partials" || !QUEUE_NAMESPACE_PATTERN.test(entry.name)) continue;
    // Fail closed if ANY namespace directory is a symlink (defeats decoy-record bypass).
    if (entry.isSymbolicLink()) {
      throw new PolicyError(
        `安全护栏已拦截：传输队列命名空间目录 ${join(transfersRoot, entry.name)} 不能是符号链接。`,
        "请检查并清理 ~/.config/autodl-cli/transfers 目录中的异常符号链接。",
      );
    }
    if (!entry.isDirectory()) continue;

    const recordPath = join(transfersRoot, entry.name, `${jobId}.json`);
    let lst;
    try {
      lst = lstatSync(recordPath);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw new PolicyError(`无法检查传输记录 ${recordPath}：${err.message}`);
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new PolicyError(
        `安全护栏已拦截：传输记录 ${recordPath} 是符号链接或非普通文件。`,
        "请检查 ~/.config/autodl-cli/transfers 目录。",
      );
    }

    let rawText;
    let fd;
    try {
      fd = openSync(recordPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const fdSt = fstatSync(fd);
      if (!fdSt.isFile()) {
        throw new PolicyError(`安全护栏已拦截：传输记录 ${recordPath} 不是普通文件。`);
      }
      if (process.platform !== "win32" && (fdSt.mode & 0o022) !== 0) {
        throw new PolicyError(
          `安全护栏已拦截：传输记录 ${recordPath} 权限过宽（${(fdSt.mode & 0o777).toString(8)}）。`,
          "请运行 chmod 600 收紧权限后重试。",
        );
      }
      rawText = readFileSync(fd, "utf8");
    } catch (err) {
      if (err instanceof PolicyError) throw err;
      throw new PolicyError(`无法读取传输记录 ${recordPath}：${err.message}`);
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new PolicyError(`传输记录 ${recordPath} JSON 损坏：${err.message}`);
    }
    matched.push({ recordPath, parsed });
  }

  if (matched.length === 0) {
    throw new PolicyError(
      `安全护栏已拦截：未在本地传输队列中找到任务 ${jobId} 的记录，无法校验其路径安全性。`,
      "请先运行 `queue ls --json` 确认任务 ID 是否存在。",
      { code: "NOT_FOUND", exitCode: EXIT_CODE.NOT_FOUND },
    );
  }

  for (const { recordPath, parsed } of matched) {
    const req = parsed?.request;
    if (
      !req ||
      typeof req !== "object" ||
      parsed.id !== jobId ||
      req.id !== jobId ||
      (req.direction !== "upload" && req.direction !== "download") ||
      !Array.isArray(req.sources) ||
      req.sources.length === 0 ||
      !req.sources.every((s) => typeof s === "string" && s.length > 0) ||
      typeof req.destination !== "string" ||
      req.destination.length === 0
    ) {
      throw new PolicyError(
        `安全护栏已拦截：传输记录 ${recordPath} 结构无效，拒绝恢复。`,
        "请取消该异常任务并重新创建。",
      );
    }

    if (req.direction === "upload") {
      for (const src of req.sources) {
        if (!isAbsolute(src)) {
          throw new PolicyError(
            `安全护栏已拦截：持久化上传任务包含非绝对路径 "${src}"，拒绝恢复。`,
            "请取消该任务并重新通过 `queue add` 创建。",
          );
        }
        assertSafeLocalPath(src, { direction: "upload", home, cwd, skillRoot });
      }
    } else {
      if (!isAbsolute(req.destination)) {
        throw new PolicyError(
          `安全护栏已拦截：持久化下载任务包含非绝对路径 "${req.destination}"，拒绝恢复。`,
          "请取消该任务并重新通过 `queue add --download` 创建。",
        );
      }
      assertSafeLocalPath(req.destination, { direction: "download", home, cwd, skillRoot });
    }
  }
}

function validateTypedValue(optName, rawValue, optDef) {
  if (typeof rawValue !== "string" || rawValue.length === 0) {
    throw new PolicyError(`参数 ${optName} 的值不能为空`, undefined, {
      code: "USAGE",
      exitCode: EXIT_CODE.USAGE,
    });
  }

  // Reject dash-prefixed option values to prevent option-consumption differentials
  // (e.g. `--name --ttl=2h`, `--lang --`, `--lang --help`).
  if (rawValue.startsWith("-")) {
    throw new PolicyError(
      `安全护栏已拦截异常参数值：${optName} 不允许以 '-' 开头的值 "${rawValue}"。`,
      "请检查是否遗漏参数值或误将另一个选项当作参数值传入。",
    );
  }

  switch (optDef.type) {
    case "string":
      if (!rawValue.trim()) {
        throw new PolicyError(`参数 ${optName} 不能为空白字符串`, undefined, {
          code: "USAGE",
          exitCode: EXIT_CODE.USAGE,
        });
      }
      return rawValue;

    case "enum":
      if (!optDef.values.includes(rawValue)) {
        throw new PolicyError(
          `参数 ${optName} 的值 "${rawValue}" 无效（仅支持：${optDef.values.join(" / ")}）`,
          undefined,
          { code: "USAGE", exitCode: EXIT_CODE.USAGE },
        );
      }
      return rawValue;

    case "onFinish": {
      const lowered = rawValue.trim().toLowerCase();
      if (lowered === "release") {
        throw new PolicyError(
          "安全护栏已拦截 `--on-finish release`：任务结束后不可自动永久释放实例。",
          "请使用 `--on-finish poweroff`（默认，关机停止计费且保留数据）或 `--on-finish keep`。",
        );
      }
      if (lowered !== "poweroff" && lowered !== "keep") {
        throw new PolicyError(
          `参数 --on-finish 的值 "${rawValue}" 无效（仅支持：poweroff / keep）`,
          undefined,
          { code: "USAGE", exitCode: EXIT_CODE.USAGE },
        );
      }
      return lowered;
    }

    case "int": {
      const trimmed = rawValue.trim();
      if (!INT_PATTERN.test(trimmed)) {
        throw new PolicyError(
          `参数 ${optName} 必须是非负整数，收到 "${rawValue}"`,
          undefined,
          { code: "USAGE", exitCode: EXIT_CODE.USAGE },
        );
      }
      const n = Number(trimmed);
      if (!Number.isSafeInteger(n)) {
        throw new PolicyError(`参数 ${optName} 超出安全整数范围`, undefined, {
          code: "USAGE",
          exitCode: EXIT_CODE.USAGE,
        });
      }
      if (optDef.min !== undefined && n < optDef.min) {
        throw new PolicyError(`参数 ${optName} 必须 ≥ ${optDef.min}，收到 ${n}`, undefined, {
          code: "USAGE",
          exitCode: EXIT_CODE.USAGE,
        });
      }
      return trimmed;
    }

    case "number": {
      const trimmed = rawValue.trim();
      if (!NUMBER_PATTERN.test(trimmed)) {
        throw new PolicyError(
          `参数 ${optName} 必须是非负有限数字，收到 "${rawValue}"`,
          undefined,
          { code: "USAGE", exitCode: EXIT_CODE.USAGE },
        );
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n)) {
        throw new PolicyError(`参数 ${optName} 不是有限数字`, undefined, {
          code: "USAGE",
          exitCode: EXIT_CODE.USAGE,
        });
      }
      if (optDef.min !== undefined && n < optDef.min) {
        throw new PolicyError(`参数 ${optName} 必须 ≥ ${optDef.min}，收到 ${n}`, undefined, {
          code: "USAGE",
          exitCode: EXIT_CODE.USAGE,
        });
      }
      return trimmed;
    }

    case "duration": {
      const trimmed = rawValue.trim();
      if (!parseDurationSeconds(trimmed)) {
        throw new PolicyError(`无法解析 ${optName} "${rawValue}"`, "示例格式：30m、2h、4h。", {
          code: "USAGE",
          exitCode: EXIT_CODE.USAGE,
        });
      }
      return trimmed;
    }

    case "env": {
      if (!ENV_PAIR_PATTERN.test(rawValue)) {
        throw new PolicyError(
          `参数 --env 格式无效："${rawValue}"（要求 KEY=VALUE，且 KEY 为有效环境变量名）`,
          "示例：--env=HF_HOME=/root/autodl-tmp/hf-cache",
          { code: "USAGE", exitCode: EXIT_CODE.USAGE },
        );
      }
      return rawValue;
    }

    default:
      throw new PolicyError(`内部错误：未知参数类型 ${optDef.type}`);
  }
}

/**
 * Strictly parse raw argv against the exact `@minato-aqukin/autodl-cli@0.3.1` command schema.
 * Rejects unknown flags, bundled short flags, duplicate non-variadic flags, dash-prefixed
 * option values, misplaced `--`, and mixed `--help` invocations.
 */
export function parseStrictArgs(argv) {
  const cmdParts = [];
  let commandKey = null;
  let schema = null;
  const globalParsed = new Map();
  const subParsed = new Map();
  const positionals = [];
  let sawHelp = false;
  let sawDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (sawDoubleDash) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      if (!commandKey || (TWO_LEVEL_GROUPS.has(cmdParts[0]) && cmdParts.length < 2)) {
        throw new PolicyError(
          "安全护栏已拦截在子命令之前出现的 `--`。",
          "请先写完整子命令名称，仅在位置参数前使用 `--`。",
        );
      }
      if (sawHelp) {
        throw new PolicyError(
          "安全护栏已拦截混合参数的 `--help`：禁止在 `--help` 后附加 `--` 及其他参数。",
          "请仅运行 `<command> --help` 查看帮助。",
        );
      }
      if (schema && schema.maxPos === 0) {
        throw new PolicyError(
          `命令 \`${commandKey}\` 不接受位置参数，不允许使用 \`--\``,
          undefined,
          { code: "USAGE", exitCode: EXIT_CODE.USAGE },
        );
      }
      sawDoubleDash = true;
      continue;
    }

    // Handle options (anything starting with `-`).
    if (token.startsWith("-")) {
      if (token === "-") {
        throw new PolicyError("安全护栏已拦截裸 `-` 参数", "请使用完整选项名或将参数放在 `--` 后。");
      }

      // Reject bundled/combined short flags (e.g. `-y-force`, `-vh`, `-yf`).
      if (!token.startsWith("--") && token.length > 2) {
        throw new PolicyError(
          `安全护栏已拦截组合短参数 "${token}"：禁止合并短选项。`,
          "请拆分为独立的完整长参数（如 `--yes`）。",
        );
      }

      const eq = token.indexOf("=");
      const rawName = eq >= 0 ? token.slice(0, eq) : token;
      const inlineValue = eq >= 0 ? token.slice(eq + 1) : undefined;

      // Resolve option definition: global options are valid everywhere before `--`;
      // subcommand options are valid only after `commandKey` is resolved.
      let isGlobal = false;
      let optDef = null;
      let canonicalName = rawName;

      if (Object.hasOwn(GLOBAL_OPTIONS, rawName)) {
        isGlobal = true;
        optDef = GLOBAL_OPTIONS[rawName];
        canonicalName = optDef.canonical ?? rawName;
      } else if (schema && Object.hasOwn(schema.options, rawName)) {
        optDef = schema.options[rawName];
        canonicalName = optDef.canonical ?? rawName;
      } else {
        throw new PolicyError(
          `安全护栏已拦截未知或不允许的参数 "${rawName}"${commandKey ? `（命令：${commandKey}）` : ""}。`,
          "运行 `node scripts/autodl-safe.mjs --help` 或 `<command> --help` 查看允许的参数。",
        );
      }

      if (optDef.type === "blocked") {
        throw new PolicyError(optDef.msg, optDef.hint);
      }

      if (optDef.type === "help") {
        if (inlineValue !== undefined) {
          throw new PolicyError("安全护栏已拦截带赋值的 `--help=` 参数", "请使用独立的 `--help`。");
        }
        if (sawHelp) {
          throw new PolicyError("安全护栏已拦截重复的 `--help` 参数", "请仅传入一次 `--help`。");
        }
        sawHelp = true;
        continue;
      }

      const targetMap = isGlobal ? globalParsed : subParsed;

      if (optDef.type === "boolean") {
        if (inlineValue !== undefined) {
          throw new PolicyError(
            `安全护栏已拦截布尔选项赋值语法 "${token}"：布尔开关不允许使用 \`=\` 赋值。`,
            `请直接使用独立的 ${canonicalName}。`,
          );
        }
        if (targetMap.has(canonicalName)) {
          throw new PolicyError(
            `安全护栏已拦截重复参数 "${rawName}"（规范名 ${canonicalName}）。`,
            "非多值参数只允许出现一次。",
          );
        }
        if (optDef.conflictsWith && targetMap.has(optDef.conflictsWith)) {
          throw new PolicyError(
            `参数冲突：${canonicalName} 与 ${optDef.conflictsWith} 不能同时使用`,
            undefined,
            { code: "USAGE", exitCode: EXIT_CODE.USAGE },
          );
        }
        targetMap.set(canonicalName, true);
        continue;
      }

      // Value-taking option.
      let valueStr;
      if (inlineValue !== undefined) {
        valueStr = inlineValue;
      } else {
        if (i + 1 >= argv.length) {
          throw new PolicyError(`参数 ${rawName} 缺少值`, undefined, {
            code: "USAGE",
            exitCode: EXIT_CODE.USAGE,
          });
        }
        const nextToken = argv[i + 1];
        if (nextToken.startsWith("-")) {
          throw new PolicyError(
            `安全护栏已拦截异常参数值：${rawName} 后的值 "${nextToken}" 以 '-' 开头。`,
            "请检查是否遗漏参数值，或试图用选项名/双横线充当参数值。",
          );
        }
        valueStr = nextToken;
        i++;
      }

      if (optDef.conflictsWith && targetMap.has(optDef.conflictsWith)) {
        throw new PolicyError(
          `参数冲突：${canonicalName} 与 ${optDef.conflictsWith} 不能同时使用`,
          undefined,
          { code: "USAGE", exitCode: EXIT_CODE.USAGE },
        );
      }

      const validated = validateTypedValue(canonicalName, valueStr, optDef);

      if (optDef.variadic) {
        const list = targetMap.get(canonicalName) ?? [];
        list.push(validated);
        targetMap.set(canonicalName, list);
      } else {
        if (targetMap.has(canonicalName)) {
          throw new PolicyError(
            `安全护栏已拦截重复参数 "${rawName}"（规范名 ${canonicalName}）。`,
            "为防止解析覆盖绕过护栏，单值参数只允许出现一次。",
          );
        }
        targetMap.set(canonicalName, validated);
      }
      continue;
    }

    // Non-flag token before `--`.
    if (cmdParts.length === 0) {
      cmdParts.push(token);
      if (BLOCKED_EXPLANATIONS[token]) {
        const { msg, hint } = BLOCKED_EXPLANATIONS[token];
        throw new PolicyError(msg, hint);
      }
      if (!TWO_LEVEL_GROUPS.has(token)) {
        commandKey = token;
        schema = COMMAND_SCHEMAS[commandKey] ?? null;
        if (!schema) {
          throw new PolicyError(
            `命令 \`${commandKey}\` 不在安全白名单中。`,
            "运行 `node scripts/autodl-safe.mjs --help` 查看允许的子命令列表。",
          );
        }
      }
      continue;
    }

    if (cmdParts.length === 1 && TWO_LEVEL_GROUPS.has(cmdParts[0])) {
      cmdParts.push(token);
      commandKey = cmdParts.join(" ");
      if (BLOCKED_EXPLANATIONS[commandKey]) {
        const { msg, hint } = BLOCKED_EXPLANATIONS[commandKey];
        throw new PolicyError(msg, hint);
      }
      schema = COMMAND_SCHEMAS[commandKey] ?? null;
      if (!schema) {
        throw new PolicyError(
          `命令 \`${commandKey}\` 不在安全白名单中。`,
          "运行 `node scripts/autodl-safe.mjs --help` 查看允许的子命令列表。",
        );
      }
      continue;
    }

    positionals.push(token);
  }

  if (!commandKey && cmdParts.length === 1) {
    commandKey = cmdParts[0];
  }

  return {
    commandKey,
    cmdParts,
    schema,
    globalParsed,
    subParsed,
    positionals,
    wantsJson: globalParsed.get("--json") === true,
    wantsHelp: sawHelp,
    sawDoubleDash,
  };
}

function validateAndResolveGpuInput(trimmed, { rawList = null } = {}) {
  if (trimmed.startsWith("-")) {
    throw new PolicyError(
      `安全护栏已拦截异常 GPU 候选规格 "${trimmed}"：不允许以 '-' 开头。`,
      "请检查 GPU 规格名（运行 `gpus --json` 查看）。",
    );
  }
  const spec = resolveKnownGpuSpec(trimmed);
  if (!spec) {
    const hasFullWidthSep =
      /[，、；;]/.test(trimmed) || (typeof rawList === "string" && /[，、；;]/.test(rawList));
    const sepHint = hasFullWidthSep ? "请使用英文半角逗号 `,` 分隔多个 GPU 规格。" : "";
    throw new PolicyError(
      `未知的 GPU 规格 "${trimmed}"`,
      `${sepHint}${sepHint ? " " : ""}AutoDL Pro 支持的规格：${VALID_GPU_HINT_LIST}（运行 \`gpus --json\` 查看完整别名）。`,
      { code: "USAGE", exitCode: EXIT_CODE.USAGE },
    );
  }
  return spec;
}

function parseGpuCandidates(raw) {
  const segments = raw.split(",");
  const seenSpecIds = new Set();
  const candidates = [];

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) {
      throw new PolicyError(
        `参数 --gpu-candidates 包含空项："${raw}"`,
        "请传入逗号分隔的非空 GPU 规格列表（如 `--gpu-candidates 4090D,4090,3090`，最多 7 个）。",
        { code: "USAGE", exitCode: EXIT_CODE.USAGE },
      );
    }
    const spec = validateAndResolveGpuInput(trimmed, { rawList: raw });
    if (!seenSpecIds.has(spec.id)) {
      seenSpecIds.add(spec.id);
      candidates.push({ label: trimmed, specId: spec.id });
    }
  }

  if (candidates.length === 0) {
    throw new PolicyError(
      "参数 --gpu-candidates 不能为空",
      "示例：`--gpu-candidates 4090D,4090,3090`。",
      { code: "USAGE", exitCode: EXIT_CODE.USAGE },
    );
  }
  if (candidates.length > RETRY_CREATE_LIMITS.maxCandidates) {
    throw new PolicyError(
      `参数 --gpu-candidates 最多允许 ${RETRY_CREATE_LIMITS.maxCandidates} 个 GPU 规格，实际收到 ${candidates.length} 个`,
      "请精简备选列表（AutoDL Pro 实例共支持 7 种 GPU 规格）。",
      { code: "USAGE", exitCode: EXIT_CODE.USAGE },
    );
  }

  return candidates;
}

function evaluateRetryCreatePlan({ globalParsed, subParsed, wantsJson, policy, pathCtx }) {
  const hasGpu = subParsed.has("--gpu");
  const hasCandidates = subParsed.has("--gpu-candidates");

  if (hasGpu === hasCandidates) {
    throw new PolicyError(
      hasGpu
        ? "命令 `retry-create` 不能同时指定 `--gpu` 与 `--gpu-candidates`"
        : "命令 `retry-create` 必须指定 `--gpu <spec>` 或 `--gpu-candidates <csv>` 之一",
      "示例：`retry-create --gpu 4090D --confirm-billing --json` 或 `retry-create --gpu-candidates 4090D,4090,3090 --confirm-billing --json`。",
      { code: "USAGE", exitCode: EXIT_CODE.USAGE },
    );
  }

  let candidates;
  if (hasGpu) {
    const trimmed = subParsed.get("--gpu").trim();
    const spec = validateAndResolveGpuInput(trimmed);
    candidates = [{ label: trimmed, specId: spec.id }];
  } else {
    candidates = parseGpuCandidates(subParsed.get("--gpu-candidates"));
  }

  const rawInterval = subParsed.get("--interval") ?? RETRY_CREATE_LIMITS.defaultInterval;
  const intervalSeconds = parseDurationSeconds(rawInterval);
  if (!intervalSeconds) {
    throw new PolicyError(`无法解析 --interval "${rawInterval}"`, "示例格式：15s、30s、1m。", {
      code: "USAGE",
      exitCode: EXIT_CODE.USAGE,
    });
  }
  if (intervalSeconds < RETRY_CREATE_LIMITS.minIntervalSeconds) {
    throw new PolicyError(
      `安全护栏已拦截：--interval ${rawInterval}（${intervalSeconds}s）低于硬下限 ${RETRY_CREATE_LIMITS.minIntervalSeconds}s。`,
      "为避免高频轮询触发平台限流，--interval 不得低于 10s（允许范围：10s–5m）。",
      { code: "GUARD_BLOCKED", exitCode: EXIT_CODE.GUARD_BLOCKED },
    );
  }
  if (intervalSeconds > RETRY_CREATE_LIMITS.maxIntervalSeconds) {
    throw new PolicyError(
      `安全护栏已拦截：--interval ${rawInterval}（${intervalSeconds}s）超过硬上限 5m（${RETRY_CREATE_LIMITS.maxIntervalSeconds}s）。`,
      "请将 --interval 控制在 10s–5m 之间。",
      { code: "GUARD_BLOCKED", exitCode: EXIT_CODE.GUARD_BLOCKED },
    );
  }

  const rawMaxWait = subParsed.get("--max-wait") ?? RETRY_CREATE_LIMITS.defaultMaxWait;
  const maxWaitSeconds = parseDurationSeconds(rawMaxWait);
  if (!maxWaitSeconds) {
    throw new PolicyError(`无法解析 --max-wait "${rawMaxWait}"`, "示例格式：5m、10m、30m。", {
      code: "USAGE",
      exitCode: EXIT_CODE.USAGE,
    });
  }
  if (maxWaitSeconds < RETRY_CREATE_LIMITS.minMaxWaitSeconds) {
    throw new PolicyError(
      `安全护栏已拦截：--max-wait ${rawMaxWait}（${maxWaitSeconds}s）低于硬下限 ${RETRY_CREATE_LIMITS.minMaxWaitSeconds}s。`,
      "请将 --max-wait 控制在 10s–30m 之间。",
      { code: "GUARD_BLOCKED", exitCode: EXIT_CODE.GUARD_BLOCKED },
    );
  }
  if (maxWaitSeconds > RETRY_CREATE_LIMITS.maxMaxWaitSeconds) {
    throw new PolicyError(
      `安全护栏已拦截：--max-wait ${rawMaxWait}（${maxWaitSeconds}s）超过硬上限 30m（${RETRY_CREATE_LIMITS.maxMaxWaitSeconds}s）。`,
      "为防止无人值守长时间轮询，--max-wait 不得超过 30m（允许范围：10s–30m）。",
      { code: "GUARD_BLOCKED", exitCode: EXIT_CODE.GUARD_BLOCKED },
    );
  }

  if (subParsed.get("--confirm-billing") !== true) {
    throw new PolicyError(
      "安全护栏已拦截 `retry-create`：该操作会启动或维持 GPU 计费，缺少必需确认参数 --confirm-billing。",
      "请先向用户展示候选 GPU 规格与卡数、重试间隔与总上限、TTL 及当前余额并获得明确同意，再附加 --confirm-billing 执行。",
    );
  }

  // Child upstream invocations always pass `--json` (so stdout is deterministic JSON)
  // and OMIT `--wait` (boot waiting is handled after allocation with clean interrupt stop).
  const childGlobalArgs = ["--json"];
  if (globalParsed.get("--verbose") === true) childGlobalArgs.push("--verbose");
  if (globalParsed.get("--no-color") === true) childGlobalArgs.push("--no-color");
  if (globalParsed.has("--lang")) childGlobalArgs.push(`--lang=${globalParsed.get("--lang")}`);

  const sharedCreateFlags = [];
  for (const [optName, optDef] of Object.entries(COMMAND_SCHEMAS.create.options)) {
    if (optName === "--gpu" || optName === "--wait") continue;
    if (!subParsed.has(optName)) continue;
    const val = subParsed.get(optName);
    if (optDef.type === "boolean") {
      if (val === true) sharedCreateFlags.push(optName);
    } else if (optDef.variadic) {
      for (const item of val) {
        sharedCreateFlags.push(`${optName}=${item}`);
      }
    } else {
      sharedCreateFlags.push(`${optName}=${val}`);
    }
  }

  // Validate EVERY candidate GPU up front through `evaluatePolicy(["create", ...])`
  // so every guardrail (allowedGpus, maxTtl, maxGpus, maxDiskGb, minBalanceYuan,
  // canonical `--opt=val` reconstruction) is verified before any attempt runs.
  const candidatePlans = [];
  for (const { label: candidateGpu, specId } of candidates) {
    const candidateDecision = evaluatePolicy(
      [...childGlobalArgs, "create", `--gpu=${candidateGpu}`, ...sharedCreateFlags],
      policy,
      pathCtx,
    );
    candidatePlans.push({
      gpu: candidateGpu,
      specId,
      forwardArgs: candidateDecision.forwardArgs,
      injected: candidateDecision.injected,
    });
  }

  const effectiveTtl = subParsed.get("--ttl") ?? policy.defaultTtl;
  const ttlSeconds = parseDurationSeconds(effectiveTtl);
  const instanceName = subParsed.has("--name") ? subParsed.get("--name") : null;
  const gpuNum = subParsed.has("--num") ? Number(subParsed.get("--num")) : 1;

  return {
    commandKey: "retry-create",
    builtin: true,
    isHelp: false,
    requiresToken: true,
    forwardArgs: [],
    injected: candidatePlans[0].injected,
    wantsJson,
    retryPlan: {
      candidates: candidatePlans,
      interval: rawInterval,
      intervalSeconds,
      intervalMs: intervalSeconds * 1000,
      maxWait: rawMaxWait,
      maxWaitSeconds,
      maxWaitMs: maxWaitSeconds * 1000,
      wait: subParsed.get("--wait") === true,
      wantsJson,
      childGlobalArgs,
      ttlSeconds,
      name: instanceName,
      gpuNum,
    },
  };
}

/**
 * Evaluate raw upstream CLI arguments against the active safety policy.
 * Returns canonically reconstructed `forwardArgs` and metadata, or throws `PolicyError`.
 */
export function evaluatePolicy(
  argv,
  policy = DEFAULT_POLICY,
  { home = realUserHome(), cwd = process.cwd(), skillRoot = SKILL_ROOT } = {},
) {
  const parsed = parseStrictArgs(argv);
  const {
    commandKey,
    cmdParts,
    schema,
    globalParsed,
    subParsed,
    positionals,
    wantsJson,
    wantsHelp,
    sawDoubleDash,
  } = parsed;

  if (!commandKey) {
    throw new PolicyError("未指定子命令", "运行 `node scripts/autodl-safe.mjs --help` 查看可用命令。", {
      code: "USAGE",
      exitCode: EXIT_CODE.USAGE,
    });
  }

  // 1. Check blocked commands (defensive guard even though parseStrictArgs already checks).
  if (BLOCKED_EXPLANATIONS[commandKey]) {
    const { msg, hint } = BLOCKED_EXPLANATIONS[commandKey];
    throw new PolicyError(msg, hint);
  }

  // 2. Pure help request on an allowlisted command or two-level command group.
  if (wantsHelp) {
    const isAllowedTarget = Boolean(schema) || TWO_LEVEL_GROUPS.has(commandKey);
    if (!isAllowedTarget) {
      throw new PolicyError(
        `命令 \`${commandKey}\` 不在安全白名单中。`,
        "运行 `node scripts/autodl-safe.mjs --help` 查看允许的子命令列表。",
      );
    }
    if (
      globalParsed.size > 0 ||
      subParsed.size > 0 ||
      positionals.length > 0 ||
      sawDoubleDash
    ) {
      throw new PolicyError(
        "安全护栏已拦截混合参数的 `--help`：禁止将 `--help` 与其他选项、位置参数或 `--` 混用。",
        `请仅运行 \`node scripts/autodl-safe.mjs ${cmdParts.join(" ")} --help\` 查看帮助。`,
      );
    }
    if (schema?.builtin) {
      return {
        commandKey,
        builtin: true,
        isHelp: true,
        requiresToken: false,
        forwardArgs: [],
        injected: [],
        wantsJson: false,
      };
    }
    return {
      commandKey,
      requiresToken: false,
      forwardArgs: [...cmdParts, "--help"],
      injected: [],
      wantsJson: false,
    };
  }

  if (!schema) {
    throw new PolicyError(
      `命令 \`${commandKey}\` 不完整或不在安全白名单中。`,
      "运行 `node scripts/autodl-safe.mjs --help` 查看允许的子命令列表。",
    );
  }

  // 3. Enforce positional argument count & identifier sanity.
  if (positionals.length < schema.minPos || positionals.length > schema.maxPos) {
    const expected =
      schema.minPos === schema.maxPos
        ? `${schema.minPos}`
        : Number.isFinite(schema.maxPos)
          ? `${schema.minPos}–${schema.maxPos}`
          : `至少 ${schema.minPos}`;
    throw new PolicyError(
      `命令 \`${commandKey}\` 位置参数数量错误：需要 ${expected} 个，实际收到 ${positionals.length} 个。`,
      `运行 \`node scripts/autodl-safe.mjs ${cmdParts.join(" ")} --help\` 查看用法。`,
      { code: "USAGE", exitCode: EXIT_CODE.USAGE },
    );
  }

  if (commandKey === "retry-create") {
    return evaluateRetryCreatePlan({
      globalParsed,
      subParsed,
      wantsJson,
      policy,
      pathCtx: { home, cwd, skillRoot },
    });
  }

  if (schema.firstPosIsId && positionals.length > 0) {
    const id = positionals[0];
    if (!id || !id.trim() || id.startsWith("-")) {
      throw new PolicyError(
        `命令 \`${commandKey}\` 的实例/任务 ID "${id}" 无效。`,
        "ID 不能为空且不能以 '-' 开头。",
        { code: "USAGE", exitCode: EXIT_CODE.USAGE },
      );
    }
  }

  const maxTtlSeconds = parseDurationSeconds(policy.maxTtl) ?? 4 * 3600;
  const injected = [];

  // 4. Billing confirmation checkpoint (H4) on commands that start or create billing instances.
  if (schema.billing) {
    if (subParsed.get("--confirm-billing") !== true) {
      throw new PolicyError(
        `安全护栏已拦截 \`${commandKey}\`：该操作会启动或维持 GPU 计费，缺少必需确认参数 --confirm-billing。`,
        "请先向用户展示操作类型、GPU 规格与卡数、TTL、结束后动作（poweroff/keep/--detach）及当前余额并获得明确同意，再附加 --confirm-billing 执行。",
      );
    }
  }

  if (schema.requireGpu && !subParsed.has("--gpu")) {
    throw new PolicyError(
      `命令 \`${commandKey}\` 缺少必需参数 --gpu`,
      "运行 `node scripts/autodl-safe.mjs gpus --json` 查看支持的 GPU 规格。",
      { code: "USAGE", exitCode: EXIT_CODE.USAGE },
    );
  }

  if (commandKey === "deploy" && !subParsed.has("--gpu") && !subParsed.has("--instance")) {
    throw new PolicyError(
      "命令 `deploy` 必须指定 `--gpu <spec>` 或 `--instance <id>` 之一。",
      undefined,
      { code: "USAGE", exitCode: EXIT_CODE.USAGE },
    );
  }

  // 5. Conditional release guardrails (`rm` / `release`).
  if (commandKey === "rm" || commandKey === "release") {
    if (!policy.allowRelease) {
      throw new PolicyError(
        `安全护栏已拦截 \`${commandKey}\`：当前策略已禁用实例释放（allowRelease=false）。`,
        "请使用 `stop <id>` 关机停止计费，或由人工在控制台释放。",
      );
    }

    const missing = [];
    if (subParsed.get("--confirm-downloaded") !== true) missing.push("--confirm-downloaded");
    if (subParsed.get("--confirm-no-reuse") !== true) missing.push("--confirm-no-reuse");
    if (subParsed.get("--yes") !== true) missing.push("--yes");

    if (missing.length > 0) {
      throw new PolicyError(
        `安全护栏已拦截 \`${commandKey}\`：永久释放实例会清空全部数据且不可恢复，缺少必需确认参数：${missing.join(" ")}。`,
        "请先确认：1) `queue ls --json` 中 `result.skipped` 为空且本地文件已核验；2) 确认不再复用并获用户授权；3) 先 `stop <id>` 并通过 `ls --json` 确认状态为 `shutdown`；随后加上 `--confirm-downloaded --confirm-no-reuse --yes` 重试。",
      );
    }
  }

  // 6. TTL enforcement & auto-injection.
  if (schema.billing) {
    const ttlVal = subParsed.get("--ttl");
    if (!ttlVal) {
      injected.push(`--ttl=${policy.defaultTtl}`);
    } else {
      const sec = parseDurationSeconds(ttlVal);
      if (!sec || sec > maxTtlSeconds) {
        throw new PolicyError(
          `安全护栏已拦截：--ttl ${ttlVal} 超过上限 ${policy.maxTtl}。`,
          `请将 --ttl 控制在 ${policy.maxTtl} 以内（或在 ~/.config/autodl-safe/policy.json 由人工调高 maxTtl）。`,
        );
      }
    }
  }

  if (commandKey === "guard ttl") {
    const durationArg = positionals[1];
    const sec = parseDurationSeconds(durationArg);
    if (!sec) {
      throw new PolicyError(`无法解析时长 "${durationArg}"`, "示例格式：30m、2h、4h。", {
        code: "USAGE",
        exitCode: EXIT_CODE.USAGE,
      });
    }
    if (sec > maxTtlSeconds) {
      throw new PolicyError(
        `安全护栏已拦截：guard ttl ${durationArg} 超过上限 ${policy.maxTtl}。`,
        `请将时长控制在 ${policy.maxTtl} 以内。`,
      );
    }
  }

  // 7. GPU count, disk expansion, GPU allowlist, and minimum balance floor.
  if (commandKey === "create" || commandKey === "run" || commandKey === "deploy") {
    if (subParsed.has("--num")) {
      const n = Number(subParsed.get("--num"));
      if (!Number.isInteger(n) || n < 1 || n > policy.maxGpus) {
        throw new PolicyError(
          `安全护栏已拦截：--num ${subParsed.get("--num")} 超出允许范围（1–${policy.maxGpus}）。`,
          `当前策略单实例最多允许 ${policy.maxGpus} 张 GPU；如需多卡请由人工修改 ~/.config/autodl-safe/policy.json。`,
        );
      }
    }

    if (subParsed.has("--disk")) {
      const gb = Number(subParsed.get("--disk"));
      if (!Number.isInteger(gb) || gb < 0 || gb > policy.maxDiskGb) {
        throw new PolicyError(
          `安全护栏已拦截：--disk ${subParsed.get("--disk")} 超出允许范围（0–${policy.maxDiskGb} GB）。`,
          `当前策略系统盘扩容上限为 ${policy.maxDiskGb} GB。`,
        );
      }
    }

    if (subParsed.has("--gpu") && Array.isArray(policy.allowedGpus) && policy.allowedGpus.length > 0) {
      const requested = String(subParsed.get("--gpu")).trim().toLowerCase();
      const requestedSpec = resolveKnownGpuSpec(requested);
      const isAllowed = policy.allowedGpus.some((entry) => {
        const normEntry = String(entry).trim().toLowerCase();
        if (normEntry === requested) return true;
        if (!requestedSpec) return false;
        const entrySpec = resolveKnownGpuSpec(normEntry);
        return entrySpec ? entrySpec.id === requestedSpec.id : false;
      });
      if (!isAllowed) {
        throw new PolicyError(
          `安全护栏已拦截：GPU 规格 "${subParsed.get("--gpu")}" 不在允许列表 [${policy.allowedGpus.join(", ")}] 中。`,
          "请改用允许的 GPU 规格，或由人工更新 ~/.config/autodl-safe/policy.json。",
        );
      }
    }

    if (!subParsed.has("--min-balance")) {
      injected.push(`--min-balance=${policy.minBalanceYuan}`);
    } else {
      const yuan = Number(subParsed.get("--min-balance"));
      if (!Number.isFinite(yuan) || yuan < policy.minBalanceYuan) {
        throw new PolicyError(
          `安全护栏已拦截：--min-balance ${subParsed.get("--min-balance")} 低于安全下限 ¥${policy.minBalanceYuan}。`,
          `余额门槛不能低于 ¥${policy.minBalanceYuan}。`,
        );
      }
    }
  }

  // 8. `queue resolve` choice validation.
  if (commandKey === "queue resolve") {
    const choice = positionals[1];
    if (choice !== "overwrite" && choice !== "skip" && choice !== "keep-both") {
      throw new PolicyError(
        `参数 choice "${choice}" 无效（仅支持：overwrite / skip / keep-both）`,
        undefined,
        { code: "USAGE", exitCode: EXIT_CODE.USAGE },
      );
    }
  }

  // 9. Local path safety checks on uploads, downloads, and persisted queue resumes.
  // Always replace the forwarded path with the exact checked absolute path (`targetRawResolved`)
  // so tilde expansion (`~/...`) never causes a wrapper-vs-upstream resolution mismatch (H-1).
  const pathCtx = { home, cwd, skillRoot };
  if (commandKey === "push") {
    positionals[1] = assertSafeLocalPath(positionals[1], { ...pathCtx, direction: "upload" });
  }
  if (commandKey === "run" && subParsed.has("--sync")) {
    subParsed.set("--sync", assertSafeLocalPath(subParsed.get("--sync"), { ...pathCtx, direction: "upload" }));
  }
  if (commandKey === "queue add") {
    const isDownload = subParsed.get("--download") === true;
    if (isDownload) {
      positionals[2] = assertSafeLocalPath(positionals[2], { ...pathCtx, direction: "download" });
    } else {
      positionals[1] = assertSafeLocalPath(positionals[1], { ...pathCtx, direction: "upload" });
    }
  }
  if (commandKey === "queue resume" || commandKey === "queue resolve") {
    validatePersistedQueueJob(positionals[0], pathCtx);
  }

  // 10. Canonical argument reconstruction (NEVER forward raw argv).
  const forwardArgs = [];

  // 10a. Validated global options.
  if (globalParsed.get("--json") === true) forwardArgs.push("--json");
  if (globalParsed.get("--verbose") === true) forwardArgs.push("--verbose");
  if (globalParsed.get("--no-color") === true) forwardArgs.push("--no-color");
  if (globalParsed.has("--lang")) forwardArgs.push(`--lang=${globalParsed.get("--lang")}`);

  // 10b. Command & subcommand names.
  forwardArgs.push(...cmdParts);

  // 10c. Validated subcommand options (excluding wrapperOnly and aliases), canonicalized as `--opt=val`.
  for (const [optName, optDef] of Object.entries(schema.options)) {
    if (optDef.wrapperOnly || optDef.type === "blocked" || optDef.canonical) continue;
    if (!subParsed.has(optName)) continue;
    const val = subParsed.get(optName);
    if (optDef.type === "boolean") {
      if (val === true) forwardArgs.push(optName);
    } else if (optDef.variadic) {
      for (const item of val) {
        forwardArgs.push(`${optName}=${item}`);
      }
    } else {
      forwardArgs.push(`${optName}=${val}`);
    }
  }

  // 10d. Injected policy defaults (`--ttl=...`, `--min-balance=...`).
  forwardArgs.push(...injected);

  // 10e. Wrapper-generated `--` separator before positionals so Commander never
  // interprets positional tokens as flags.
  if (positionals.length > 0) {
    forwardArgs.push("--", ...positionals);
  }

  const requiresToken =
    !TOKEN_OPTIONAL_COMMANDS.has(commandKey) &&
    !(commandKey === "images" && subParsed.get("--base") === true);

  return {
    commandKey,
    requiresToken,
    forwardArgs,
    injected,
    wantsJson,
  };
}

const ALLOWED_INHERITED_ENV_KEYS = [
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TZ",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLORTERM",
];

/**
 * Build a strictly allowlisted environment for the upstream `autodl` child process.
 *
 * Security invariants:
 * - Never inherits NODE_OPTIONS, XDG_CONFIG_HOME, AUTODL_NO_SWEEP, AUTODL_MIN_BALANCE,
 *   HTTP_PROXY/HTTPS_PROXY, or host Git tokens (unless explicitly enabled in policy.json).
 * - Always forces `AUTODL_BASE_URL` to `https://api.autodl.com`.
 * - Always pins `HOME` and `AUTODL_CONFIG_DIR` to the real OS user's home directory.
 */
export function buildChildEnv(
  baseEnv = process.env,
  { token = null, policy = DEFAULT_POLICY, home = realUserHome() } = {},
) {
  const childEnv = {};

  for (const key of ALLOWED_INHERITED_ENV_KEYS) {
    const val = baseEnv?.[key];
    if (typeof val === "string") {
      childEnv[key] = val;
    }
  }

  if (policy.allowGitTokenForwarding === true) {
    for (const key of ["GIT_TOKEN", "GITHUB_TOKEN", "GITEE_TOKEN"]) {
      const val = baseEnv?.[key];
      if (typeof val === "string") {
        childEnv[key] = val;
      }
    }
  }

  // Always force real home, fixed upstream config dir, and fixed official API base URL.
  childEnv.HOME = home;
  childEnv.AUTODL_CONFIG_DIR = upstreamConfigDir(home);
  childEnv.AUTODL_BASE_URL = OFFICIAL_BASE_URL;

  if (token) {
    childEnv.AUTODL_TOKEN = token;
  }

  return childEnv;
}
