#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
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
import { locateUpstreamCli, SKILL_ROOT } from "./lib/locate.mjs";
import {
  buildChildEnv,
  EXIT_CODE,
  evaluatePolicy,
  loadPolicy,
  PolicyError,
  policyFilePath,
} from "./lib/policy.mjs";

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
      "本地管理命令（由人工在终端运行）：",
      "  doctor [--json]                  检查 Node、上游 CLI、Token 状态与安全策略",
      "  policy [--json]                  查看当前生效的安全护栏上限",
      "  auth set [--stdin] [--file]      安全保存 AutoDL Token（macOS 默认存 Keychain）",
      "  auth status [--json]             查看 Token 配置状态（不输出明文）",
      "  auth clear [--json]              清除本地保存的 Token",
      "",
      "允许转发给 AutoDL-cli 的命令（推荐加 --json）：",
      "  只读：account / whoami / ls / info / stock / gpus / regions / images / guard list / guard sweep / files ls / queue ls",
      "  计算：create / start / stop / exec / push / pull / run / deploy / guard ttl / guard idle / image save",
      "  释放：rm / release（有条件放行：须先 stop 关机，且显式传 --confirm-downloaded --confirm-no-reuse --yes，禁用 --force）",
      "  文件：files mkdir / files mv / queue add / queue resume / queue cancel / queue resolve",
      "",
      "安全护栏（代码层强制执行）：",
      "  • 禁用危险/交互命令：files rm / guard cancel / ssh / tui / mcp / login / logout",
      "  • 禁用危险参数：--token / --base-url / --no-sweep / --show-password / --git-token / --on-finish release / rm --force",
      "  • 禁用无 TTL 开机：exec / push / pull / files 的 --start",
      "  • 自动补全并限制 TTL（默认 2h，上限 4h）、GPU 数量（≤1）、系统盘扩容（≤100GB）、余额下限（≥¥5）",
      "  • 隔离本机 GITHUB_TOKEN / GIT_TOKEN / GITEE_TOKEN，并拦截敏感目录上传/覆盖",
      "",
    ].join("\n"),
  );
}

