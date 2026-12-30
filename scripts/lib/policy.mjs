import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { safeConfigDir } from "./auth.mjs";

export const EXIT_CODE = {
  OK: 0,
  GENERIC: 1,
  USAGE: 2,
  AUTH: 3,
  NOT_FOUND: 4,
  GUARD_BLOCKED: 5,
};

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
  allowedGpus: null, // null = any Pro GPU spec; or array of normalized aliases/ids
  allowRelease: true, // conditional `rm` requiring prior `stop` + explicit confirm flags
  allowGitTokenForwarding: false,
  allowCustomBaseUrl: false,
  customBaseUrl: null,
});

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/i;
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 };

export function parseDurationSeconds(input, { bareUnit = "m" } = {}) {
  if (typeof input !== "string" || !input.trim()) return null;
  const match = DURATION_PATTERN.exec(input.trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] ?? bareUnit).toLowerCase();
  const factor = UNIT_SECONDS[unit];
  if (!Number.isFinite(value) || !factor) return null;
  const seconds = Math.round(value * factor);
  return seconds > 0 ? seconds : null;
}

export function policyFilePath(home) {
  return join(safeConfigDir(home), "policy.json");
}

/**
 * Load optional human-edited policy overrides from `~/.config/autodl-safe/policy.json`.
 * Deliberately ignores environment variables for raising limits so an agent cannot
 * weaken guardrails by prefixing `MAX_TTL=999h` on a single shell invocation.
 */
export function loadPolicy(home) {
  const policy = { ...DEFAULT_POLICY };
  const file = policyFilePath(home);
  if (!existsSync(file)) return policy;

  const st = statSync(file);
  if (process.platform !== "win32" && (st.mode & 0o022) !== 0) {
    throw new PolicyError(
      `安全策略文件 ${file} 权限过宽（允许组或其他用户写入），已拒绝加载`,
      "请运行 chmod 600 或 chmod 644 收紧策略文件权限。",
    );
  }

  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new PolicyError(
      `安全策略文件 ${file} JSON 解析失败：${err.message}`,
      "修复 JSON 格式，或删除该文件恢复默认安全策略。",
    );
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return policy;

  if (typeof raw.maxTtl === "string") {
    const sec = parseDurationSeconds(raw.maxTtl);
    if (sec && sec <= HARD_CEILINGS.maxTtlSeconds) policy.maxTtl = raw.maxTtl.trim();
  }
  if (typeof raw.defaultTtl === "string") {
    const defSec = parseDurationSeconds(raw.defaultTtl);
    const maxSec = parseDurationSeconds(policy.maxTtl);
    if (defSec && maxSec && defSec <= maxSec) policy.defaultTtl = raw.defaultTtl.trim();
  }
  if (Number.isInteger(raw.maxGpus) && raw.maxGpus >= 1 && raw.maxGpus <= HARD_CEILINGS.maxGpus) {
    policy.maxGpus = raw.maxGpus;
  }
  if (
    Number.isInteger(raw.maxDiskGb) &&
    raw.maxDiskGb >= 0 &&
    raw.maxDiskGb <= HARD_CEILINGS.maxDiskGb
  ) {
    policy.maxDiskGb = raw.maxDiskGb;
  }
  if (
    typeof raw.minBalanceYuan === "number" &&
    Number.isFinite(raw.minBalanceYuan) &&
    raw.minBalanceYuan >= HARD_CEILINGS.minBalanceYuanFloor
  ) {
    policy.minBalanceYuan = raw.minBalanceYuan;
  }
  if (Array.isArray(raw.allowedGpus) && raw.allowedGpus.every((x) => typeof x === "string")) {
    policy.allowedGpus = raw.allowedGpus.map((x) => x.trim().toLowerCase()).filter(Boolean);
  }
  if (raw.allowRelease === false) {
    policy.allowRelease = false;
  }
  if (raw.allowGitTokenForwarding === true) {
    policy.allowGitTokenForwarding = true;
  }
  if (raw.allowCustomBaseUrl === true && typeof raw.customBaseUrl === "string" && raw.customBaseUrl.trim()) {
    policy.allowCustomBaseUrl = true;
    policy.customBaseUrl = raw.customBaseUrl.trim();
  }

  return policy;
}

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

/** Global flags that consume a following argument when written without `=`. */
const GLOBAL_VALUE_FLAGS = new Set(["--token", "--base-url", "--lang"]);

