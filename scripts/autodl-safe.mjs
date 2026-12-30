#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildAuthSetPayload,
  checkFileTokenShadowed,
  deleteFileToken,
  deleteKeychainToken,
  fallbackTokenPath,
  KEYCHAIN_SERVICE,
  promptHidden,
  readStdinTrimmed,
  redactToken,
  resolveStoredToken,
  writeFileToken,
  writeKeychainToken,
} from "./lib/auth.mjs";
import {
  EXPECTED_UPSTREAM_PACKAGE,
  EXPECTED_UPSTREAM_VERSION,
  locateUpstreamCli,
  SKILL_ROOT,
} from "./lib/locate.mjs";
import {
  buildChildEnv,
  DEFAULT_POLICY,
  EXIT_CODE,
  evaluatePolicy,
  loadPolicy,
  OFFICIAL_BASE_URL,
  PolicyError,
  policyFilePath,
} from "./lib/policy.mjs";
import {
  emitRetryResultAsync,
  printRetryCreateHelp,
  runRetryCreate,
} from "./lib/retry.mjs";
import { spawnForwardedChildDetailed } from "./lib/runner.mjs";

const PKG = JSON.parse(readFileSync(join(SKILL_ROOT, "package.json"), "utf8"));

function emitOutput(wantsJson, payload, humanFn) {
  if (wantsJson) {
    process.stdout.write(`${JSON.stringify({ ok: true, data: payload }, null, 2)}\n`);
    return;
  }
  humanFn();
}

function emitFailure(wantsJson, err) {
  const code = err instanceof PolicyError ? err.code : "GENERIC";
  const exitCode = err instanceof PolicyError ? err.exitCode : EXIT_CODE.GENERIC;
  const hint = err instanceof PolicyError ? err.hint : undefined;
  const message = err instanceof Error ? err.message : String(err);

  if (wantsJson) {
    process.stdout.write(
      `${JSON.stringify(
        { ok: false, error: { code, message, ...(hint ? { hint } : {}) } },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stderr.write(`✖ ${message}\n`);
    if (hint) process.stderr.write(`  ${hint}\n`);
  }
  process.exitCode = exitCode;
}

function printHelp() {
  process.stdout.write(
    [
      `autodl-safe v${PKG.version} — AutoDL-cli 安全薄封装（面向 Agent Skill 与命令行）`,
      "",
      "用法：",
      "  node scripts/autodl-safe.mjs <command> [options]",
      "",
      "本地管理与增强命令（auth 须由人工在终端运行）：",
      "  doctor [--json]                  检查 Node、锁定上游 CLI (0.3.1)、Token 状态与安全策略",
      "  policy [--json]                  查看当前生效的安全护栏上限",
      "  auth set [--stdin] [--file]      安全保存 AutoDL Token（macOS 默认存 Keychain）",
      "  auth status [--json]             查看 Token 配置状态（不输出明文）",
      "  auth clear [--json]              清除本地保存的 Token",
      "  retry-create (--gpu <spec> | --gpu-candidates <csv>) [options] --confirm-billing [--json]",
      "                                   有上限轮询抢卡（仅对 NO_STOCK 重试；默认 15s/10m，硬限 10s–30m，中断自动清理）",
      "",
      "允许转发给 AutoDL-cli 的命令（推荐加 --json）：",
      "  只读：account / whoami / ls / info / stock / gpus / regions / images / guard list / files ls / queue ls",
      "  计费：create / start / run / deploy（均须显式附加 --confirm-billing，并自动补全/限制 TTL）",
      "  运维：stop / exec / push / guard ttl / guard idle / guard sweep / image save",
      "  释放：rm / release（有条件放行：须先 stop 确认 shutdown，且显式传 --confirm-downloaded --confirm-no-reuse --yes，禁用 --force）",
      "  文件：files mkdir / files mv / queue add / queue resume / queue cancel / queue resolve",
      "",
      "安全护栏（代码层强制执行）：",
      "  • 禁用危险/交互/不安全命令：pull / files rm / guard cancel / ssh / tui / mcp / login / logout",
      "  • 禁用危险参数：--token / --base-url / --no-sweep / --show-password / --git-token / --on-finish release / rm --force / run --pull",
      "  • 禁用无 TTL 开机：exec / push / files 的 --start",
      `  • API 地址固定为 ${OFFICIAL_BASE_URL}；子进程采用环境变量白名单，隔离宿主 Git Token 与 NODE_OPTIONS`,
      "  • 严格按上游 Schema 重建规范参数（--opt=val + --），防解析差异绕过",
      "  • 下载目录限定于当前项目工作目录内，禁止覆盖敏感路径或本 Skill 目录",
      "",
    ].join("\n"),
  );
}

function getUpstreamVersion(target) {
  try {
    const res = spawnSync(target.command, [...target.prefixArgs, "--version"], {
      encoding: "utf8",
      timeout: 5000,
      env: buildChildEnv(process.env, { policy: DEFAULT_POLICY }),
    });
    if (res.status === 0) return res.stdout.trim();
  } catch {
    // Ignore version probe errors.
  }
  return null;
}

function parseSimpleLocalFlags(args, allowedFlags, commandLabel) {
  const seen = new Set();
  for (const token of args) {
    if (!allowedFlags.has(token)) {
      throw new PolicyError(
        `命令 \`${commandLabel}\` 不支持参数 "${token}"`,
        `允许参数：${allowedFlags.size > 0 ? [...allowedFlags].join(" / ") : "无"}`,
        { code: "USAGE", exitCode: EXIT_CODE.USAGE },
      );
    }
    if (seen.has(token)) {
      throw new PolicyError(`命令 \`${commandLabel}\` 包含重复参数 "${token}"`, undefined, {
        code: "USAGE",
        exitCode: EXIT_CODE.USAGE,
      });
    }
    seen.add(token);
  }
  return seen;
}