function getUpstreamVersion(target) {
  try {
    const res = spawnSync(target.command, [...target.prefixArgs, "--version"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (res.status === 0) return res.stdout.trim();
  } catch {
    // Ignore version probe errors.
  }
  return null;
}

async function handleDoctor(wantsJson) {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const nodeOk = nodeMajor >= 22;
  const upstream = locateUpstreamCli();
  const upstreamVersion = upstream.found ? getUpstreamVersion(upstream) : null;
  const policy = loadPolicy();

  let tokenInfo = null;
  let tokenError = null;
  try {
    tokenInfo = resolveStoredToken();
  } catch (err) {
    tokenError = err.message;
  }

  const ready = nodeOk && upstream.found && Boolean(tokenInfo) && !tokenError;
  const report = {
    ready,
    wrapperVersion: PKG.version,
    node: { version: process.versions.node, ok: nodeOk, required: ">=22" },
    upstream: upstream.found
      ? { ok: true, source: upstream.source, path: upstream.path, version: upstreamVersion }
      : { ok: false, error: upstream.error },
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
    policy,
    policyFile: policyFilePath(),
  };

  emitOutput(wantsJson, report, () => {
    process.stdout.write(`AutoDL Safe CLI 自检 (v${PKG.version})\n`);
    process.stdout.write(`  Node.js:  ${process.versions.node} ${nodeOk ? "✔" : "✖ (需 >=22)"}\n`);
    process.stdout.write(
      `  上游 CLI: ${
        upstream.found
          ? `✔ ${upstreamVersion ?? "unknown"} (${upstream.source})`
          : `✖ ${upstream.error}`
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
      `  安全护栏: 默认 TTL ${policy.defaultTtl} · 上限 ${policy.maxTtl} · GPU ≤${policy.maxGpus} · 扩容 ≤${policy.maxDiskGb}GB · 余额 ≥¥${policy.minBalanceYuan}\n`,
    );
  });

  process.exitCode = ready ? EXIT_CODE.OK : EXIT_CODE.GENERIC;
}

async function handleAuth(subArgs, wantsJson) {
  const action = subArgs.find((a) => !a.startsWith("-"));
  if (action === "status") {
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
          storageDefault: process.platform === "darwin" ? `keychain:${KEYCHAIN_SERVICE}` : fallbackTokenPath(),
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
    if (subArgs.some((a) => a === "--token" || a.startsWith("--token="))) {
      throw new PolicyError(
        "禁止通过 `--token` 参数传入 Token，避免进入 shell 历史与进程列表。",
        "请直接运行 `node scripts/autodl-safe.mjs auth set` 交互输入，或通过管道使用 `--stdin`。",
      );
    }
    const useStdin = subArgs.includes("--stdin");
    const forceFile = subArgs.includes("--file");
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
    if (process.platform === "darwin" && !forceFile) {
      writeKeychainToken(token);
      storage = "keychain";
      location = `macOS Keychain (service: ${KEYCHAIN_SERVICE})`;
    } else {
      location = writeFileToken(token);
      storage = "file";
    }

    emitOutput(
      wantsJson,
      { saved: true, storage, location, maskedToken: redactToken(token) },
      () => {
        process.stdout.write(`✔ Token 已安全保存到 ${location}（${redactToken(token)}）\n`);
      },
    );
    return;
  }

  if (action === "clear") {
    const clearedKeychain = deleteKeychainToken();
    const clearedFile = deleteFileToken();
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

async function main() {
  const argv = process.argv.slice(2);
  const sepIndex = argv.indexOf("--");
  const headArgs = sepIndex >= 0 ? argv.slice(0, sepIndex) : argv;
  const wantsJson = headArgs.includes("--json");
  const firstPositionalIndex = headArgs.findIndex((a) => !a.startsWith("-"));
  const firstCmd = firstPositionalIndex >= 0 ? headArgs[firstPositionalIndex] : null;

  if (
    argv.length === 0 ||
    firstCmd === "help" ||
    (!firstCmd && (headArgs.includes("-h") || headArgs.includes("--help")))
  ) {
    printHelp();
    return;
  }
  if (!firstCmd && (headArgs.includes("-v") || headArgs.includes("--version"))) {
    process.stdout.write(`${PKG.version}\n`);
    return;
  }

  try {
    if (firstCmd === "doctor") {
      await handleDoctor(wantsJson);
      return;
    }
    if (firstCmd === "policy") {
      const policy = loadPolicy();
      emitOutput(wantsJson, { policyFile: policyFilePath(), policy }, () => {
        process.stdout.write(`${JSON.stringify({ policyFile: policyFilePath(), policy }, null, 2)}\n`);
      });
      return;
    }
    if (firstCmd === "auth") {
      const rest = argv.filter((_, idx) => idx !== firstPositionalIndex);
      await handleAuth(rest, wantsJson);
      return;
    }

    const policy = loadPolicy();
    const decision = evaluatePolicy(argv, policy);

    const upstream = locateUpstreamCli();
    if (!upstream.found) {
      throw new PolicyError(upstream.error, `在 ${SKILL_ROOT} 运行 \`npm install\` 后重试。`, {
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
    const exitCode = await new Promise((resolveExit, reject) => {
      const child = spawn(upstream.command, [...upstream.prefixArgs, ...decision.forwardArgs], {
        stdio: "inherit",
        env: childEnv,
      });

      const forwardSignal = (sig) => {
        if (!child.killed) child.kill(sig);
      };
      process.on("SIGINT", forwardSignal);
      process.on("SIGTERM", forwardSignal);

      child.on("error", (err) => {
        process.off("SIGINT", forwardSignal);
        process.off("SIGTERM", forwardSignal);
        reject(err);
      });
      child.on("close", (code, signal) => {
        process.off("SIGINT", forwardSignal);
        process.off("SIGTERM", forwardSignal);
        if (signal) resolveExit(128);
        else resolveExit(code ?? 1);
      });
    });

    process.exitCode = exitCode;
  } catch (err) {
    emitFailure(wantsJson, err);
  }
}

await main();