/** Subcommand-specific flags that consume a following argument (single or variadic). */
const SUBCOMMAND_VALUE_FLAGS = {
  ls: new Set(["--status"]),
  list: new Set(["--status"]),
  images: new Set(["--page", "--page-size"]),
  stock: new Set(["--gpu", "--region"]),
  create: new Set([
    "--gpu",
    "--num",
    "--image",
    "--cuda",
    "--region",
    "--disk",
    "--name",
    "--ttl",
    "--start-command",
    "--min-balance",
  ]),
  start: new Set(["--ttl", "--start-command"]),
  exec: new Set(["--cwd", "--timeout", "--env"]),
  push: new Set(["--ignore"]),
  pull: new Set([]),
  run: new Set([
    "--gpu",
    "--num",
    "--image",
    "--cuda",
    "--region",
    "--disk",
    "--name",
    "--ttl",
    "--sync",
    "--workdir",
    "--pull",
    "--pull-to",
    "--on-finish",
    "--timeout",
    "--min-balance",
    "--env",
  ]),
  deploy: new Set([
    "--gpu",
    "--instance",
    "--branch",
    "--dir",
    "--setup",
    "--start",
    "--git-token",
    "--num",
    "--image",
    "--region",
    "--disk",
    "--name",
    "--ttl",
    "--on-finish",
    "--timeout",
    "--min-balance",
    "--env",
  ]),
  "guard idle": new Set(["--threshold", "--samples", "--interval"]),
  "guard ttl": new Set([]),
  "guard list": new Set([]),
  "guard sweep": new Set([]),
  "image save": new Set([]),
  "files ls": new Set([]),
  "files mkdir": new Set([]),
  "files mv": new Set([]),
  "queue add": new Set([]),
  "queue ls": new Set([]),
  "queue resume": new Set([]),
  "queue cancel": new Set([]),
  "queue resolve": new Set([]),
  rm: new Set([]),
  release: new Set([]),
};

const TWO_LEVEL_GROUPS = new Set(["guard", "image", "files", "queue"]);

/** Explicit allowlist of upstream AutoDL-cli commands. Everything else is denied. */
const ALLOWED_COMMANDS = new Set([
  "account",
  "balance",
  "whoami",
  "ls",
  "list",
  "info",
  "stock",
  "gpus",
  "regions",
  "images",
  "create",
  "start",
  "stop",
  "rm",
  "release",
  "exec",
  "push",
  "pull",
  "run",
  "deploy",
  "guard ttl",
  "guard idle",
  "guard list",
  "guard sweep",
  "image save",
  "files ls",
  "files mkdir",
  "files mv",
  "queue add",
  "queue ls",
  "queue resume",
  "queue cancel",
  "queue resolve",
]);

/** Commands that can run without resolving an AutoDL API token. */
const TOKEN_OPTIONAL_COMMANDS = new Set(["gpus", "regions", "guard list"]);

