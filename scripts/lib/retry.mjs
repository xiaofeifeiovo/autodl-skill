import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { DEFAULT_POLICY, EXIT_CODE, evaluatePolicy } from "./policy.mjs";

export const NON_NO_STOCK_HINT =
  "建卡返回非 NO_STOCK 错误，已立即中止重试以防重复开卡；请先运行 ls --json 检查是否已有新创建的实例。";

export const TERMINAL_WAIT_FAILURE_STATUSES = new Set(["failed", "released", "releasing"]);

const DEFAULT_CANDIDATE_GAP_MS = 1_000;
const DEFAULT_WAIT_POLL_MS = 5_000;
const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_IN_FLIGHT_GRACE_MS = 15_000;
const DEFAULT_KILL_ESCALATION_MS = 2_000;
const DEFAULT_CLEANUP_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_CLEANUP_POLL_MS = 1_500;
const DEFAULT_CLEANUP_VERIFY_ATTEMPTS = 2;
const MAX_CAPTURED_BYTES = 4 * 1024 * 1024;

export function formatElapsedMs(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const parts = [`${h}h`];
    if (m) parts.push(`${m}m`);
    if (s) parts.push(`${s}s`);
    return parts.join("");
  }
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s === 0 ? `${m}m` : `${m}m${s}s`;
}

/**
 * Compute retry sleep with +/-20% jitter: intervalMs * (0.8 + 0.4 * randomFn()),
 * clamped strictly to [floor(0.8 * intervalMs), ceil(1.2 * intervalMs)].
 */
export function computeJitteredIntervalMs(intervalMs, randomFn = Math.random) {
  const rawR = Number(randomFn());
  const r = Number.isFinite(rawR) ? Math.min(1, Math.max(0, rawR)) : 0.5;
  const minMs = Math.floor(intervalMs * 0.8);
  const maxMs = Math.ceil(intervalMs * 1.2);
  const jittered = Math.round(intervalMs * (0.8 + 0.4 * r));
  return Math.min(maxMs, Math.max(minMs, jittered));
}