async function handleDoctor(args) {
  const flags = parseSimpleLocalFlags(args, new Set(["--json"]), "doctor");
  const wantsJson = flags.has("--json");

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const nodeOk = nodeMajor >= 22;
  const upstream = locateUpstreamCli();
  const upstreamVersion = upstream.found ? getUpstreamVersion(upstream) : null;
  const upstreamVersionOk = upstream.found && upstreamVersion === EXPECTED_UPSTREAM_VERSION;

  let policy = null;
  let policyError = null;
  try {
    policy = loadPolicy();
  } catch (err) {
    policyError = err instanceof Error ? err.message : String(err);
  }

  let tokenInfo = null;
  let tokenError = null;
  try {
    tokenInfo = resolveStoredToken();
  } catch (err) {
    tokenError = err instanceof Error ? err.message : String(err);
  }

  const ready =
    nodeOk && upstreamVersionOk && Boolean(policy) && !policyError && Boolean(tokenInfo) && !tokenError;

  const report = {
    ready,
    wrapperVersion: PKG.version,
    officialBaseUrl: OFFICIAL_BASE_URL,
    node: { version: process.versions.node, ok: nodeOk, required: ">=22" },
    upstream: upstream.found
      ? {
          ok: upstreamVersionOk,
          source: upstream.source,
          path: upstream.path,
          version: upstreamVersion,
          expectedVersion: EXPECTED_UPSTREAM_VERSION,
          ...(upstreamVersionOk
            ? {}
            : {
                error: `运行版本 (${upstreamVersion ?? "unknown"}) 与锁定版本 (${EXPECTED_UPSTREAM_VERSION}) 不一致`,
              }),
        }
      : { ok: false, error: upstream.error, expectedVersion: EXPECTED_UPSTREAM_VERSION },
    auth: tokenError
      ? { configured: false, error: tokenError }
      : tokenInfo
        ? {
            configured: true,
            source: tokenInfo.source,
            maskedToken: redactToken(tokenInfo.token),
          }
        : {
            configured: false,
            hint: "由人工在终端运行 `node scripts/autodl-safe.mjs auth set` 保存 AutoDL 开发者 Token",
          },
    policy: policyError ? null : policy,
    ...(policyError ? { policyError } : {}),
    policyFile: policyFilePath(),
  };

  emitOutput(wantsJson, report, () => {
    process.stdout.write(`AutoDL Safe CLI 自检 (v${PKG.version})\n`);
    process.stdout.write(`  Node.js:  ${process.versions.node} ${nodeOk ? "✔" : "✖ (需 >=22)"}\n`);
    process.stdout.write(
      `  上游 CLI: ${
        upstreamVersionOk
          ? `✔ ${EXPECTED_UPSTREAM_PACKAGE}@${upstreamVersion} (${upstream.source})`
          : `✖ ${upstream.found ? report.upstream.error : upstream.error}`
      }\n`,
    );
    process.stdout.write(
      `  凭证状态: ${
        tokenError
          ? `✖ ${tokenError}`
          : tokenInfo
            ? `✔ 已配置 (${tokenInfo.source}, ${redactToken(tokenInfo.token)})`
            : "✖ 未配置（请由人工运行 auth set）"
      }\n`,
    );
    process.stdout.write(
      `  安全护栏: ${
        policyError
          ? `✖ ${policyError}`
          : `默认 TTL ${policy.defaultTtl} · 上限 ${policy.maxTtl} · GPU ≤${policy.maxGpus} · 扩容 ≤${policy.maxDiskGb}GB · 余额 ≥¥${policy.minBalanceYuan} · API ${OFFICIAL_BASE_URL}`
      }\n`,
    );
  });

  process.exitCode = ready ? EXIT_CODE.OK : EXIT_CODE.GENERIC;
}