const BLOCKED_EXPLANATIONS = {
  "files rm": {
    msg: "安全护栏已拦截 `files rm`：远程递归删除不可恢复。",
    hint: "如确需清理实例文件，请由人工核对后处理，或在明确范围内谨慎使用 `exec`。",
  },
  "guard cancel": {
    msg: "安全护栏已拦截 `guard cancel`：禁止取消定时自动关机（TTL）。",
    hint: "如需延长运行时长，请使用 `guard ttl <id> <时长>` 重新设置（不超过最大 TTL 上限）。",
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

/** Parse raw argv into command key, flags map, positional args, and whether --help/--json was asked. */
export function parseArgs(argv) {
  const sepIndex = argv.indexOf("--");
  const head = sepIndex >= 0 ? argv.slice(0, sepIndex) : [...argv];
  const tail = sepIndex >= 0 ? argv.slice(sepIndex) : [];

  // Pass 1: find the command (and optional 2nd-level subcommand) while skipping known global value flags.
  const positionalsWithIndices = [];
  let commandKey = null;
  let cmdParts = [];
  const flags = [];

  for (let i = 0; i < head.length; i++) {
    const token = head[i];
    if (token.startsWith("-") && token !== "-") {
      const eq = token.indexOf("=");
      const name = eq >= 0 ? token.slice(0, eq) : token;
      const inlineValue = eq >= 0 ? token.slice(eq + 1) : undefined;
      const knownValFlags =
        commandKey && SUBCOMMAND_VALUE_FLAGS[commandKey]
          ? SUBCOMMAND_VALUE_FLAGS[commandKey]
          : null;
      const expectsValue = GLOBAL_VALUE_FLAGS.has(name) || Boolean(knownValFlags?.has(name));

      if (inlineValue !== undefined) {
        flags.push({ name, value: inlineValue, index: i, hasInline: true });
      } else if (expectsValue && i + 1 < head.length && !head[i + 1].startsWith("-")) {
        flags.push({ name, value: head[i + 1], index: i, valueIndex: i + 1, hasInline: false });
        i++;
      } else {
        flags.push({ name, value: true, index: i, hasInline: false });
      }
      continue;
    }

    if (cmdParts.length === 0) {
      cmdParts.push(token);
      if (!TWO_LEVEL_GROUPS.has(token)) {
        commandKey = token;
      }
    } else if (cmdParts.length === 1 && TWO_LEVEL_GROUPS.has(cmdParts[0])) {
      cmdParts.push(token);
      commandKey = cmdParts.join(" ");
    } else {
      positionalsWithIndices.push({ value: token, index: i });
    }
  }

  if (!commandKey && cmdParts.length === 1) {
    commandKey = cmdParts[0];
  }

  const wantsJson = flags.some((f) => f.name === "--json");
  const wantsHelp = flags.some((f) => f.name === "--help" || f.name === "-h");

  return {
    commandKey,
    cmdParts,
    flags,
    positionals: positionalsWithIndices.map((p) => p.value),
    head,
    tail,
    wantsJson,
    wantsHelp,
  };
}

function getFlag(flags, name) {
  return flags.find((f) => f.name === name);
}

function getAllFlags(flags, name) {
  return flags.filter((f) => f.name === name);
}

/** Check whether a local path targets sensitive credential/system directories. */
export function assertSafeLocalPath(rawPath, { direction, home = homedir(), cwd = process.cwd() }) {
  if (!rawPath || typeof rawPath !== "string") return;
  const resolved = resolve(cwd, rawPath);
  const homeResolved = resolve(home);

  const sensitiveRoots = [
    join(homeResolved, ".ssh"),
    join(homeResolved, ".aws"),
    join(homeResolved, ".gnupg"),
    join(homeResolved, ".kube"),
    join(homeResolved, ".docker"),
    join(homeResolved, ".npmrc"),
    join(homeResolved, ".netrc"),
    join(homeResolved, ".gitconfig"),
    join(homeResolved, ".zsh_history"),
    join(homeResolved, ".bash_history"),
    join(homeResolved, ".config", "autodl-cli"),
    join(homeResolved, ".config", "autodl-safe"),
    join(homeResolved, ".config", "gh"),
    join(homeResolved, ".gemini"),
    join(homeResolved, ".codex"),
    join(homeResolved, ".claude"),
    join(homeResolved, ".claude.json"),
    join(homeResolved, "Library", "Keychains"),
    "/etc",
    "/private/etc",
    "/System",
    "/usr",
    "/bin",
    "/sbin",
  ];

  // Never allow uploading or overwriting filesystem root or the entire home directory.
  if (resolved === sep || resolved === homeResolved) {
    throw new PolicyError(
      `安全护栏已拦截${direction === "upload" ? "上传" : "下载到"}根目录或整个主目录：${resolved}`,
      "请指定具体的项目子目录或文件路径。",
    );
  }

  for (const sensitive of sensitiveRoots) {
    const norm = resolve(sensitive);
    if (resolved === norm || resolved.startsWith(`${norm}${sep}`)) {
      throw new PolicyError(
        `安全护栏已拦截访问敏感路径：${resolved}`,
        "禁止将本机凭证/系统目录上传到远端实例或被远端下载覆盖。",
      );
    }
    // Uploading a parent directory that CONTAINS sensitive dotfiles (e.g. ~/.config) is also risky.
    if (direction === "upload" && norm.startsWith(`${resolved}${sep}`)) {
      throw new PolicyError(
        `安全护栏已拦截上传包含敏感凭证目录的父路径：${resolved}`,
        "请只上传具体的代码或数据子目录，避免把凭证目录一并同步到远端。",
      );
    }
  }
}

/**
 * Evaluate raw upstream CLI arguments against the active safety policy.
 * Returns sanitized `forwardArgs` and metadata, or throws `PolicyError`.
 */
export function evaluatePolicy(
  argv,
  policy = DEFAULT_POLICY,
  { home = homedir(), cwd = process.cwd() } = {},
) {
  const parsed = parseArgs(argv);
  const { commandKey, flags, positionals, head, tail, wantsHelp } = parsed;

  if (!commandKey) {
    throw new PolicyError("未指定子命令", "运行 `node scripts/autodl-safe.mjs --help` 查看可用命令。", {
      code: "USAGE",
      exitCode: EXIT_CODE.USAGE,
    });
  }

  // 1. Check blocked commands first (even with --help, do not expose blocked commands).
  if (BLOCKED_EXPLANATIONS[commandKey]) {
    const { msg, hint } = BLOCKED_EXPLANATIONS[commandKey];
    throw new PolicyError(msg, hint);
  }

  // Handle bare two-level group without subcommand (e.g. `autodl-safe guard --help`).
  if (TWO_LEVEL_GROUPS.has(commandKey) && wantsHelp) {
    return {
      commandKey,
      requiresToken: false,
      forwardArgs: [...head, ...tail],
      injected: [],
      wantsJson: parsed.wantsJson,
    };
  }

  if (!ALLOWED_COMMANDS.has(commandKey)) {
    throw new PolicyError(
      `命令 \`${commandKey}\` 不在安全白名单中。`,
      "运行 `node scripts/autodl-safe.mjs --help` 查看允许的子命令列表。",
    );
  }

  // 2. Always block dangerous global flags regardless of command.
  if (getFlag(flags, "--token")) {
    throw new PolicyError(
      "安全护栏已拦截 `--token`：禁止通过命令行参数传递 Token。",
      "请由人工运行 `node scripts/autodl-safe.mjs auth set` 将 Token 存入 Keychain / 0600 文件。",
    );
  }
  if (getFlag(flags, "--base-url")) {
    throw new PolicyError(
      "安全护栏已拦截 `--base-url`：禁止动态覆盖 API 地址，以防止 Token 外泄。",
      "默认固定请求官方 https://api.autodl.com；如需测试自定义地址，请由人工在 ~/.config/autodl-safe/policy.json 中配置。",
    );
  }
  if (getFlag(flags, "--no-sweep")) {
    throw new PolicyError(
      "安全护栏已拦截 `--no-sweep`：禁止跳过超时实例清理检查。",
      "移除 `--no-sweep` 后重试。",
    );
  }

  // Allow `--help` on allowlisted commands without enforcing runtime flags or token.
  if (wantsHelp) {
    return {
      commandKey,
      requiresToken: false,
      forwardArgs: [...head, ...tail],
      injected: [],
      wantsJson: parsed.wantsJson,
    };
  }

  const injected = [];
  const stripIndices = new Set();
  const maxTtlSeconds = parseDurationSeconds(policy.maxTtl) ?? 4 * 3600;

  // 3. Per-command guardrails.
  if (commandKey === "rm" || commandKey === "release") {
    if (!policy.allowRelease) {
      throw new PolicyError(
        `安全护栏已拦截 \`${commandKey}\`：当前策略已禁用实例释放（allowRelease=false）。`,
        "请使用 `stop <id>` 关机停止计费，或由人工在控制台释放。",
      );
    }
    if (getFlag(flags, "--force")) {
      throw new PolicyError(
        `安全护栏已拦截 \`${commandKey} --force\`：禁止跳过关机步骤强行释放实例。`,
        "请先执行 `node scripts/autodl-safe.mjs stop <id> --json` 确认已关机，再执行带安全确认参数的 `rm`。",
      );
    }

    const confirmDownloadedFlags = getAllFlags(flags, "--confirm-downloaded");
    const confirmNoReuseFlags = getAllFlags(flags, "--confirm-no-reuse");
    const confirmYesFlags = [...getAllFlags(flags, "--yes"), ...getAllFlags(flags, "-y")];

    const missing = [];
    if (confirmDownloadedFlags.length === 0 || !confirmDownloadedFlags.every((f) => f.value === true)) {
      missing.push("--confirm-downloaded");
    }
    if (confirmNoReuseFlags.length === 0 || !confirmNoReuseFlags.every((f) => f.value === true)) {
      missing.push("--confirm-no-reuse");
    }
    if (confirmYesFlags.length === 0 || !confirmYesFlags.every((f) => f.value === true)) {
      missing.push("--yes");
    }

    if (missing.length > 0) {
      throw new PolicyError(
        `安全护栏已拦截 \`${commandKey}\`：永久释放实例会清空全部数据且不可恢复，缺少必需确认参数：${missing.join(" ")}。`,
        "请先确认：1) 所需产物已完整下载到本地并核验；2) 之后不再复用此实例（且获用户授权）；3) 已先执行 `stop <id>` 关机；随后加上 `--confirm-downloaded --confirm-no-reuse --yes` 重试。",
      );
    }

    // Strip wrapper-only confirmation flags before forwarding to upstream `autodl rm`.
    for (const f of flags) {
      if (f.name === "--confirm-downloaded" || f.name === "--confirm-no-reuse") {
        stripIndices.add(f.index);
      }
    }
  }

  if (commandKey === "info") {
    if (getFlag(flags, "--show-password")) {
      throw new PolicyError(
        "安全护栏已拦截 `info --show-password`：禁止向 Agent 输出实例 root 密码与 Jupyter Token 明文。",
        "移除 `--show-password` 即可查看脱敏后的实例详情。",
      );
    }
  }

  if (
    commandKey === "exec" ||
    commandKey === "push" ||
    commandKey === "pull" ||
    commandKey.startsWith("files ")
  ) {
    if (getFlag(flags, "--start")) {
      throw new PolicyError(
        `安全护栏已拦截 \`${commandKey} --start\`：该参数开机不会自动设置 TTL 定时关机。`,
        "请先执行 `node scripts/autodl-safe.mjs start <id> --ttl 2h --wait` 安全开机，再执行当前命令。",
      );
    }
  }

  // Commands that start or create billing instances: enforce TTL, GPU, disk, budget, and finish rules.
  if (commandKey === "create" || commandKey === "start" || commandKey === "run" || commandKey === "deploy") {
    const ttlFlag = getFlag(flags, "--ttl");
    if (!ttlFlag) {
      injected.push("--ttl", policy.defaultTtl);
    } else if (typeof ttlFlag.value !== "string") {
      throw new PolicyError("`--ttl` 缺少时长参数", `例如：--ttl ${policy.defaultTtl}`, {
        code: "USAGE",
        exitCode: EXIT_CODE.USAGE,
      });
    } else {
      const sec = parseDurationSeconds(ttlFlag.value);
      if (!sec) {
        throw new PolicyError(`无法解析 --ttl "${ttlFlag.value}"`, "示例格式：30m、2h、4h。", {
          code: "USAGE",
          exitCode: EXIT_CODE.USAGE,
        });
      }
      if (sec > maxTtlSeconds) {
        throw new PolicyError(
          `安全护栏已拦截：--ttl ${ttlFlag.value} 超过上限 ${policy.maxTtl}。`,
          `请将 --ttl 控制在 ${policy.maxTtl} 以内（或在 ~/.config/autodl-safe/policy.json 由人工调高 maxTtl）。`,
        );
      }
    }
  }

  if (commandKey === "guard ttl") {
    const durationArg = positionals[1];
    if (durationArg) {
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
  }

  if (commandKey === "create" || commandKey === "run" || commandKey === "deploy") {
    const numFlag = getFlag(flags, "--num");
    if (numFlag) {
      const n = Number(numFlag.value);
      if (!Number.isInteger(n) || n < 1 || n > policy.maxGpus) {
        throw new PolicyError(
          `安全护栏已拦截：--num ${numFlag.value} 超出允许范围（1–${policy.maxGpus}）。`,
          `当前策略单实例最多允许 ${policy.maxGpus} 张 GPU；如需多卡请由人工修改 ~/.config/autodl-safe/policy.json。`,
        );
      }
    }

    const diskFlag = getFlag(flags, "--disk");
    if (diskFlag) {
      const gb = Number(diskFlag.value);
      if (!Number.isInteger(gb) || gb < 0 || gb > policy.maxDiskGb) {
        throw new PolicyError(
          `安全护栏已拦截：--disk ${diskFlag.value} 超出允许范围（0–${policy.maxDiskGb} GB）。`,
          `当前策略系统盘扩容上限为 ${policy.maxDiskGb} GB。`,
        );
      }
    }

    const gpuFlag = getFlag(flags, "--gpu");
    if (gpuFlag && Array.isArray(policy.allowedGpus) && policy.allowedGpus.length > 0) {
      const requested = String(gpuFlag.value).trim().toLowerCase();
      if (!policy.allowedGpus.includes(requested)) {
        throw new PolicyError(
          `安全护栏已拦截：GPU 规格 "${gpuFlag.value}" 不在允许列表 [${policy.allowedGpus.join(", ")}] 中。`,
          "请改用允许的 GPU 规格，或由人工更新 ~/.config/autodl-safe/policy.json。",
        );
      }
    }

    const minBalFlag = getFlag(flags, "--min-balance");
    if (!minBalFlag) {
      injected.push("--min-balance", String(policy.minBalanceYuan));
    } else {
      const yuan = Number(minBalFlag.value);
      if (!Number.isFinite(yuan) || yuan < policy.minBalanceYuan) {
        throw new PolicyError(
          `安全护栏已拦截：--min-balance ${minBalFlag.value} 低于安全下限 ¥${policy.minBalanceYuan}。`,
          `余额门槛不能低于 ¥${policy.minBalanceYuan}。`,
        );
      }
    }
  }

  if (commandKey === "run" || commandKey === "deploy") {
    const onFinish = getFlag(flags, "--on-finish");
    if (onFinish && String(onFinish.value).trim().toLowerCase() === "release") {
      throw new PolicyError(
        "安全护栏已拦截 `--on-finish release`：任务结束后不可自动永久释放实例。",
        "请使用 `--on-finish poweroff`（默认，关机停止计费且保留数据）或 `--on-finish keep`。",
      );
    }
  }

  if (commandKey === "deploy") {
    if (getFlag(flags, "--git-token")) {
      throw new PolicyError(
        "安全护栏已拦截 `--git-token`：禁止在命令行参数传递 Git 凭证（且失败时可能残留于远端 .git/config）。",
        "部署私有仓库请由人工单独操作，或在本地同步代码后改用 `run --sync` / `push`。",
      );
    }
  }

  // 4. Local path safety checks on uploads and downloads.
  if (commandKey === "push") {
    const localSource = positionals[1];
    if (localSource) assertSafeLocalPath(localSource, { direction: "upload", home, cwd });
  }
  if (commandKey === "pull") {
    const localDest = positionals[2] ?? "./autodl-output";
    assertSafeLocalPath(localDest, { direction: "download", home, cwd });
  }
  if (commandKey === "run") {
    for (const syncFlag of getAllFlags(flags, "--sync")) {
      if (typeof syncFlag.value === "string") {
        assertSafeLocalPath(syncFlag.value, { direction: "upload", home, cwd });
      }
    }
    const pullFlags = getAllFlags(flags, "--pull");
    const pullToFlags = getAllFlags(flags, "--pull-to");
    for (const pullToFlag of pullToFlags) {
      if (typeof pullToFlag.value === "string") {
        assertSafeLocalPath(pullToFlag.value, { direction: "download", home, cwd });
      }
    }
    if (pullFlags.length > 0 && pullToFlags.length === 0) {
      assertSafeLocalPath("./autodl-output", { direction: "download", home, cwd });
    }
  }
  if (commandKey === "queue add") {
    const isDownload = Boolean(getFlag(flags, "--download"));
    const source = positionals[1];
    const dest = positionals[2];
    if (isDownload) {
      if (dest) assertSafeLocalPath(dest, { direction: "download", home, cwd });
    } else if (source) {
      assertSafeLocalPath(source, { direction: "upload", home, cwd });
    }
  }

  const requiresToken =
    !TOKEN_OPTIONAL_COMMANDS.has(commandKey) &&
    !(commandKey === "images" && Boolean(getFlag(flags, "--base")));

  // Strip wrapper-only flags and insert injected flags right before `--` (or at end of head).
  const sanitizedHead =
    stripIndices.size > 0 ? head.filter((_, idx) => !stripIndices.has(idx)) : head;
  const forwardArgs = [...sanitizedHead, ...injected, ...tail];

  return {
    commandKey,
    requiresToken,
    forwardArgs,
    injected,
    wantsJson: parsed.wantsJson,
  };
}

/**
 * Build a sanitized environment for the upstream `autodl` child process.
 * Strips override variables that could weaken guardrails or leak host Git tokens.
 */
export function buildChildEnv(baseEnv, { token, policy = DEFAULT_POLICY } = {}) {
  const childEnv = { ...baseEnv };

  // Strip guardrail-bypass and exfiltration-risk env vars.
  delete childEnv.AUTODL_BASE_URL;
  delete childEnv.AUTODL_NO_SWEEP;
  delete childEnv.AUTODL_MIN_BALANCE;

  if (!policy.allowGitTokenForwarding) {
    delete childEnv.GIT_TOKEN;
    delete childEnv.GITHUB_TOKEN;
    delete childEnv.GITEE_TOKEN;
  }

  if (policy.allowCustomBaseUrl && policy.customBaseUrl) {
    childEnv.AUTODL_BASE_URL = policy.customBaseUrl;
  }

  if (token) {
    childEnv.AUTODL_TOKEN = token;
  }

  return childEnv;
}