export function parseStrictJsonObject(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isValidCreatedUuid(uuid) {
  return typeof uuid === "string" && uuid.trim().length > 0 && !uuid.trim().startsWith("-");
}

function defaultInterruptibleSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);

  return new Promise((resolveSleep) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveSleep(false);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolveSleep(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function mapInterruptExitCode(reason) {
  if (reason === "SIGINT") return 130;
  return 143;
}

function normalizeAbortReason(reason) {
  if (typeof reason === "string" && reason.trim()) {
    const upper = reason.trim().toUpperCase();
    if (
      upper === "SIGINT" ||
      upper === "SIGTERM" ||
      upper === "SIGHUP" ||
      upper === "SIGQUIT" ||
      upper === "EPIPE" ||
      upper === "EIO"
    ) {
      return upper;
    }
    return reason.trim();
  }
  return "SIGTERM";
}

/**
 * Spawn an upstream CLI command in its own POSIX process group (`detached: true`)
 * with `stdio: ["ignore", "pipe", "pipe"]` and capture stdout/stderr without leaking
 * attempt JSON into the wrapper's stdout.
 *
 * When `abortMode === "grace"` (used for in-flight `create` POSTs), receiving an abort
 * waits up to `abortGraceMs` for the short HTTP request to settle naturally so the
 * caller learns whether a GPU UUID was created and can immediately `stop` it.
 */
export function spawnCapturedChild(
  command,
  args,
  {
    env,
    cwd,
    signal,
    abortMode = "immediate",
    abortGraceMs = DEFAULT_IN_FLIGHT_GRACE_MS,
    killEscalationMs = DEFAULT_KILL_ESCALATION_MS,
    timeoutMs = 0,
  } = {},
) {
  return new Promise((resolveRun) => {
    const isPosix = process.platform !== "win32";
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env,
      cwd,
      detached: isPosix,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let terminating = false;
    let timedOut = false;
    let graceTimer = null;
    let killTimer = null;
    let overallTimer = null;

    const sendToChild = (sig) => {
      if (isPosix && typeof child.pid === "number") {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall back to direct child signal if process group is gone.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Ignore ESRCH if child already exited.
      }
    };

    const terminateChild = () => {
      if (settled || terminating) return;
      terminating = true;
      timedOut = true;
      sendToChild("SIGTERM");
      killTimer = setTimeout(() => {
        if (!settled) sendToChild("SIGKILL");
      }, killEscalationMs);
    };

    const onAbort = () => {
      if (settled) return;
      if (abortMode === "grace") {
        if (graceTimer !== null || terminating) return;
        if (abortGraceMs <= 0) {
          terminateChild();
          return;
        }
        graceTimer = setTimeout(() => {
          terminateChild();
        }, abortGraceMs);
        return;
      }
      terminateChild();
    };

    const cleanup = () => {
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (overallTimer !== null) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    if (timeoutMs > 0) {
      overallTimer = setTimeout(() => {
        terminateChild();
      }, timeoutMs);
    }

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.on("data", (chunk) => {
      if (stdoutBytes >= MAX_CAPTURED_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_CAPTURED_BYTES - stdoutBytes;
      stdoutChunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
      stdoutBytes += Math.min(buf.length, remaining);
    });

    child.stderr?.on("data", (chunk) => {
      if (stderrBytes >= MAX_CAPTURED_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_CAPTURED_BYTES - stderrBytes;
      stderrChunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
      stderrBytes += Math.min(buf.length, remaining);
    });

    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveRun({
        exitCode: EXIT_CODE.GENERIC,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        signal: null,
        timedOut,
        spawnError: err.message,
      });
    });

    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      let exitCode;
      if (sig) {
        const sigNum = osConstants.signals[sig];
        exitCode = typeof sigNum === "number" ? 128 + sigNum : 128;
      } else {
        exitCode = code ?? EXIT_CODE.GENERIC;
      }
      resolveRun({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        signal: sig ?? null,
        timedOut,
      });
    });
  });
}

export function printRetryCreateHelp(stdout = process.stdout) {
  stdout.write(
    [
      "autodl-safe retry-create — 有上限自动轮询抢卡（仅对 NO_STOCK 重试）",
      "",
      "用法：",
      "  node scripts/autodl-safe.mjs retry-create (--gpu <spec> | --gpu-candidates <csv>) [options] --confirm-billing [--json]",
      "",
      "GPU 选择（二选一，必填）：",
      "  --gpu <spec>                单个 GPU 规格（如 4090D、4090）",
      "  --gpu-candidates <csv>      逗号分隔的有序备选列表（如 4090D,4090,3090；最多 7 个，自动去重）",
      "",
      "轮询控制（代码层硬限）：",
      "  --interval <duration>       每轮重试间隔（默认 15s；硬下限 10s，硬上限 5m；自动加 ±20% 随机抖动）",
      "  --max-wait <duration>       抢卡总等待上限（默认 10m；硬下限 10s，硬上限 30m；不含 --wait 开机等待）",
      "",
      "建卡参数（启动前逐候选执行完整安全策略校验）：",
      "  --confirm-billing           必填，确认本次计费开卡",
      "  --num <n>                   GPU 数量（受 policy.maxGpus 限制）",
      "  --image <uuid>              镜像 UUID 或公共基础镜像标签",
      "  --cuda <version>            最低 CUDA 版本（如 11.8）",
      "  --region <code...>          优先地区（可重复指定；建议不传由平台自动调度）",
      "  --disk <gb>                 系统盘扩容 GB（受 policy.maxDiskGb 限制）",
      "  --name <name>               实例名称",
      "  --ttl <duration>            到期自动关机（默认注入 policy.defaultTtl，上限 policy.maxTtl）",
      "  --start-command <cmd>       开机后执行的命令",
      "  --min-balance <yuan>        最低余额门槛（默认注入且不低于 policy.minBalanceYuan）",
      "  --wait                      抢卡成功后继续轮询等待实例进入 running（独立 10m 超时）",
      "  --no-stock-check            跳过上游建卡前的库存查询",
      "",
      "全局参数：",
      "  --json / --verbose / --no-color / --lang <zh|en> / -h, --help",
      "",
      "安全特性：",
      "  • 非幂等保护：仅在退出码 6 且 error.code === \"NO_STOCK\" 时重试；任何其他错误立即中止并提示运行 ls --json。",
      "  • 中断清理：收到 SIGINT/SIGTERM/SIGHUP/SIGQUIT 或输出管道断开时立即中止；若已有实例创建则自动调用 stop 清理。",
      "",
    ].join("\n"),
  );
}

/**
 * Safely emit final retry-create output without throwing unhandled EPIPE/EIO when
 * parent output streams have already closed.
 */
export function emitRetryResult(
  wantsJson,
  result,
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  const safeWrite = (stream, isDead, text) => {
    if (!stream || isDead || stream.destroyed || stream.writableEnded) return;
    const hasEvents = typeof stream.on === "function" && typeof stream.off === "function";
    const swallow = () => {};
    if (hasEvents) stream.on("error", swallow);
    try {
      stream.write(text);
    } catch {
      // Swallow EPIPE/EIO on already-closed streams.
    } finally {
      if (hasEvents) {
        // Remove listener on next tick so async EPIPE emitted from this write is absorbed.
        setImmediate(() => {
          stream.off("error", swallow);
        });
      }
    }
  };

  if (result.ok) {
    if (wantsJson) {
      safeWrite(
        stdout,
        result.outputDead?.stdout,
        `${JSON.stringify({ ok: true, data: result.data }, null, 2)}\n`,
      );
      return;
    }
    const { uuid, status, retry, ttlSeconds } = result.data;
    const lines = [
      `✔ 实例 ${uuid} 已创建（GPU: ${retry.selectedGpu}，状态: ${status}，共尝试 ${retry.attempts} 次，耗时 ${formatElapsedMs(retry.elapsedMs)}）`,
    ];
    if (typeof ttlSeconds === "number" && ttlSeconds > 0) {
      lines.push(`  已启用自动关机 TTL：${formatElapsedMs(ttlSeconds * 1000)}`);
    }
    safeWrite(stdout, result.outputDead?.stdout, `${lines.join("\n")}\n`);
    return;
  }

  if (wantsJson) {
    safeWrite(
      stdout,
      result.outputDead?.stdout,
      `${JSON.stringify({ ok: false, error: result.error }, null, 2)}\n`,
    );
    return;
  }

  const lines = [`✖ ${result.error.message}`];
  if (result.error.hint) {
    lines.push(`  ${result.error.hint}`);
  }
  safeWrite(stderr, result.outputDead?.stderr, `${lines.join("\n")}\n`);
}

/**
 * Execute a bounded `retry-create` loop:
 * - Retries ONLY on exact `NO_STOCK` (`exitCode === 6 && parsed.ok === false && parsed.error.code === "NO_STOCK"`).
 * - Stops immediately on ANY other error to protect against non-idempotent double GPU rental.
 * - Supports ordered multi-candidate fallback with +/-20% jittered round backoff and strict `--max-wait` deadline.
 * - Handles post-create `--wait` via `ls --json` polling.
 * - Traps SIGINT/SIGTERM/SIGHUP/SIGQUIT and stdout/stderr EPIPE/EIO, gracefully letting an
 *   in-flight `create` settle (within grace window) and immediately running `stop <uuid>` if a GPU was created.
 */
export async function runRetryCreate(
  retryPlan,
  {
    upstream,
    childEnv,
    cwd,
    policy = DEFAULT_POLICY,
    runCommand,
    now = () => Date.now(),
    sleep = defaultInterruptibleSleep,
    random = Math.random,
    candidateGapMs = DEFAULT_CANDIDATE_GAP_MS,
    waitPollMs = DEFAULT_WAIT_POLL_MS,
    waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
    inFlightGraceMs = DEFAULT_IN_FLIGHT_GRACE_MS,
    killEscalationMs = DEFAULT_KILL_ESCALATION_MS,
    cleanupCommandTimeoutMs = DEFAULT_CLEANUP_COMMAND_TIMEOUT_MS,
    cleanupPollMs = DEFAULT_CLEANUP_POLL_MS,
    cleanupVerifyAttempts = DEFAULT_CLEANUP_VERIFY_ATTEMPTS,
    stdout = process.stdout,
    stderr = process.stderr,
    installSignalHandlers = true,
    abortSignal,
  } = {},
) {
  const { candidates, intervalMs, maxWaitMs, wait: wantsWait, childGlobalArgs = ["--json"] } =
    retryPlan;
  const candidateNames = candidates.map((c) => c.gpu);

  const executeCommand =
    runCommand ??
    ((forwardArgs, opts = {}) => {
      if (!upstream) {
        throw new Error("缺少上游 CLI 配置，无法执行子命令。");
      }
      return spawnCapturedChild(upstream.command, [...upstream.prefixArgs, ...forwardArgs], {
        env: childEnv,
        cwd,
        signal: opts.signal,
        abortMode: opts.abortMode ?? "immediate",
        abortGraceMs: opts.abortGraceMs ?? inFlightGraceMs,
        killEscalationMs,
        timeoutMs: opts.timeoutMs ?? 0,
      });
    });

  const abortController = new AbortController();
  let interruptReason = null;
  let interruptExitCode = 143;
  let currentPhase = "idle";
  let stdoutDead = Boolean(stdout?.destroyed);
  let stderrDead = Boolean(stderr?.destroyed);
  let duplicateNoticePrinted = false;

  const isAborted = () => abortController.signal.aborted;
  const getOutputDead = () => ({ stdout: stdoutDead, stderr: stderrDead });

  const safeStderrWrite = (text) => {
    if (!stderr || stderrDead || stderr.destroyed || stderr.writableEnded) return;
    try {
      stderr.write(text);
    } catch {
      onOutputLost("stderr");
    }
  };

  const logProgress = (line) => {
    safeStderrWrite(`${line}\n`);
  };

  const triggerInterrupt = (reason, exitCode) => {
    if (interruptReason !== null) {
      if (!duplicateNoticePrinted && !stderrDead) {
        duplicateNoticePrinted = true;
        safeStderrWrite("⚠ 正在安全中止并检查/清理实例，请稍候…\n");
      }
      return;
    }
    interruptReason = reason;
    interruptExitCode = exitCode;
    if (currentPhase === "create") {
      safeStderrWrite(
        `⚠ 收到中断信号（${reason}），等待当前建卡请求返回以确认是否已创建实例（最多 ${formatElapsedMs(inFlightGraceMs)}）…\n`,
      );
    } else if (currentPhase === "wait") {
      safeStderrWrite(`⚠ 收到中断信号（${reason}），正在中止开机等待并清理实例…\n`);
    } else if (currentPhase === "sleep") {
      safeStderrWrite(`⚠ 收到中断信号（${reason}），立即中止等待…\n`);
    }
    abortController.abort(reason);
  };

  const onOutputLost = (which) => {
    if (which === "stdout") {
      if (stdoutDead) return;
      stdoutDead = true;
    } else {
      if (stderrDead) return;
      stderrDead = true;
    }
    triggerInterrupt("EPIPE", 143);
  };

  const onStdoutLost = () => onOutputLost("stdout");
  const onStderrLost = () => onOutputLost("stderr");
  const onExternalAbort = () => {
    const reason = normalizeAbortReason(abortSignal?.reason);
    triggerInterrupt(reason, mapInterruptExitCode(reason));
  };

  const signalHandlers = new Map();
  if (installSignalHandlers) {
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) {
      const fn = () => triggerInterrupt(sig, mapInterruptExitCode(sig));
      signalHandlers.set(sig, fn);
      process.on(sig, fn);
    }
  }

  stdout?.on("error", onStdoutLost);
  stdout?.on("close", onStdoutLost);
  stderr?.on("error", onStderrLost);
  stderr?.on("close", onStderrLost);

  if (abortSignal) {
    if (abortSignal.aborted) {
      onExternalAbort();
    } else {
      abortSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const detachHandlers = () => {
    for (const [sig, fn] of signalHandlers) {
      process.off(sig, fn);
    }
    stdout?.off("error", onStdoutLost);
    stdout?.off("close", onStdoutLost);
    stderr?.off("error", onStderrLost);
    stderr?.off("close", onStderrLost);
    abortSignal?.removeEventListener("abort", onExternalAbort);
  };

  const startedAt = now();
  const deadline = startedAt + maxWaitMs;
  let attempts = 0;
  let round = 0;
  const triedGpus = [];
  const triedGpuSet = new Set();

  const buildInterruptedNoInstance = ({ inFlightUncertain = false } = {}) => {
    const elapsedMs = Math.max(0, now() - startedAt);
    if (inFlightUncertain) {
      return {
        ok: false,
        exitCode: interruptExitCode,
        error: {
          code: "INTERRUPTED",
          message: `retry-create 在建卡请求进行中被 ${interruptReason} 中断，无法确认远端是否已创建实例。`,
          hint: "请立即运行 `ls --json` 检查是否有新创建的实例，如有请执行 `stop <id> --json` 直至状态为 shutdown。",
          details: {
            signal: interruptReason,
            attempts,
            elapsedMs,
            triedGpus,
            candidates: candidateNames,
            abortedAfterCreate: false,
            inFlightUncertain: true,
          },
        },
        outputDead: getOutputDead(),
      };
    }
    return {
      ok: false,
      exitCode: interruptExitCode,
      error: {
        code: "INTERRUPTED",
        message: `retry-create 已被 ${interruptReason} 中断，未创建新实例。`,
        hint: "如需确认账号状态，可运行 `ls --json`。",
        details: {
          signal: interruptReason,
          attempts,
          elapsedMs,
          triedGpus,
          candidates: candidateNames,
          abortedAfterCreate: false,
        },
      },
      outputDead: getOutputDead(),
    };
  };

  const buildNoStockExhausted = () => {
    const elapsedMs = Math.max(0, now() - startedAt);
    return {
      ok: false,
      exitCode: EXIT_CODE.NO_STOCK,
      error: {
        code: "NO_STOCK",
        message: `在 ${formatElapsedMs(maxWaitMs)} 上限内共尝试 ${attempts} 次创建实例均无余量（NO_STOCK），已尝试规格：${triedGpus.join(", ") || candidateNames.join(", ")}。`,
        hint: "建议：1) 若指定了 --region，先去掉 --region 重试；2) 运行 `ls --json` 检查是否有已关机实例可复用；3) 结合 `gpus --json` 选 2–3 个相近显存备选规格并通过 `--gpu-candidates` 重试，或稍后再试。",
        details: {
          attempts,
          elapsedMs,
          triedGpus,
          candidates: candidateNames,
          intervalMs,
          maxWaitMs,
        },
      },
      outputDead: getOutputDead(),
    };
  };

  const cleanupCreatedInstance = async (uuid) => {
    currentPhase = "cleanup";
    logProgress(`⚠ 收到中断信号（${interruptReason}），正在对已创建实例 ${uuid} 执行自动关机清理…`);

    let stopForwardArgs;
    let lsForwardArgs;
    try {
      stopForwardArgs = evaluatePolicy([...childGlobalArgs, "stop", uuid], policy).forwardArgs;
      lsForwardArgs = evaluatePolicy([...childGlobalArgs, "ls"], policy).forwardArgs;
    } catch (err) {
      return {
        stopAttempted: false,
        stopped: false,
        status: "unknown",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let stopped = false;
    let status = "unknown";
    let lastError = null;

    const runStopOnce = async () => {
      try {
        const stopRes = await executeCommand(stopForwardArgs, {
          phase: "cleanup-stop",
          signal: undefined,
          abortMode: "immediate",
          timeoutMs: cleanupCommandTimeoutMs,
        });
        const stopParsed = parseStrictJsonObject(stopRes.stdout);
        if (stopParsed?.ok === true && stopParsed.data) {
          if (typeof stopParsed.data.status === "string") {
            status = stopParsed.data.status;
          }
          stopped =
            (stopRes.exitCode === 0 && stopParsed.data.stopped === true) ||
            status === "shutdown" ||
            status === "shutting_down";
          lastError =
            stopRes.exitCode === 0
              ? null
              : `stop 返回状态 "${status}"（退出码 ${stopRes.exitCode}）`;
        } else {
          lastError =
            stopParsed?.error?.message ??
            (stopRes.stderr?.trim() || `stop 命令退出码 ${stopRes.exitCode}`);
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    };

    const pollStatusOnce = async () => {
      try {
        const lsRes = await executeCommand(lsForwardArgs, {
          phase: "cleanup-ls",
          signal: undefined,
          abortMode: "immediate",
          timeoutMs: cleanupCommandTimeoutMs,
        });
        const lsParsed = parseStrictJsonObject(lsRes.stdout);
        if (lsRes.exitCode === 0 && lsParsed?.ok === true && Array.isArray(lsParsed.data)) {
          const inst = lsParsed.data.find((item) => item && item.uuid === uuid);
          if (inst && typeof inst.status === "string") {
            status = inst.status;
            stopped = status === "shutdown" || status === "shutting_down";
            return status;
          }
        }
      } catch {
        // Ignore transient verification errors; preserve best known status from `stop`.
      }
      return null;
    };

    await runStopOnce();

    const maxVerify = Math.max(0, cleanupVerifyAttempts);
    let retriedStop = false;
    for (let v = 0; v < maxVerify; v++) {
      if (v > 0 && cleanupPollMs > 0) {
        await sleep(cleanupPollMs, undefined);
      }
      const observed = await pollStatusOnce();
      if (observed === "shutdown") {
        lastError = null;
        break;
      }
      if (
        !retriedStop &&
        (!stopped || observed === "running" || observed === "starting" || observed === "creating")
      ) {
        retriedStop = true;
        if (cleanupPollMs > 0) {
          await sleep(cleanupPollMs, undefined);
        }
        await runStopOnce();
      }
    }

    return {
      stopAttempted: true,
      stopped,
      status,
      ...(lastError ? { error: lastError } : {}),
    };
  };

  const buildInterruptedAfterCreate = async (uuid, selectedGpu) => {
    const cleanup = await cleanupCreatedInstance(uuid);
    const elapsedMs = Math.max(0, now() - startedAt);
    return {
      ok: false,
      exitCode: interruptExitCode,
      error: {
        code: "INTERRUPTED",
        message: `retry-create 在创建实例 ${uuid} 后被 ${interruptReason} 中断，已自动尝试关机清理（当前状态：${cleanup.status}）。`,
        hint:
          cleanup.status === "shutdown"
            ? `实例 ${uuid} 已确认关机（shutdown）；建议运行 \`ls --json\` 复核。`
            : `请立即运行 \`ls --json\` 核验实例 ${uuid} 状态；若仍未进入 shutdown，请执行 \`stop ${uuid} --json\`。`,
        details: {
          signal: interruptReason,
          attempts,
          elapsedMs,
          triedGpus,
          candidates: candidateNames,
          selectedGpu,
          abortedAfterCreate: true,
          instanceUuid: uuid,
          cleanup,
        },
      },
      outputDead: getOutputDead(),
    };
  };

  try {
    let created = null;

    // 1. Bounded stock-retry loop.
    retryLoop: while (true) {
      round++;

      for (let idx = 0; idx < candidates.length; idx++) {
        if (isAborted()) {
          return buildInterruptedNoInstance();
        }

        if (attempts > 0 && now() >= deadline) {
          return buildNoStockExhausted();
        }

        // Brief polite gap between different candidates within the same round.
        if (idx > 0 && candidateGapMs > 0) {
          const remainingMs = deadline - now();
          if (remainingMs <= 0 || candidateGapMs >= remainingMs) {
            return buildNoStockExhausted();
          }
          currentPhase = "sleep";
          const sleptOk = await sleep(candidateGapMs, abortController.signal);
          currentPhase = "idle";
          if (!sleptOk || isAborted()) {
            return buildInterruptedNoInstance();
          }
          if (now() >= deadline) {
            return buildNoStockExhausted();
          }
        }

        const candidate = candidates[idx];
        attempts++;
        if (!triedGpuSet.has(candidate.gpu)) {
          triedGpuSet.add(candidate.gpu);
          triedGpus.push(candidate.gpu);
        }

        logProgress(
          `↻ 第 ${attempts} 次尝试创建实例（GPU: ${candidate.gpu}，第 ${round} 轮，已等待 ${formatElapsedMs(now() - startedAt)} / 上限 ${formatElapsedMs(maxWaitMs)}）…`,
        );

        if (isAborted()) {
          attempts--;
          return buildInterruptedNoInstance();
        }

        let res;
        currentPhase = "create";
        try {
          res = await executeCommand(candidate.forwardArgs, {
            phase: "create",
            signal: abortController.signal,
            abortMode: "grace",
            abortGraceMs: inFlightGraceMs,
          });
        } catch (err) {
          currentPhase = "idle";
          if (isAborted()) {
            return buildInterruptedNoInstance({ inFlightUncertain: true });
          }
          return {
            ok: false,
            exitCode: EXIT_CODE.GENERIC,
            error: {
              code: "GENERIC",
              message: `建卡子进程执行异常：${err instanceof Error ? err.message : String(err)}`,
              hint: NON_NO_STOCK_HINT,
              details: {
                attempts,
                elapsedMs: Math.max(0, now() - startedAt),
                triedGpus,
                candidates: candidateNames,
                lastGpu: candidate.gpu,
              },
            },
            outputDead: getOutputDead(),
          };
        }
        currentPhase = "idle";

        const parsed = parseStrictJsonObject(res?.stdout);

        // 1a. Success check (always checked BEFORE interrupt handling so an in-flight
        // create that succeeded right as SIGINT arrived is immediately cleaned up!).
        if (
          res?.exitCode === EXIT_CODE.OK &&
          res?.signal == null &&
          parsed?.ok === true &&
          isValidCreatedUuid(parsed?.data?.uuid)
        ) {
          const uuid = parsed.data.uuid.trim();
          if (isAborted()) {
            return await buildInterruptedAfterCreate(uuid, candidate.gpu);
          }
          created = {
            uuid,
            selectedGpu: candidate.gpu,
            createData: parsed.data,
          };
          break retryLoop;
        }

        // 1b. Interrupt arrived during the in-flight attempt and no UUID was returned.
        const isExactNoStock =
          res?.signal == null &&
          res?.exitCode === EXIT_CODE.NO_STOCK &&
          parsed?.ok === false &&
          parsed?.error?.code === "NO_STOCK";

        if (isAborted()) {
          return buildInterruptedNoInstance({ inFlightUncertain: !isExactNoStock });
        }

        // 1c. Strict retriable predicate: ONLY exitCode === 6 && ok === false && error.code === "NO_STOCK".
        if (isExactNoStock) {
          logProgress(`  · ${candidate.gpu} 暂无余量（NO_STOCK）`);
          continue;
        }

        // 1d. ANY OTHER ERROR -> STOP IMMEDIATELY! NEVER RETRY! (Non-idempotency safety.)
        const hasUpstreamError =
          parsed?.ok === false &&
          parsed?.error &&
          typeof parsed.error === "object" &&
          typeof parsed.error.code === "string" &&
          parsed.error.code.length > 0;

        const errCode = hasUpstreamError ? parsed.error.code : "GENERIC";
        const errExitCode =
          hasUpstreamError && typeof res?.exitCode === "number" && res.exitCode > 0
            ? res.exitCode
            : EXIT_CODE.GENERIC;
        const errMessage = hasUpstreamError
          ? (parsed.error.message ?? `建卡失败（${errCode}）`)
          : res?.signal
            ? `建卡子进程被信号 ${res.signal} 终止`
            : `建卡返回异常响应（退出码 ${res?.exitCode ?? "unknown"}，输出无法解析为有效 JSON）`;
        const upstreamHint =
          hasUpstreamError && typeof parsed.error.hint === "string" && parsed.error.hint.trim()
            ? parsed.error.hint.trim()
            : null;
        const combinedHint = upstreamHint
          ? `${upstreamHint} ${NON_NO_STOCK_HINT}`
          : NON_NO_STOCK_HINT;

        return {
          ok: false,
          exitCode: errExitCode,
          error: {
            code: errCode,
            message: errMessage,
            hint: combinedHint,
            details: {
              attempts,
              elapsedMs: Math.max(0, now() - startedAt),
              triedGpus,
              candidates: candidateNames,
              lastGpu: candidate.gpu,
              ...(hasUpstreamError && parsed.error.requestId
                ? { requestId: parsed.error.requestId }
                : {}),
            },
          },
          outputDead: getOutputDead(),
        };
      }

      // End of full round: all candidates returned NO_STOCK.
      if (isAborted()) {
        return buildInterruptedNoInstance();
      }

      const remainingMs = deadline - now();
      if (remainingMs <= 0) {
        return buildNoStockExhausted();
      }

      const jitteredSleepMs = computeJitteredIntervalMs(intervalMs, random);
      if (jitteredSleepMs >= remainingMs) {
        return buildNoStockExhausted();
      }

      logProgress(
        `  · 第 ${round} 轮均无余量，${(jitteredSleepMs / 1000).toFixed(1)}s 后重试（已等待 ${formatElapsedMs(now() - startedAt)} / 上限 ${formatElapsedMs(maxWaitMs)}）…`,
      );

      currentPhase = "sleep";
      const sleptOk = await sleep(jitteredSleepMs, abortController.signal);
      currentPhase = "idle";
      if (!sleptOk || isAborted()) {
        return buildInterruptedNoInstance();
      }
    }

    // 2. Instance allocated! Handle optional post-create `--wait` (independent 10m boot timeout).
    const { uuid, selectedGpu, createData } = created;

    if (!wantsWait) {
      return {
        ok: true,
        exitCode: EXIT_CODE.OK,
        data: {
          ...createData,
          uuid,
          status: typeof createData.status === "string" ? createData.status : "creating",
          retry: {
            attempts,
            elapsedMs: Math.max(0, now() - startedAt),
            candidates: candidateNames,
            selectedGpu,
          },
        },
        outputDead: getOutputDead(),
      };
    }

    logProgress(`✔ 实例 ${uuid} 已分配（GPU: ${selectedGpu}，共 ${attempts} 次尝试），正在等待进入 running 状态…`);

    const lsForwardArgs = evaluatePolicy([...childGlobalArgs, "ls"], policy).forwardArgs;
    const waitStartedAt = now();
    const waitDeadline = waitStartedAt + waitTimeoutMs;
    let lastStatus = typeof createData.status === "string" ? createData.status : "creating";
    let consecutivePollErrors = 0;

    while (true) {
      if (isAborted()) {
        return await buildInterruptedAfterCreate(uuid, selectedGpu);
      }

      let lsRes;
      currentPhase = "wait";
      try {
        lsRes = await executeCommand(lsForwardArgs, {
          phase: "wait",
          signal: abortController.signal,
          abortMode: "immediate",
          timeoutMs: 30_000,
        });
      } catch (err) {
        if (isAborted()) {
          return await buildInterruptedAfterCreate(uuid, selectedGpu);
        }
        lsRes = {
          exitCode: EXIT_CODE.GENERIC,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          signal: null,
        };
      }

      if (isAborted()) {
        return await buildInterruptedAfterCreate(uuid, selectedGpu);
      }

      const lsParsed = parseStrictJsonObject(lsRes?.stdout);
      if (lsRes?.exitCode === EXIT_CODE.OK && lsParsed?.ok === true && Array.isArray(lsParsed.data)) {
        consecutivePollErrors = 0;
        const inst = lsParsed.data.find((item) => item && item.uuid === uuid);
        if (inst && typeof inst.status === "string") {
          lastStatus = inst.status;
        }

        if (lastStatus === "running") {
          return {
            ok: true,
            exitCode: EXIT_CODE.OK,
            data: {
              ...createData,
              uuid,
              status: "running",
              retry: {
                attempts,
                elapsedMs: Math.max(0, now() - startedAt),
                candidates: candidateNames,
                selectedGpu,
              },
            },
            outputDead: getOutputDead(),
          };
        }

        if (TERMINAL_WAIT_FAILURE_STATUSES.has(lastStatus)) {
          return {
            ok: false,
            exitCode: EXIT_CODE.GENERIC,
            error: {
              code: "GENERIC",
              message: `实例 ${uuid} 进入了 "${lastStatus}" 状态，无法继续等待 running。`,
              hint: `请运行 \`ls --json\` 或 \`info ${uuid} --json\` 检查实例状态。`,
              details: {
                uuid,
                status: lastStatus,
                selectedGpu,
                attempts,
                elapsedMs: Math.max(0, now() - startedAt),
                triedGpus,
                candidates: candidateNames,
              },
            },
            outputDead: getOutputDead(),
          };
        }

        logProgress(
          `  · 等待实例 ${uuid} 就绪（当前状态：${lastStatus}，已等待 ${formatElapsedMs(now() - waitStartedAt)}）…`,
        );
      } else {
        const pollErrCode = lsParsed?.error?.code;
        if (pollErrCode === "AUTH_INVALID" || lsRes?.exitCode === EXIT_CODE.AUTH) {
          return {
            ok: false,
            exitCode: EXIT_CODE.AUTH,
            error: {
              code: pollErrCode ?? "AUTH_INVALID",
              message: `实例 ${uuid} 已创建，但轮询开机状态时鉴权失败：${lsParsed?.error?.message ?? "Token 无效"}`,
              hint: `请检查 Token 后立即运行 \`ls --json\` 核查实例 ${uuid}（必要时执行 \`stop ${uuid} --json\`）。`,
              details: {
                uuid,
                status: lastStatus,
                selectedGpu,
                attempts,
                elapsedMs: Math.max(0, now() - startedAt),
                triedGpus,
                candidates: candidateNames,
              },
            },
            outputDead: getOutputDead(),
          };
        }

        consecutivePollErrors++;
        if (consecutivePollErrors >= 5) {
          return {
            ok: false,
            exitCode:
              typeof lsRes?.exitCode === "number" && lsRes.exitCode > 0
                ? lsRes.exitCode
                : EXIT_CODE.GENERIC,
            error: {
              code: typeof pollErrCode === "string" ? pollErrCode : "GENERIC",
              message: `实例 ${uuid} 已创建，但连续 ${consecutivePollErrors} 次查询实例状态失败：${lsParsed?.error?.message ?? "未知错误"}`,
              hint: `请运行 \`ls --json\` 检查实例 ${uuid} 当前状态，如不再需要请执行 \`stop ${uuid} --json\`。`,
              details: {
                uuid,
                status: lastStatus,
                selectedGpu,
                attempts,
                elapsedMs: Math.max(0, now() - startedAt),
                triedGpus,
                candidates: candidateNames,
              },
            },
            outputDead: getOutputDead(),
          };
        }
      }

      if (isAborted()) {
        return await buildInterruptedAfterCreate(uuid, selectedGpu);
      }

      const remainingWaitMs = waitDeadline - now();
      if (remainingWaitMs <= 0) {
        return {
          ok: false,
          exitCode: EXIT_CODE.TIMEOUT,
          error: {
            code: "TIMEOUT",
            message: `实例 ${uuid} 已创建，但等待进入 running 状态超时（当前状态："${lastStatus}"）。`,
            hint: `实例可能仍在启动或已开始计费，请运行 \`ls --json\` 检查状态，如不再需要请执行 \`stop ${uuid} --json\`。`,
            details: {
              uuid,
              status: lastStatus,
              selectedGpu,
              attempts,
              elapsedMs: Math.max(0, now() - startedAt),
              triedGpus,
              candidates: candidateNames,
            },
          },
          outputDead: getOutputDead(),
        };
      }

      const nextSleepMs = Math.min(waitPollMs, remainingWaitMs);
      const sleptOk = await sleep(nextSleepMs, abortController.signal);
      if (!sleptOk || isAborted()) {
        return await buildInterruptedAfterCreate(uuid, selectedGpu);
      }
    }
  } finally {
    detachHandlers();
  }
}