async function handlePolicy(args) {
  const flags = parseSimpleLocalFlags(args, new Set(["--json"]), "policy");
  const wantsJson = flags.has("--json");
  const policy = loadPolicy();
  const payload = { policyFile: policyFilePath(), officialBaseUrl: OFFICIAL_BASE_URL, policy };
  emitOutput(wantsJson, payload, () => {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  });
}

async function handleAuth(rest) {
  const action = rest[0];
  const restFlags = rest.slice(1);

  if (action === "status") {
    const flags = parseSimpleLocalFlags(restFlags, new Set(["--json"]), "auth status");
    const wantsJson = flags.has("--json");
    const info = resolveStoredToken();
    const data = info
      ? {
          configured: true,
          source: info.source,
          maskedToken: redactToken(info.token),
          ...(info.path ? { path: info.path } : {}),
        }
      : {
          configured: false,
          storageDefault:
            process.platform === "darwin" ? `keychain:${KEYCHAIN_SERVICE}` : fallbackTokenPath(),
        };
    emitOutput(wantsJson, data, () => {
      if (data.configured) {
        process.stdout.write(`✔ Token 已配置（来源：${data.source}，预览：${data.maskedToken}）\n`);
      } else {
        process.stdout.write(
          "未配置 Token。请由人工在终端运行 `node scripts/autodl-safe.mjs auth set`。\n",
        );
      }
    });
    return;
  }

  if (action === "set") {
    if (restFlags.some((a) => a === "--token" || a.startsWith("--token="))) {
      throw new PolicyError(
        "禁止通过 `--token` 参数传入 Token，避免进入 shell 历史与进程列表。",
        "请直接运行 `node scripts/autodl-safe.mjs auth set` 交互输入，或通过管道使用 `--stdin`。",
      );
    }
    const flags = parseSimpleLocalFlags(
      restFlags,
      new Set(["--stdin", "--file", "--json"]),
      "auth set",
    );
    const wantsJson = flags.has("--json");
    const useStdin = flags.has("--stdin");
    const forceFile = flags.has("--file");

    const token = useStdin
      ? await readStdinTrimmed()
      : await promptHidden("请粘贴 AutoDL 开发者 Token（输入不回显）：");

    if (!token) {
      throw new PolicyError("Token 不能为空", "请重新运行 `auth set` 并输入有效 Token。", {
        code: "USAGE",
        exitCode: EXIT_CODE.USAGE,
      });
    }

    let storage;
    let location;
    let shadowedByKeychain = false;
    let warning;

    if (process.platform === "darwin" && !forceFile) {
      writeKeychainToken(token);
      storage = "keychain";
      location = `macOS Keychain (service: ${KEYCHAIN_SERVICE})`;
    } else {
      location = writeFileToken(token);
      storage = "file";
      if (forceFile) {
        try {
          if (checkFileTokenShadowed()) {
            shadowedByKeychain = true;
            warning =
              "警告：检测到 macOS Keychain 中已存在 Token；运行时 Keychain 优先级高于文件，本次写入的文件 Token 不会生效。请先运行 `auth clear` 清除 Keychain，或去掉 `--file` 直接更新 Keychain。";
          }
        } catch (kcErr) {
          warning = `警告：文件 Token 已保存，但无法检查 macOS Keychain 状态（${kcErr.message}）；若 Keychain 中已有条目可能会遮蔽本次文件配置。`;
        }
      }
    }

    emitOutput(
      wantsJson,
      buildAuthSetPayload({
        storage,
        location,
        token,
        shadowedByKeychain,
        warning,
      }),
      () => {
        process.stdout.write(`✔ Token 已安全保存到 ${location}（${redactToken(token)}）\n`);
        if (warning) {
          process.stderr.write(`⚠ ${warning}\n`);
        }
      },
    );
    return;
  }

  if (action === "clear") {
    const flags = parseSimpleLocalFlags(restFlags, new Set(["--json"]), "auth clear");
    const wantsJson = flags.has("--json");
    let clearedKeychain = false;
    let keychainError = null;
    try {
      clearedKeychain = deleteKeychainToken();
    } catch (err) {
      keychainError = err instanceof Error ? err.message : String(err);
    }
    const clearedFile = deleteFileToken();

    if (keychainError) {
      throw new PolicyError(
        clearedFile
          ? `已删除文件 Token，但清除 macOS Keychain 失败：${keychainError}`
          : `清除 macOS Keychain 失败：${keychainError}`,
        "请解锁 macOS Keychain 后重新运行 `auth clear`。",
        { code: "GENERIC", exitCode: EXIT_CODE.GENERIC },
      );
    }

    emitOutput(
      wantsJson,
      { cleared: clearedKeychain || clearedFile, clearedKeychain, clearedFile },
      () => {
        if (clearedKeychain || clearedFile) {
          process.stdout.write("✔ 已清除 autodl-safe 保存的 Token。\n");
        } else {
          process.stdout.write("未找到由 autodl-safe 保存的 Token。\n");
        }
      },
    );
    return;
  }

  throw new PolicyError(
    `未知的 auth 子命令：${action ?? "(空)"}`,
    "支持：auth set / auth status / auth clear",
    { code: "USAGE", exitCode: EXIT_CODE.USAGE },
  );
}

function detectJsonForErrors(argv) {
  const sepIndex = argv.indexOf("--");
  const head = sepIndex >= 0 ? argv.slice(0, sepIndex) : argv;
  return head.includes("--json");
}

async function main() {
  const argv = process.argv.slice(2);
  const wantsJsonOnError = detectJsonForErrors(argv);

  // Strict top-level help/version dispatch — never match mixed flags like `--token x --help`.
  if (
    argv.length === 0 ||
    (argv.length === 1 && (argv[0] === "help" || argv[0] === "-h" || argv[0] === "--help"))
  ) {
    printHelp();
    return;
  }
  if (argv.length === 1 && (argv[0] === "-v" || argv[0] === "--version")) {
    process.stdout.write(`${PKG.version}\n`);
    return;
  }

  try {
    // Support `--json doctor` / `doctor --json` cleanly while keeping local dispatch strict.
    const firstNonJson = argv.find((a) => a !== "--json");
    const firstNonJsonIdx = argv.indexOf(firstNonJson);

    if (firstNonJson === "doctor" && (firstNonJsonIdx === 0 || (firstNonJsonIdx === 1 && argv[0] === "--json"))) {
      const rest = argv.filter((_, idx) => idx !== firstNonJsonIdx);
      await handleDoctor(rest);
      return;
    }
    if (firstNonJson === "policy" && (firstNonJsonIdx === 0 || (firstNonJsonIdx === 1 && argv[0] === "--json"))) {
      const rest = argv.filter((_, idx) => idx !== firstNonJsonIdx);
      await handlePolicy(rest);
      return;
    }
    if (firstNonJson === "auth" && (firstNonJsonIdx === 0 || (firstNonJsonIdx === 1 && argv[0] === "--json"))) {
      // Preserve action order for `auth <subcommand> [flags]` and move leading `--json` into flags.
      const rest =
        firstNonJsonIdx === 1 ? [...argv.slice(2), "--json"] : argv.slice(1);
      await handleAuth(rest);
      return;
    }

    const policy = loadPolicy();
    const decision = evaluatePolicy(argv, policy);

    if (decision.commandKey === "retry-create" && decision.isHelp) {
      printRetryCreateHelp();
      return;
    }

    const upstream = locateUpstreamCli();
    if (!upstream.found) {
      throw new PolicyError(upstream.error, `在 ${SKILL_ROOT} 运行 \`npm ci\` 后重试。`, {
        code: "GENERIC",
        exitCode: EXIT_CODE.GENERIC,
      });
    }

    let token = null;
    if (decision.requiresToken) {
      const resolved = resolveStoredToken();
      if (!resolved) {
        throw new PolicyError(
          "未找到 AutoDL 开发者 Token。",
          "请由人工在终端运行 `node scripts/autodl-safe.mjs auth set` 将 Token 存入 Keychain（或设置 AUTODL_TOKEN 环境变量）。",
          { code: "AUTH_MISSING", exitCode: EXIT_CODE.AUTH },
        );
      }
      token = resolved.token;
    }

    const childEnv = buildChildEnv(process.env, { token, policy });

    if (decision.commandKey === "retry-create") {
      // Issue 3: absorb any late post-cleanup EPIPE/EIO/ECANCELED during process teardown so a
      // closing reader right after cleanup never turns exit 143 into an uncaught exit 1.
      const swallowLatePipeError = (err) => {
        if (err?.code === "EPIPE" || err?.code === "EIO" || err?.code === "ECANCELED") return;
      };
      process.stdout.on("error", swallowLatePipeError);
      process.stderr.on("error", swallowLatePipeError);

      const retryResult = await runRetryCreate(decision.retryPlan, {
        upstream,
        childEnv,
        policy,
        wantsJson: decision.wantsJson,
        emitFinalOutput: true,
      });

      let emitOutcome = { delivered: Boolean(retryResult.emitted), aborted: false };
      let emitAbortExitCode = null;
      if (!retryResult.emitted) {
        const emitAc = new AbortController();
        const emitSignalHandlers = new Map();
        if (retryResult.mayHaveLiveInstance) {
          for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) {
            const fn = () => {
              emitAbortExitCode = sig === "SIGINT" ? 130 : 143;
              emitAc.abort(sig);
            };
            emitSignalHandlers.set(sig, fn);
            process.on(sig, fn);
          }
        }
        try {
          emitOutcome = await emitRetryResultAsync(decision.wantsJson, retryResult, {
            signal: retryResult.mayHaveLiveInstance ? emitAc.signal : undefined,
          });
        } finally {
          for (const [sig, fn] of emitSignalHandlers) {
            process.off(sig, fn);
          }
        }
      }

      if (emitOutcome.aborted && emitAbortExitCode !== null) {
        process.exit(emitAbortExitCode);
      }

      const hasPendingStdout = (process.stdout.writableLength ?? 0) > 0;
      const hasPendingStderr = (process.stderr.writableLength ?? 0) > 0;
      // Never drop pending output carrying a live instance's UUID / runName.
      // When cleanup is finished (no live instance left), exit cleanly even if a pipe is full.
      if (!retryResult.ok && !retryResult.mayHaveLiveInstance && (hasPendingStdout || hasPendingStderr)) {
        process.exit(retryResult.exitCode);
      }
      if ((retryResult.ok || retryResult.mayHaveLiveInstance) && !hasPendingStdout && hasPendingStderr) {
        process.exit(retryResult.exitCode);
      }
      process.exitCode = retryResult.exitCode;
      return;
    }

    const runResult = await spawnForwardedChildDetailed(
      upstream.command,
      [...upstream.prefixArgs, ...decision.forwardArgs],
      { env: childEnv },
    );

    const isBillingCmd =
      decision.commandKey === "create" ||
      decision.commandKey === "start" ||
      decision.commandKey === "run" ||
      decision.commandKey === "deploy";

    if (runResult.terminatedBySignal && isBillingCmd) {
      const msg = `计费命令 \`${decision.commandKey}\` 被信号 ${runResult.terminatedBySignal} 终止，实例可能仍在运行计费。`;
      const hint =
        "请立即运行 `node \"<SKILL_ROOT>/scripts/autodl-safe.mjs\" ls --json` 检查是否有残留运行中实例，并执行 `stop <id> --json` 直至状态为 shutdown。";
      if (decision.wantsJson) {
        process.stdout.write(
          `${JSON.stringify({ ok: false, error: { code: "INTERRUPTED", message: msg, hint } }, null, 2)}\n`,
        );
      } else {
        process.stderr.write(`✖ ${msg}\n  ${hint}\n`);
      }
    }

    process.exitCode = runResult.exitCode;
  } catch (err) {
    emitFailure(wantsJsonOnError, err);
  }
}

await main();
