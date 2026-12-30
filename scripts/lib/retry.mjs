import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_POLICY, EXIT_CODE, evaluatePolicy, resolveKnownGpuSpec } from "./policy.mjs";

export const NON_NO_STOCK_HINT =
  "建卡返回非 NO_STOCK 错误，已立即中止重试以防重复开卡；请先运行 ls --json 检查是否已有新创建的实例。";

export const TERMINAL_WAIT_FAILURE_STATUSES = new Set(["failed", "released", "releasing"]);
export const CONFIRMED_STOPPED_STATUSES = new Set([
  "shutdown",
  "shutting_down",
  "released",
  "releasing",
]);

/**
 * Deterministic pre-allocation rejection codes where the server definitely did NOT create
 * an instance — never run orphan `ls` diff on these outcomes.
 */
const DETERMINISTIC_NO_CREATE_CODES = new Set([
  "NO_STOCK",
  "INSUFFICIENT_BALANCE",
  "AUTH_INVALID",
  "AUTH_MISSING",
  "USAGE",
  "GUARD_BLOCKED",
  "NOT_FOUND",
]);

const DEFAULT_CANDIDATE_GAP_MS = 1_000;
const DEFAULT_WAIT_POLL_MS = 5_000;
const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60_000;
// Upstream AutoDLClient uses a 30s per-request HTTP timeout; keep grace above 30s so an
// interrupted in-flight `create` POST can settle and return its UUID for immediate stop.
const DEFAULT_IN_FLIGHT_GRACE_MS = 35_000;
const DEFAULT_KILL_ESCALATION_MS = 2_000;
const DEFAULT_CLEANUP_COMMAND_TIMEOUT_MS = 20_000;
const DEFAULT_CLEANUP_POLL_MS = 3_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 180_000; // 3 minutes bounded boot-aware cleanup
const DEFAULT_STREAM_WRITE_TIMEOUT_MS = 1_500;
const MAX_CAPTURED_BYTES = 4 * 1024 * 1024;
const STATE_LOCK_STALE_MS = 2_000;
const STATE_LOCK_RETRY_MS = 10;
const STATE_LOCK_MAX_RETRIES = 60;
const STATE_LOCK_WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));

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

/**
 * Produce a short, token-redacted tail of child diagnostic output (`stderr` or `spawnError`).
 */
export function redactDiagnosticTail(text, { secretToken = null, maxLen = 240 } = {}) {
  if (typeof text !== "string") return null;
  let cleaned = text.trim();
  if (!cleaned) return null;

  if (typeof secretToken === "string" && secretToken.length >= 6) {
    cleaned = cleaned.split(secretToken).join("[REDACTED]");
  }
  cleaned = cleaned
    .replace(/(Bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/(AUTODL_TOKEN=)\S+/gi, "$1[REDACTED]")
    .replace(/(Authorization:\s*(?:Bearer\s+)?)\S+/gi, "$1[REDACTED]")
    .replace(/\r?\n+/g, " | ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return `…${cleaned.slice(-(maxLen - 1))}`;
}

/**
 * Restore (or preserve) a TTL ledger entry in upstream's `state.json` when interrupt
 * cleanup gives up without confirming `shutdown`/`shutting_down`, so `guard sweep`
 * can still catch the instance if upstream's `stop` cleared the ledger.
 *
 * Uses upstream's exact `state.json` schema and lock protocol (`state.json.lock`),
 * refuses symlinked `state.json`, and writes atomically with mode `0600`.
 */
export function restoreTtlLedgerEntry({
  configDir,
  uuid,
  name = null,
  ttlSeconds,
  createdAt,
  now = () => Date.now(),
} = {}) {
  if (
    typeof configDir !== "string" ||
    !configDir.trim() ||
    !isValidCreatedUuid(uuid) ||
    typeof ttlSeconds !== "number" ||
    !Number.isFinite(ttlSeconds) ||
    ttlSeconds <= 0
  ) {
    return false;
  }

  const stateFile = join(configDir, "state.json");
  const lockFile = `${stateFile}.lock`;
  const lockToken = `${process.pid}:${randomUUID()}`;
  let lockAcquired = false;

  try {
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });

    if (existsSync(stateFile)) {
      const lst = lstatSync(stateFile);
      if (lst.isSymbolicLink() || !lst.isFile()) return false;
    }

    for (let attempt = 0; attempt < STATE_LOCK_MAX_RETRIES; attempt++) {
      try {
        const lockFd = openSync(
          lockFile,
          fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            (fsConstants.O_NOFOLLOW ?? 0),
          0o600,
        );
        try {
          writeSync(lockFd, lockToken, 0, "utf8");
        } finally {
          closeSync(lockFd);
        }
        lockAcquired = true;
        break;
      } catch (err) {
        if (err?.code !== "EEXIST") return false;
        let age;
        try {
          age = Date.now() - statSync(lockFile).mtimeMs;
        } catch {
          continue;
        }
        if (age > STATE_LOCK_STALE_MS) {
          try {
            rmSync(lockFile, { force: true });
          } catch {
            // Ignore race on lock cleanup.
          }
        } else {
          Atomics.wait(STATE_LOCK_WAIT_CELL, 0, 0, STATE_LOCK_RETRY_MS);
        }
      }
    }

    if (!lockAcquired) return false;

    let state = { version: 1, tracked: {} };
    if (existsSync(stateFile)) {
      const fd = openSync(stateFile, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) return false;
        const parsed = parseStrictJsonObject(readFileSync(fd, "utf8"));
        if (parsed && parsed.tracked && typeof parsed.tracked === "object" && !Array.isArray(parsed.tracked)) {
          state = { version: 1, tracked: { ...parsed.tracked } };
        }
      } finally {
        closeSync(fd);
      }
    }

    const baseCreatedAt =
      typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : now();
    if (!state.tracked[uuid]) {
      state.tracked[uuid] = {
        uuid,
        ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}),
        ttlSeconds,
        expiresAt: baseCreatedAt + ttlSeconds * 1000,
        createdAt: baseCreatedAt,
        inInstanceTimer: true,
      };
    }

    const tmpFile = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
    const tmpFd = openSync(
      tmpFile,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeSync(tmpFd, `${JSON.stringify(state, null, 2)}\n`, 0, "utf8");
      fsyncSync(tmpFd);
    } catch (writeErr) {
      try {
        closeSync(tmpFd);
      } catch {
        // Ignore close error.
      }
      try {
        rmSync(tmpFile, { force: true });
      } catch {
        // Ignore cleanup error.
      }
      throw writeErr;
    }
    closeSync(tmpFd);
    chmodSync(tmpFile, 0o600);
    renameSync(tmpFile, stateFile);
    return true;
  } catch {
    return false;
  } finally {
    if (lockAcquired) {
      try {
        if (readFileSync(lockFile, "utf8") === lockToken) {
          rmSync(lockFile, { force: true });
        }
      } catch {
        // Already gone.
      }
    }
  }
}

/**
 * Write text to a stream and confirm asynchronously whether the kernel/stream accepted
 * it (catching async `EPIPE` / `EIO` from closed pipes that arrive on the write callback
 * or next tick, even when `stream.destroyed` stays `false`), while optionally racing
 * against `signal` and `timeoutMs`.
 *
 * Returns `{ ok: boolean, delivered: boolean, timedOut?: boolean, aborted?: boolean }`:
 * - Kernel accepted write: `{ ok: true, delivered: true }`
 * - Broken pipe (`EPIPE`/`EIO` or stream closed/destroyed): `{ ok: false, delivered: false }`
 * - Slow/full pipe hitting `timeoutMs > 0`: `{ ok: true, delivered: false, timedOut: true }`
 *   (when the queued write eventually finishes later, `onWriteComplete(err)` is invoked so
 *   callers can clear backpressure even when Node never emits `"drain"` for short writes!)
 * - `signal` aborted before write completed: `{ ok: false, delivered: false, aborted: true }`
 */
export async function writeStreamChecked(
  stream,
  text,
  {
    isDead = false,
    signal = undefined,
    timeoutMs = DEFAULT_STREAM_WRITE_TIMEOUT_MS,
    onWriteComplete = undefined,
  } = {},
) {
  if (!stream || isDead || stream.destroyed || stream.writableEnded || stream.writableErrored) {
    return { ok: false, delivered: false };
  }

  return await new Promise((resolveWrite) => {
    let settled = false;
    let sawError = false;
    let writeIssued = false;
    let timer = null;
    const hasEvents = typeof stream.on === "function" && typeof stream.off === "function";

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (hasEvents) {
        // Node emits the stream `"error"` event AFTER invoking `write(chunk, cb)` with EPIPE.
        // Keep a swallow listener through the next turn so that late `"error"` event never
        // crashes the process with exit code 1 after `detachHandlers()` has run.
        const swallowLate = () => {};
        stream.on("error", swallowLate);
        stream.off("error", onErr);
        stream.off("close", onClose);
        setImmediate(() => {
          stream.off("error", swallowLate);
        });
      }
      signal?.removeEventListener("abort", onAbort);
      resolveWrite(outcome);
    };

    const onErr = () => {
      sawError = true;
      finish({ ok: false, delivered: false });
    };
    const onClose = () => {
      sawError = true;
      finish({ ok: false, delivered: false });
    };
    const onAbort = () => {
      // If bytes already flushed into an open kernel pipe (writeQueueSize === 0 && writableLength === 0),
      // let `onWriteDone` settle on the next tick rather than claiming non-delivery after handoff (Low 3).
      // On a full `2>&1` pipe (writableLength > 0 or writeQueueSize > 0), abort immediately!
      if (
        writeIssued &&
        !sawError &&
        (typeof stream.writableLength !== "number" || stream.writableLength === 0) &&
        (typeof stream._handle?.writeQueueSize !== "number" || stream._handle.writeQueueSize === 0)
      ) {
        return;
      }
      finish({ ok: false, delivered: false, aborted: true });
    };

    if (hasEvents) {
      stream.on("error", onErr);
      stream.on("close", onClose);
    }
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        finish({
          ok: !sawError && !stream.destroyed && !stream.writableErrored,
          delivered: false,
          timedOut: true,
        });
      }, timeoutMs);
    }

    const onWriteDone = (err) => {
      if (typeof onWriteComplete === "function") {
        try {
          onWriteComplete(err ?? null);
        } catch {
          // Ignore callback observer errors.
        }
      }
      if (err || sawError || stream.destroyed || stream.writableErrored) {
        finish({ ok: false, delivered: false });
        return;
      }
      setImmediate(() => {
        const alive = !sawError && !stream.destroyed && !stream.writableErrored;
        finish({ ok: alive, delivered: alive });
      });
    };

    try {
      const supportsCallback =
        typeof stream._write === "function" ||
        typeof stream.writableFinished === "boolean" ||
        stream.write.length >= 2;

      writeIssued = true;
      if (supportsCallback) {
        stream.write(text, onWriteDone);
      } else {
        stream.write(text);
        if (typeof onWriteComplete === "function") {
          setImmediate(() => onWriteComplete(null));
        }
        setImmediate(() => {
          const alive = !sawError && !stream.destroyed && !stream.writableErrored;
          finish({ ok: alive, delivered: alive });
        });
      }
    } catch {
      finish({ ok: false, delivered: false });
    }
  });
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
 * waits up to `abortGraceMs` (> upstream 30s timeout) for the HTTP request to settle
 * naturally so the caller learns whether a GPU UUID was created and can immediately `stop` it.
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
      "GPU 选择（二选一，必填，启动前按离线 Pro 目录校验并按规范 ID 去重）：",
      "  --gpu <spec>                单个 GPU 规格（如 4090D、4090）",
      "  --gpu-candidates <csv>      英文逗号分隔的有序备选列表（如 4090D,4090,3090；最多 7 个，自动按规范规格去重）",
      "",
      "轮询控制（代码层硬限）：",
      "  --interval <duration>       每轮重试间隔（默认 15s；硬下限 10s，硬上限 5m；自动加 ±20% 随机抖动）",
      "  --max-wait <duration>       抢卡总等待上限（默认 10m；硬下限 10s，硬上限 30m；仅限制发起新尝试，在途建卡请求可能略超；不含 --wait）",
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
      "安全特性与超时提示：",
      "  • 非幂等保护：仅在退出码 6 且 error.code === \"NO_STOCK\" 时重试；任何其他错误立即中止并提示运行 ls --json。",
      "  • 中断清理：收到 SIGINT/SIGTERM/SIGHUP/SIGQUIT 或输出管道断开（含结果投递失败）时立即中止；若已有实例创建，持续等待进入可关机状态并调用 stop 清理（最长 3m，超时恢复本机 TTL 台账）。",
      "  • Agent 工具超时：默认 10m + --wait 可超前台工具超时（SIGKILL 无法清理），建议后台运行或缩短 --max-wait。",
      "",
    ].join("\n"),
  );
}

export function formatRetrySuccessOutput(wantsJson, data) {
  if (wantsJson) {
    return `${JSON.stringify({ ok: true, data }, null, 2)}\n`;
  }
  const { uuid, status, retry, ttlSeconds } = data;
  const lines = [
    `✔ 实例 ${uuid} 已创建（GPU: ${retry.selectedGpu}，状态: ${status}，共尝试 ${retry.attempts} 次，耗时 ${formatElapsedMs(retry.elapsedMs)}）`,
  ];
  if (typeof ttlSeconds === "number" && ttlSeconds > 0) {
    lines.push(`  已启用自动关机 TTL：${formatElapsedMs(ttlSeconds * 1000)}`);
  }
  return `${lines.join("\n")}\n`;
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
    safeWrite(stdout, result.outputDead?.stdout, formatRetrySuccessOutput(wantsJson, result.data));
    return;
  }

  if (wantsJson) {
    if (!result.outputDead?.stdout) {
      safeWrite(
        stdout,
        false,
        `${JSON.stringify({ ok: false, error: result.error }, null, 2)}\n`,
      );
      return;
    }
    // Low 4: when stdout is lost in --json mode, still surface the final error/cleanup
    // summary to stderr if stderr remains open.
    if (!result.outputDead?.stderr) {
      safeWrite(
        stderr,
        false,
        `${JSON.stringify({ ok: false, error: result.error }, null, 2)}\n`,
      );
    }
    return;
  }

  const lines = [`✖ ${result.error.message}`];
  if (result.error.hint) {
    lines.push(`  ${result.error.hint}`);
  }
  safeWrite(stderr, result.outputDead?.stderr, `${lines.join("\n")}\n`);
}

/**
 * Async variant of `emitRetryResult` that awaits delivery to `stdout`/`stderr`:
 * - For `ok: true` or errors with `mayHaveLiveInstance: true` (where losing the UUID or
 *   `runName` leaves a running GPU unreported), waits for drain (`timeoutMs: 0`) while
 *   honoring `signal` so a full `2>&1` or `stdout` pipe never drops the UUID on a 0.5s timer!
 * - For other errors (no live instance left), uses a bounded 500ms write timeout so a
 *   permanently full pipe never hangs exit.
 *
 * Returns `{ delivered: boolean, aborted: boolean }`.
 */
export async function emitRetryResultAsync(
  wantsJson,
  result,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    timeoutMs = DEFAULT_STREAM_WRITE_TIMEOUT_MS,
    signal = undefined,
  } = {},
) {
  const mustDeliver = Boolean(result.ok || result.mayHaveLiveInstance);
  const effectiveTimeoutMs = mustDeliver ? 0 : Math.min(timeoutMs, 500);

  if (result.ok) {
    if (!result.outputDead?.stdout) {
      const res = await writeStreamChecked(stdout, formatRetrySuccessOutput(wantsJson, result.data), {
        isDead: Boolean(result.outputDead?.stdout),
        timeoutMs: 0,
        signal,
      });
      return { delivered: res.delivered, aborted: Boolean(res.aborted) };
    }
    return { delivered: false, aborted: false };
  }

  if (wantsJson) {
    const payload = `${JSON.stringify({ ok: false, error: result.error }, null, 2)}\n`;
    if (!result.outputDead?.stdout && !result.stdoutStalledOnAbort) {
      const outRes = await writeStreamChecked(stdout, payload, {
        isDead: false,
        timeoutMs: effectiveTimeoutMs,
        signal,
      });
      if (outRes.delivered) {
        return { delivered: true, aborted: false };
      }
      if (outRes.aborted) {
        // Must-fix 2: when a signal aborts a stalled stdout write, make one short (500ms)
        // best-effort fallback write to stderr so `runName` / `instanceUuid` still reaches
        // a readable stderr before exiting with the signal code!
        if (!result.outputDead?.stderr) {
          await writeStreamChecked(stderr, payload, {
            isDead: false,
            timeoutMs: Math.min(timeoutMs, 500),
          });
        }
        return { delivered: false, aborted: true };
      }
    }
    if (!result.outputDead?.stderr) {
      const errRes = await writeStreamChecked(stderr, payload, {
        isDead: false,
        timeoutMs: effectiveTimeoutMs,
        signal,
      });
      return { delivered: errRes.delivered, aborted: Boolean(errRes.aborted) };
    }
    return { delivered: false, aborted: false };
  }

  // Always attempt to write to stderr unless stderr is actually broken (`EPIPE`),
  // so recovery from a transient stall never mutes the final error/cleanup notice.
  if (!result.outputDead?.stderr) {
    const lines = [`✖ ${result.error.message}`];
    if (result.error.hint) {
      lines.push(`  ${result.error.hint}`);
    }
    const errRes = await writeStreamChecked(stderr, `${lines.join("\n")}\n`, {
      isDead: false,
      timeoutMs: effectiveTimeoutMs,
      signal,
    });
    return { delivered: errRes.delivered, aborted: Boolean(errRes.aborted) };
  }
  return { delivered: false, aborted: false };
}

/**
 * Execute a bounded `retry-create` loop:
 * - Retries ONLY on exact `NO_STOCK` (`exitCode === 6 && parsed.ok === false && parsed.error.code === "NO_STOCK"`).
 * - Stops immediately on ANY other error to protect against non-idempotent double GPU rental.
 * - Supports ordered multi-candidate fallback with +/-20% jittered round backoff and strict `--max-wait` deadline.
 * - Handles post-create `--wait` via `ls --json` polling.
 * - Traps SIGINT/SIGTERM/SIGHUP/SIGQUIT and stdout/stderr EPIPE/EIO (including async write
 *   confirmation before spawning and on final result delivery), lets an in-flight `create`
 *   settle within >30s grace, diffs `ls --json` to detect unknown orphans, and polls
 *   through `creating` -> `starting`/`running` -> `stop` -> `shutdown`/`shutting_down`
 *   (restoring the TTL ledger in `state.json` if cleanup times out).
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
    cleanupTimeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS,
    streamWriteTimeoutMs = DEFAULT_STREAM_WRITE_TIMEOUT_MS,
    snapshotExisting = true,
    wantsJson = retryPlan.wantsJson ?? false,
    emitFinalOutput = false,
    stdout = process.stdout,
    stderr = process.stderr,
    installSignalHandlers = true,
    abortSignal,
  } = {},
) {
  const {
    candidates,
    intervalMs,
    maxWaitMs,
    wait: wantsWait,
    childGlobalArgs = ["--json"],
    ttlSeconds: planTtlSeconds = null,
    name: planInstanceName = null,
    gpuNum: planGpuNum = 1,
  } = retryPlan;
  const candidateNames = candidates.map((c) => c.gpu);
  const isVerbose = childGlobalArgs.includes("--verbose");
  const secretToken = childEnv?.AUTODL_TOKEN ?? null;

  // When the user did not supply `--name`, tag this run's `create` calls with a unique
  // per-run instance name so post-interrupt orphan `ls` diffs can unambiguously prove
  // ownership and NEVER stop another user/agent's concurrent instance!
  const hasUniqueRunName = !planInstanceName;
  const effectiveRunName = planInstanceName ?? `retry-${randomUUID().slice(0, 8)}`;

  const attachRunName = (forwardArgs) => {
    if (!hasUniqueRunName) return forwardArgs;
    if (forwardArgs.some((a) => a === "--name" || a.startsWith("--name="))) return forwardArgs;
    const sepIdx = forwardArgs.indexOf("--");
    if (sepIdx >= 0) {
      return [
        ...forwardArgs.slice(0, sepIdx),
        `--name=${effectiveRunName}`,
        ...forwardArgs.slice(sepIdx),
      ];
    }
    return [...forwardArgs, `--name=${effectiveRunName}`];
  };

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
  let stdoutDead = Boolean(stdout?.destroyed || stdout?.writableEnded || stdout?.writableErrored);
  let stderrDead = Boolean(stderr?.destroyed || stderr?.writableEnded || stderr?.writableErrored);
  let stderrBackpressured = false;
  let stderrPendingTimedOutWrites = 0;
  let stdoutStalledOnAbort = false;
  let duplicateNoticePrinted = false;

  const isAborted = () => abortController.signal.aborted;
  const getOutputDead = () => ({ stdout: stdoutDead, stderr: stderrDead });

  const refreshStderrBackpressure = () => {
    if (!stderrBackpressured) return false;
    if (
      stderrPendingTimedOutWrites === 0 &&
      (typeof stderr?.writableLength !== "number" || stderr.writableLength === 0)
    ) {
      stderrBackpressured = false;
      return false;
    }
    return true;
  };

  const isStderrBackpressured = () =>
    Boolean(refreshStderrBackpressure() || (stderr?.writableLength ?? 0) > 0);

  const onStderrDrain = () => {
    if (stderrPendingTimedOutWrites === 0) {
      stderrBackpressured = false;
    }
  };

  const safeStderrWrite = (text) => {
    if (!stderr || stderrDead || refreshStderrBackpressure() || stderr.destroyed || stderr.writableEnded) {
      return;
    }
    try {
      const ok = stderr.write(text, (err) => {
        if (err) {
          onOutputLost("stderr");
        } else if (stderrPendingTimedOutWrites === 0 && (stderr?.writableLength ?? 0) === 0) {
          stderrBackpressured = false;
        }
      });
      if (ok === false) {
        stderrBackpressured = true;
      }
    } catch {
      onOutputLost("stderr");
    }
  };

  const logProgress = (line) => {
    safeStderrWrite(`${line}\n`);
  };

  /**
   * Async progress write that confirms stderr accepted the line (catching async EPIPE
   * from a broken pipe that arrived during sleep BEFORE we spawn another `create`),
   * while racing against `abortController.signal` and `streamWriteTimeoutMs` so a full
   * undrained 64 KiB pipe NEVER hangs the wrapper or blocks SIGTERM/SIGINT, AND clears
   * backpressure in the write's completion callback once the pipe recovers (even when
   * Node does not emit `"drain"` for short writes!).
   */
  const logProgressAsync = async (line) => {
    if (!stderr) return true;
    if (stderrDead) return false;
    if (refreshStderrBackpressure()) return !isAborted();
    let timedOutThisWrite = false;
    const res = await writeStreamChecked(stderr, `${line}\n`, {
      isDead: stderrDead,
      signal: abortController.signal,
      timeoutMs: streamWriteTimeoutMs,
      onWriteComplete: (err) => {
        if (timedOutThisWrite) {
          stderrPendingTimedOutWrites = Math.max(0, stderrPendingTimedOutWrites - 1);
        }
        if (err) {
          onOutputLost("stderr");
        } else if (stderrPendingTimedOutWrites === 0 && (stderr?.writableLength ?? 0) === 0) {
          stderrBackpressured = false;
        }
      },
    });
    if (res.aborted) {
      return false;
    }
    if (!res.ok) {
      onOutputLost("stderr");
      return false;
    }
    if (res.timedOut) {
      // Pipe buffer is full (slow/undrained reader), NOT broken — wait for completion callback to recover.
      timedOutThisWrite = true;
      stderrPendingTimedOutWrites++;
      stderrBackpressured = true;
    }
    return !isAborted();
  };

  const mirrorVerboseStderr = (res) => {
    if (!isVerbose || !res?.stderr) return;
    const tail = redactDiagnosticTail(res.stderr, { secretToken, maxLen: 400 });
    if (tail) {
      logProgress(`  [upstream stderr] ${tail}`);
    }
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
  stderr?.on("drain", onStderrDrain);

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
    stderr?.off("drain", onStderrDrain);
    abortSignal?.removeEventListener("abort", onExternalAbort);
  };

  const startedAt = now();
  const deadline = startedAt + maxWaitMs;
  let attempts = 0;
  let round = 0;
  const triedGpus = [];
  const triedGpuSet = new Set();

  let lsForwardArgsCache = null;
  const getLsForwardArgs = () => {
    if (!lsForwardArgsCache) {
      lsForwardArgsCache = evaluatePolicy([...childGlobalArgs, "ls"], policy).forwardArgs;
    }
    return lsForwardArgsCache;
  };

  const buildInterruptedNoInstance = ({
    inFlightUncertain = false,
    orphanCheckAttempted = false,
    ambiguousOrphanCandidates = [],
  } = {}) => {
    const elapsedMs = Math.max(0, now() - startedAt);
    if (inFlightUncertain) {
      const hasAmbiguous = ambiguousOrphanCandidates.length > 0;
      const candidateSummary = hasAmbiguous
        ? ambiguousOrphanCandidates
            .map((c) => `${c.uuid}${c.gpuSpec ? `(${c.gpuSpec}×${c.gpuNum ?? 1})` : ""}`)
            .join(", ")
        : "";
      const runNameNote = `（本次建卡使用的实例名为 "${effectiveRunName}"）`;
      return {
        ok: false,
        exitCode: interruptExitCode,
        error: {
          code: "INTERRUPTED",
          message: hasAmbiguous
            ? `retry-create 在建卡请求进行中被 ${interruptReason} 中断，检测到新出现的候选实例但无法唯一确认为本次创建（已保守跳过自动关机以避免误停其他任务）：${candidateSummary}${runNameNote}。`
            : `retry-create 在建卡请求进行中被 ${interruptReason} 中断，无法确认远端是否已创建实例${runNameNote}。`,
          hint: hasAmbiguous
            ? `请立即运行 \`ls --json\` 按本次实例名 "${effectiveRunName}" 核对候选实例（${candidateSummary}），切勿误停其他任务的实例；如确认是本次创建请执行 \`stop <id> --json\` 直至状态为 shutdown。`
            : `请立即运行 \`ls --json\` 按本次实例名 "${effectiveRunName}" 检查是否有新创建的实例，如有请执行 \`stop <id> --json\` 直至状态为 shutdown。`,
          details: {
            signal: interruptReason,
            attempts,
            elapsedMs,
            triedGpus,
            candidates: candidateNames,
            runName: effectiveRunName,
            abortedAfterCreate: false,
            inFlightUncertain: true,
            ...(orphanCheckAttempted ? { orphanCheckAttempted: true } : {}),
            ...(hasAmbiguous ? { ambiguousOrphanCandidates } : {}),
          },
        },
        outputDead: getOutputDead(),
        mayHaveLiveInstance: true,
        ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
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
          runName: effectiveRunName,
          abortedAfterCreate: false,
        },
      },
      outputDead: getOutputDead(),
      ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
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

  /**
   * Boot-aware bounded cleanup:
   * - Polls `ls --json` first; NEVER calls upstream `stop` while status is `"creating"`
   *   (upstream `stop` ignores power_off on creating instances yet marks them stopped and
   *   deletes their `state.json` TTL entry!).
   * - Once status enters `"starting"` or `"running"`, calls `stop <uuid> --json` and
   *   re-verifies via `ls --json`, resending `stop` as needed for up to `cleanupTimeoutMs` (3m).
   * - Derives `cleanup.stopped` STRICTLY from `CONFIRMED_STOPPED_STATUSES` (`shutdown` /
   *   `shutting_down` / `released` / `releasing`) — NEVER from `"creating"` or `"unknown"`.
   * - If cleanup still times out without confirming stop, restores the TTL ledger entry
   *   in `state.json` so `guard sweep` will still catch it.
   */
  const cleanupCreatedInstance = async (
    uuid,
    { ttlSeconds = planTtlSeconds, name = effectiveRunName, createdAt = now() } = {},
  ) => {
    currentPhase = "cleanup";
    logProgress(`⚠ 收到中断信号（${interruptReason}），正在对已创建实例 ${uuid} 执行自动关机清理…`);

    let stopForwardArgs;
    let lsForwardArgs;
    try {
      stopForwardArgs = evaluatePolicy([...childGlobalArgs, "stop", uuid], policy).forwardArgs;
      lsForwardArgs = getLsForwardArgs();
    } catch (err) {
      const ledgerRestored = restoreTtlLedgerEntry({
        configDir: childEnv?.AUTODL_CONFIG_DIR,
        uuid,
        name,
        ttlSeconds,
        createdAt,
        now,
      });
      return {
        stopAttempted: false,
        stopped: false,
        status: "unknown",
        ...(ledgerRestored ? { ledgerRestored: true } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const cleanupDeadline = now() + Math.max(0, cleanupTimeoutMs);
    let stopAttempted = false;
    let status = "unknown";
    let lastError = null;
    let consecutiveNotFound = 0;

    const pollStatusOnce = async () => {
      try {
        const lsRes = await executeCommand(lsForwardArgs, {
          phase: "cleanup-ls",
          signal: undefined,
          abortMode: "immediate",
          timeoutMs: cleanupCommandTimeoutMs,
        });
        mirrorVerboseStderr(lsRes);
        const lsParsed = parseStrictJsonObject(lsRes?.stdout);
        if (lsRes?.exitCode === EXIT_CODE.OK && lsParsed?.ok === true && Array.isArray(lsParsed.data)) {
          const inst = lsParsed.data.find((item) => item && item.uuid === uuid);
          if (inst && typeof inst.status === "string") {
            return { ok: true, found: true, status: inst.status };
          }
          return { ok: true, found: false, status: null };
        }
        return {
          ok: false,
          found: false,
          status: null,
          error:
            lsParsed?.error?.message ??
            redactDiagnosticTail(lsRes?.stderr, { secretToken }) ??
            `ls 退出码 ${lsRes?.exitCode ?? "unknown"}`,
        };
      } catch (err) {
        return {
          ok: false,
          found: false,
          status: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const runStopOnce = async () => {
      stopAttempted = true;
      try {
        const stopRes = await executeCommand(stopForwardArgs, {
          phase: "cleanup-stop",
          signal: undefined,
          abortMode: "immediate",
          timeoutMs: cleanupCommandTimeoutMs,
        });
        mirrorVerboseStderr(stopRes);
        const stopParsed = parseStrictJsonObject(stopRes?.stdout);
        if (stopParsed?.ok === true && stopParsed.data) {
          const stopStatus =
            typeof stopParsed.data.status === "string" ? stopParsed.data.status : "unknown";
          return {
            ok: true,
            status: stopStatus,
            exitCode: stopRes.exitCode,
            notFound: false,
          };
        }
        if (
          stopParsed?.error?.code === "NOT_FOUND" ||
          stopRes?.exitCode === EXIT_CODE.NOT_FOUND
        ) {
          return {
            ok: false,
            status: "not_found",
            exitCode: stopRes?.exitCode ?? EXIT_CODE.NOT_FOUND,
            notFound: true,
            error: stopParsed?.error?.message ?? "实例不存在",
          };
        }
        return {
          ok: false,
          status: "unknown",
          exitCode: stopRes?.exitCode ?? EXIT_CODE.GENERIC,
          notFound: false,
          error:
            stopParsed?.error?.message ??
            redactDiagnosticTail(stopRes?.stderr, { secretToken }) ??
            redactDiagnosticTail(stopRes?.spawnError, { secretToken }) ??
            `stop 命令退出码 ${stopRes?.exitCode ?? "unknown"}`,
        };
      } catch (err) {
        return {
          ok: false,
          status: "unknown",
          exitCode: EXIT_CODE.GENERIC,
          notFound: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    let iteration = 0;
    while (true) {
      iteration++;
      const lsCheck = await pollStatusOnce();

      if (lsCheck.ok && lsCheck.found) {
        consecutiveNotFound = 0;
        status = lsCheck.status;

        if (CONFIRMED_STOPPED_STATUSES.has(status)) {
          lastError = null;
          break;
        }

        if (status === "failed") {
          lastError = `实例状态为 "${status}"`;
          break;
        }

        if (status === "creating") {
          logProgress(`  · 实例 ${uuid} 仍在创建中（creating），等待进入可关机状态后自动关机…`);
        } else {
          // Instance is `starting`, `running`, or another active state -> send `stop`.
          const stopOutcome = await runStopOnce();
          if (stopOutcome.notFound) {
            status = "not_found";
            lastError = stopOutcome.error;
            break;
          }
          if (stopOutcome.ok) {
            if (stopOutcome.status !== "unknown") {
              status = stopOutcome.status;
            }
            if (CONFIRMED_STOPPED_STATUSES.has(status)) {
              // Follow up once with `ls --json` to observe `shutdown` or catch a reverted status.
              const verify = await pollStatusOnce();
              if (verify.ok && verify.found) {
                status = verify.status;
                if (CONFIRMED_STOPPED_STATUSES.has(status)) {
                  lastError = null;
                  break;
                }
                lastError = `stop 后复核状态仍为 "${status}"`;
              } else {
                // Upstream `stop` already observed `shutdown`/`shutting_down` via getInstanceStatus.
                lastError = null;
                break;
              }
            } else {
              lastError = `stop 后实例状态仍为 "${status}"`;
            }
          } else {
            lastError = stopOutcome.error;
          }
        }
      } else if (lsCheck.ok && !lsCheck.found) {
        consecutiveNotFound++;
        if (consecutiveNotFound >= 2) {
          const stopOutcome = await runStopOnce();
          if (stopOutcome.notFound) {
            status = "not_found";
            lastError = stopOutcome.error;
            break;
          }
          if (stopOutcome.ok && stopOutcome.status !== "unknown") {
            status = stopOutcome.status;
            if (CONFIRMED_STOPPED_STATUSES.has(status)) {
              lastError = null;
              break;
            }
            lastError = `stop 返回状态 "${status}"（未确认关机）`;
          } else if (!stopOutcome.ok) {
            lastError = stopOutcome.error;
          }
        }
      } else {
        // `ls` failed transiently: still attempt `stop`, but NEVER trust `creating` or `unknown`!
        lastError = lsCheck.error ?? "ls 状态查询失败";
        const stopOutcome = await runStopOnce();
        if (stopOutcome.notFound) {
          status = "not_found";
          lastError = stopOutcome.error;
          break;
        }
        if (stopOutcome.ok) {
          if (stopOutcome.status !== "unknown") {
            status = stopOutcome.status;
          }
          if (CONFIRMED_STOPPED_STATUSES.has(status)) {
            lastError = null;
            break;
          }
          // Low 2: upstream `stop` calls untrackInstance() when status is "creating"/"unknown";
          // restore the TTL ledger entry immediately so even a subsequent SIGKILL won't lose it.
          restoreTtlLedgerEntry({
            configDir: childEnv?.AUTODL_CONFIG_DIR,
            uuid,
            name,
            ttlSeconds,
            createdAt,
            now,
          });
          lastError = `stop 返回状态 "${stopOutcome.status}"（未确认关机）`;
        } else {
          lastError = stopOutcome.error ?? lastError;
        }
      }

      const remainingMs = cleanupDeadline - now();
      if (remainingMs <= 0) {
        if (!lastError) {
          lastError = `清理等待超时（${formatElapsedMs(cleanupTimeoutMs)}），实例状态仍为 "${status}"`;
        }
        break;
      }

      const waitMs = cleanupPollMs > 0 ? Math.min(cleanupPollMs, remainingMs) : 0;
      if (waitMs > 0) {
        await sleep(waitMs, undefined);
      } else if (iteration >= 50) {
        if (!lastError) {
          lastError = `清理轮询达到上限，实例状态仍为 "${status}"`;
        }
        break;
      }
    }

    // Medium 2: derive `stopped` STRICTLY from confirmed stopped statuses.
    const stopped = CONFIRMED_STOPPED_STATUSES.has(status);
    let ledgerRestored = false;
    if (!stopped && status !== "not_found" && status !== "failed") {
      ledgerRestored = restoreTtlLedgerEntry({
        configDir: childEnv?.AUTODL_CONFIG_DIR,
        uuid,
        name,
        ttlSeconds,
        createdAt,
        now,
      });
    }

    return {
      stopAttempted,
      stopped,
      status,
      ...(ledgerRestored ? { ledgerRestored: true } : {}),
      ...(lastError && !stopped ? { error: lastError } : {}),
    };
  };

  const buildInterruptedAfterCreate = async (
    uuid,
    selectedGpu,
    {
      ttlSeconds = planTtlSeconds,
      name = effectiveRunName,
      createdAt = now(),
      detectedViaLsDiff = false,
    } = {},
  ) => {
    const cleanup = await cleanupCreatedInstance(uuid, { ttlSeconds, name, createdAt });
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
          runName: effectiveRunName,
          abortedAfterCreate: true,
          instanceUuid: uuid,
          ...(detectedViaLsDiff ? { detectedViaLsDiff: true } : {}),
          cleanup,
        },
      },
      outputDead: getOutputDead(),
      ...(!cleanup.stopped ? { mayHaveLiveInstance: true } : {}),
      ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
      ...(stdoutStalledOnAbort ? { stdoutStalledOnAbort: true } : {}),
    };
  };

  /**
   * Take a fresh pre-create `ls --json` snapshot so orphan diffs only see instances
   * created during THIS specific attempt (never stale instances from 20m earlier).
   */
  const takeFreshLsSnapshot = async () => {
    if (!snapshotExisting) return null;
    currentPhase = "snapshot";
    try {
      const snapRes = await executeCommand(getLsForwardArgs(), {
        phase: "snapshot-ls",
        signal: abortController.signal,
        abortMode: "immediate",
        timeoutMs: Math.min(cleanupCommandTimeoutMs, 15_000),
      });
      mirrorVerboseStderr(snapRes);
      if (isAborted()) return null;
      const snapParsed = parseStrictJsonObject(snapRes?.stdout);
      if (
        snapRes?.exitCode === EXIT_CODE.OK &&
        snapParsed?.ok === true &&
        Array.isArray(snapParsed.data)
      ) {
        return new Set(
          snapParsed.data
            .filter((item) => item && typeof item.uuid === "string")
            .map((item) => item.uuid.trim()),
        );
      }
      return null;
    } catch {
      return null;
    } finally {
      currentPhase = "idle";
    }
  };

  const normalizeInstanceSpecId = (rawSpec) => {
    if (typeof rawSpec !== "string" || !rawSpec.trim()) return null;
    return resolveKnownGpuSpec(rawSpec)?.id ?? rawSpec.trim().toLowerCase();
  };

  /**
   * Compare `ls --json` against the fresh pre-attempt snapshot ONLY after an ambiguous
   * interrupted `create` outcome (timeout, network error, crash, signal).
   *
   * Safety invariant (never stop another user/agent's instance):
   * - Require exact match on GPU spec (`specId`), GPU count (`gpuNum`), AND our unique
   *   per-run generated instance name (`hasUniqueRunName && item.name === effectiveRunName`).
   * - Auto-stop ONLY when there is strictly 1 unambiguous exact match.
   * - Otherwise return all newly appearing candidates as `ambiguous` so the caller can
   *   report them WITHOUT stopping any unrelated instance.
   */
  const findNewOrphanMatch = async (beforeUuids, candidate) => {
    // Finding 7: even if the pre-create `ls` snapshot failed (`beforeUuids === null`),
    // a unique per-run `retry-<hex>` name is still sufficient to unambiguously identify
    // our own orphan instance without touching any unrelated instances.
    if (beforeUuids === null && !hasUniqueRunName) {
      return { exactUuid: null, ambiguous: [] };
    }
    let lsForwardArgs;
    try {
      lsForwardArgs = getLsForwardArgs();
    } catch {
      return { exactUuid: null, ambiguous: [] };
    }

    const expectedSpecId =
      candidate.specId ?? normalizeInstanceSpecId(candidate.gpu);

    const maxProbes = 2;
    let lastAdded = [];
    for (let probe = 0; probe < maxProbes; probe++) {
      if (probe > 0) {
        const delayMs = Math.min(cleanupPollMs, 3_000);
        if (delayMs > 0) {
          await sleep(delayMs, undefined);
        }
      }
      try {
        const lsRes = await executeCommand(lsForwardArgs, {
          phase: "orphan-check-ls",
          signal: undefined,
          abortMode: "immediate",
          timeoutMs: cleanupCommandTimeoutMs,
        });
        mirrorVerboseStderr(lsRes);
        const lsParsed = parseStrictJsonObject(lsRes?.stdout);
        if (lsRes?.exitCode === EXIT_CODE.OK && lsParsed?.ok === true && Array.isArray(lsParsed.data)) {
          const active = lsParsed.data.filter(
            (item) =>
              item &&
              isValidCreatedUuid(item.uuid) &&
              item.status !== "released" &&
              item.status !== "releasing" &&
              item.status !== "failed",
          );
          const pool =
            beforeUuids !== null
              ? active.filter((item) => !beforeUuids.has(item.uuid.trim()))
              : active;

          const exact = pool.filter((item) => {
            const itemSpecId = normalizeInstanceSpecId(item.gpuSpec);
            const specMatches = expectedSpecId != null && itemSpecId === expectedSpecId;
            const numMatches =
              typeof item.gpuNum === "number" && item.gpuNum === planGpuNum;
            const nameMatches =
              hasUniqueRunName &&
              typeof item.name === "string" &&
              item.name === effectiveRunName;
            return specMatches && numMatches && nameMatches;
          });

          if (exact.length === 1) {
            return { exactUuid: exact[0].uuid.trim(), ambiguous: [] };
          }

          if (beforeUuids !== null && pool.length > 0) {
            lastAdded = pool;
            if (probe === maxProbes - 1) {
              return {
                exactUuid: null,
                ambiguous: lastAdded.map((item) => ({
                  uuid: item.uuid.trim(),
                  name: typeof item.name === "string" ? item.name : null,
                  gpuSpec: typeof item.gpuSpec === "string" ? item.gpuSpec : null,
                  gpuNum: typeof item.gpuNum === "number" ? item.gpuNum : null,
                  status: typeof item.status === "string" ? item.status : "unknown",
                })),
              };
            }
          }
        }
      } catch {
        // Ignore transient probe errors.
      }
    }
    return {
      exactUuid: null,
      ambiguous: lastAdded.map((item) => ({
        uuid: item.uuid.trim(),
        name: typeof item.name === "string" ? item.name : null,
        gpuSpec: typeof item.gpuSpec === "string" ? item.gpuSpec : null,
        gpuNum: typeof item.gpuNum === "number" ? item.gpuNum : null,
        status: typeof item.status === "string" ? item.status : "unknown",
      })),
    };
  };

  /**
   * Deliver final success output (when `emitFinalOutput` is enabled) and confirm the
   * kernel ACTUALLY accepted the UUID into `stdout` before returning exit 0:
   * - Uses `timeoutMs: 0` + `signal: abortController.signal` so a full shared `2>&1` pipe
   *   is NEVER falsely treated as delivered on timeout, waits for drain if healthy, and
   *   stops the GPU immediately if a signal (`SIGTERM`/`SIGINT`) or `EPIPE` arrives first!
   * - Low 3: Once `writeRes.delivered === true` (`ok: true` was accepted by stdout),
   *   never stop the handed-off instance even if a signal arrived mid-flush.
   */
  const finalizeSuccess = async (uuid, selectedGpu, createData, createdAt, finalStatus) => {
    const ttlSeconds =
      typeof createData?.ttlSeconds === "number" && createData.ttlSeconds > 0
        ? createData.ttlSeconds
        : planTtlSeconds;

    if (isAborted() || stdoutDead) {
      if (!isAborted()) onOutputLost("stdout");
      return await buildInterruptedAfterCreate(uuid, selectedGpu, {
        ttlSeconds,
        name: effectiveRunName,
        createdAt,
      });
    }

    const data = {
      ...createData,
      uuid,
      status: finalStatus,
      retry: {
        attempts,
        elapsedMs: Math.max(0, now() - startedAt),
        candidates: candidateNames,
        selectedGpu,
      },
    };

    if (emitFinalOutput) {
      const payload = formatRetrySuccessOutput(wantsJson, data);
      const writeRes = await writeStreamChecked(stdout, payload, {
        isDead: stdoutDead,
        signal: abortController.signal,
        timeoutMs: 0,
      });
      if (!writeRes.delivered) {
        if (writeRes.aborted) {
          stdoutStalledOnAbort = true;
          stdoutDead = true;
          // Issue 4: cancel any unsent `{ ok: true, uuid }` queued in libuv on stalled stdout so
          // a reader draining during cleanup never receives a bogus success payload for a stopped GPU!
          // Note: Node overrides `process.stdout.destroy()` as a no-op; closing `_handle` cancels
          // the queued `uv_write` with ECANCELED while keeping fd 2 (`stderr`) open under `2>&1`.
          try {
            if (typeof stdout?._handle?.close === "function") {
              stdout._handle.close();
            } else if (typeof stdout?.destroy === "function" && !stdout.destroyed) {
              stdout.destroy();
            }
          } catch {
            // Ignore teardown error.
          }
        } else {
          onOutputLost("stdout");
        }
        return await buildInterruptedAfterCreate(uuid, selectedGpu, {
          ttlSeconds,
          name: effectiveRunName,
          createdAt,
        });
      }
      return {
        ok: true,
        exitCode: EXIT_CODE.OK,
        data,
        emitted: true,
        outputDead: getOutputDead(),
        ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
      };
    }

    return {
      ok: true,
      exitCode: EXIT_CODE.OK,
      data,
      outputDead: getOutputDead(),
      ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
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

        // Confirm output pipe is still alive asynchronously (catches async EPIPE from
        // pipes closed during backoff sleep BEFORE spawning another `create`), without
        // hanging if stderr's pipe buffer is full.
        const progressOk = await logProgressAsync(
          `↻ 第 ${attempts + 1} 次尝试创建实例（GPU: ${candidate.gpu}，第 ${round} 轮，已等待 ${formatElapsedMs(now() - startedAt)} / 上限 ${formatElapsedMs(maxWaitMs)}）…`,
        );

        if (!progressOk || isAborted()) {
          return buildInterruptedNoInstance();
        }

        // Refresh `ls --json` snapshot right before THIS `create` attempt so orphan diff
        // cannot be confused by instances created minutes earlier.
        const beforeUuids = await takeFreshLsSnapshot();
        if (isAborted()) {
          return buildInterruptedNoInstance();
        }
        // Finding 5: re-check `--max-wait` after a slow snapshot BEFORE recording this attempt
        // or adding `candidate.gpu` to `triedGpus`.
        if (attempts > 0 && now() >= deadline) {
          return buildNoStockExhausted();
        }

        attempts++;
        if (!triedGpuSet.has(candidate.gpu)) {
          triedGpuSet.add(candidate.gpu);
          triedGpus.push(candidate.gpu);
        }

        const attemptForwardArgs = attachRunName(candidate.forwardArgs);

        let res;
        currentPhase = "create";
        const attemptStartedAt = now();
        try {
          res = await executeCommand(attemptForwardArgs, {
            phase: "create",
            signal: abortController.signal,
            abortMode: "grace",
            abortGraceMs: inFlightGraceMs,
          });
        } catch (err) {
          currentPhase = "idle";
          if (isAborted()) {
            const match = await findNewOrphanMatch(beforeUuids, candidate);
            if (match.exactUuid) {
              return await buildInterruptedAfterCreate(match.exactUuid, candidate.gpu, {
                createdAt: attemptStartedAt,
                detectedViaLsDiff: true,
              });
            }
            return buildInterruptedNoInstance({
              inFlightUncertain: true,
              orphanCheckAttempted: beforeUuids !== null || hasUniqueRunName,
              ambiguousOrphanCandidates: match.ambiguous,
            });
          }
          return {
            ok: false,
            exitCode: EXIT_CODE.GENERIC,
            error: {
              code: "GENERIC",
              message: `建卡子进程执行异常：${err instanceof Error ? err.message : String(err)}`,
              hint: `${NON_NO_STOCK_HINT}（本次实例名："${effectiveRunName}"）`,
              details: {
                attempts,
                elapsedMs: Math.max(0, now() - startedAt),
                triedGpus,
                candidates: candidateNames,
                lastGpu: candidate.gpu,
                runName: effectiveRunName,
              },
            },
            mayHaveLiveInstance: true,
            outputDead: getOutputDead(),
            ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
          };
        }
        currentPhase = "idle";
        mirrorVerboseStderr(res);

        const parsed = parseStrictJsonObject(res?.stdout);
        const parsedUuid = isValidCreatedUuid(parsed?.data?.uuid)
          ? parsed.data.uuid.trim()
          : null;
        const parsedTtlSeconds =
          typeof parsed?.data?.ttlSeconds === "number" && parsed.data.ttlSeconds > 0
            ? parsed.data.ttlSeconds
            : planTtlSeconds;

        // 1a. Normal success check (checked BEFORE interrupt handling so an in-flight
        // create that succeeded right as SIGINT arrived is immediately cleaned up).
        if (
          res?.exitCode === EXIT_CODE.OK &&
          res?.signal == null &&
          parsed?.ok === true &&
          parsedUuid
        ) {
          if (isAborted()) {
            return await buildInterruptedAfterCreate(parsedUuid, candidate.gpu, {
              ttlSeconds: parsedTtlSeconds,
              createdAt: attemptStartedAt,
            });
          }
          created = {
            uuid: parsedUuid,
            selectedGpu: candidate.gpu,
            createData: parsed.data,
            createdAt: attemptStartedAt,
            ttlSeconds: parsedTtlSeconds,
          };
          break retryLoop;
        }

        // 1b. Interrupt arrived during the in-flight attempt:
        // - If stdout already contains a valid UUID (even on non-zero exit / signal), clean it up!
        // - If outcome is a deterministic pre-allocation rejection (NO_STOCK, INSUFFICIENT_BALANCE,
        //   AUTH_INVALID, USAGE, GUARD_BLOCKED, NOT_FOUND), no instance was created — skip diff!
        // - Only for ambiguous outcomes (timeout, network error, API 5xx, crash, signal kill),
        //   diff `ls --json` and require exact match on GPU spec, count & unique per-run name.
        const isExactNoStock =
          res?.signal == null &&
          res?.exitCode === EXIT_CODE.NO_STOCK &&
          parsed?.ok === false &&
          parsed?.error?.code === "NO_STOCK";

        const isDeterministicNoCreate =
          res?.signal == null &&
          !res?.timedOut &&
          parsed?.ok === false &&
          typeof parsed?.error?.code === "string" &&
          DETERMINISTIC_NO_CREATE_CODES.has(parsed.error.code);

        if (isAborted()) {
          if (parsedUuid) {
            return await buildInterruptedAfterCreate(parsedUuid, candidate.gpu, {
              ttlSeconds: parsedTtlSeconds,
              createdAt: attemptStartedAt,
            });
          }
          if (!isDeterministicNoCreate) {
            const match = await findNewOrphanMatch(beforeUuids, candidate);
            if (match.exactUuid) {
              return await buildInterruptedAfterCreate(match.exactUuid, candidate.gpu, {
                createdAt: attemptStartedAt,
                detectedViaLsDiff: true,
              });
            }
            return buildInterruptedNoInstance({
              inFlightUncertain: true,
              orphanCheckAttempted: beforeUuids !== null || hasUniqueRunName,
              ambiguousOrphanCandidates: match.ambiguous,
            });
          }
          return buildInterruptedNoInstance({ inFlightUncertain: false });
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

        const childStderrTail = redactDiagnosticTail(res?.stderr, { secretToken });
        const spawnErrTail = redactDiagnosticTail(res?.spawnError, { secretToken });

        const errCode = hasUpstreamError ? parsed.error.code : "GENERIC";
        const errExitCode =
          hasUpstreamError && typeof res?.exitCode === "number" && res.exitCode > 0
            ? res.exitCode
            : EXIT_CODE.GENERIC;
        const errMessage = parsedUuid
          ? `建卡子进程输出了实例 ${parsedUuid} 后异常退出（退出码 ${res?.exitCode ?? "unknown"}${res?.signal ? `，信号 ${res.signal}` : ""}）`
          : hasUpstreamError
            ? (parsed.error.message ?? `建卡失败（${errCode}）`)
            : res?.signal
              ? `建卡子进程被信号 ${res.signal} 终止`
              : spawnErrTail
                ? `建卡子进程启动失败：${spawnErrTail}`
                : `建卡返回异常响应（退出码 ${res?.exitCode ?? "unknown"}，输出无法解析为有效 JSON）`;
        const upstreamHint =
          hasUpstreamError && typeof parsed.error.hint === "string" && parsed.error.hint.trim()
            ? parsed.error.hint.trim()
            : null;
        const combinedHint = parsedUuid
          ? `实例 ${parsedUuid} 可能已开始计费；请立即运行 \`ls --json\` 核查，如不再需要请执行 \`stop ${parsedUuid} --json\`。`
          : upstreamHint
            ? `${upstreamHint} ${NON_NO_STOCK_HINT}（本次实例名："${effectiveRunName}"）`
            : `${NON_NO_STOCK_HINT}（本次实例名："${effectiveRunName}"）`;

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
              runName: effectiveRunName,
              ...(parsedUuid ? { instanceUuid: parsedUuid } : {}),
              ...(hasUpstreamError && parsed.error.requestId
                ? { requestId: parsed.error.requestId }
                : {}),
              ...(childStderrTail ? { childStderr: childStderrTail } : {}),
              ...(spawnErrTail ? { spawnError: spawnErrTail } : {}),
            },
          },
          ...(!isDeterministicNoCreate || parsedUuid ? { mayHaveLiveInstance: true } : {}),
          outputDead: getOutputDead(),
          ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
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

      const roundLogOk = await logProgressAsync(
        `  · 第 ${round} 轮均无余量，${(jitteredSleepMs / 1000).toFixed(1)}s 后重试（已等待 ${formatElapsedMs(now() - startedAt)} / 上限 ${formatElapsedMs(maxWaitMs)}）…`,
      );
      if (!roundLogOk || isAborted()) {
        return buildInterruptedNoInstance();
      }

      currentPhase = "sleep";
      const sleptOk = await sleep(jitteredSleepMs, abortController.signal);
      currentPhase = "idle";
      if (!sleptOk || isAborted()) {
        return buildInterruptedNoInstance();
      }
    }

    // 2. Instance allocated! Handle optional post-create `--wait` (independent 10m boot timeout).
    const { uuid, selectedGpu, createData, createdAt, ttlSeconds } = created;
    const initialStatus = typeof createData.status === "string" ? createData.status : "creating";

    if (!wantsWait) {
      return await finalizeSuccess(uuid, selectedGpu, createData, createdAt, initialStatus);
    }

    const waitIntroOk = await logProgressAsync(
      `✔ 实例 ${uuid} 已分配（GPU: ${selectedGpu}，共 ${attempts} 次尝试），正在等待进入 running 状态…`,
    );
    if (!waitIntroOk || isAborted()) {
      return await buildInterruptedAfterCreate(uuid, selectedGpu, {
        ttlSeconds,
        createdAt,
      });
    }

    const lsForwardArgs = getLsForwardArgs();
    const waitStartedAt = now();
    const waitDeadline = waitStartedAt + waitTimeoutMs;
    let lastStatus = initialStatus;
    let consecutivePollErrors = 0;

    while (true) {
      if (isAborted()) {
        return await buildInterruptedAfterCreate(uuid, selectedGpu, {
          ttlSeconds,
          createdAt,
        });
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
          return await buildInterruptedAfterCreate(uuid, selectedGpu, {
            ttlSeconds,
            createdAt,
          });
        }
        lsRes = {
          exitCode: EXIT_CODE.GENERIC,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          signal: null,
        };
      }
      mirrorVerboseStderr(lsRes);

      if (isAborted()) {
        return await buildInterruptedAfterCreate(uuid, selectedGpu, {
          ttlSeconds,
          createdAt,
        });
      }

      const lsParsed = parseStrictJsonObject(lsRes?.stdout);
      if (lsRes?.exitCode === EXIT_CODE.OK && lsParsed?.ok === true && Array.isArray(lsParsed.data)) {
        consecutivePollErrors = 0;
        const inst = lsParsed.data.find((item) => item && item.uuid === uuid);
        if (inst && typeof inst.status === "string") {
          lastStatus = inst.status;
        }

        if (lastStatus === "running") {
          return await finalizeSuccess(uuid, selectedGpu, createData, createdAt, "running");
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
                instanceUuid: uuid,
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

        const waitTickOk = await logProgressAsync(
          `  · 等待实例 ${uuid} 就绪（当前状态：${lastStatus}，已等待 ${formatElapsedMs(now() - waitStartedAt)}）…`,
        );
        if (!waitTickOk || isAborted()) {
          return await buildInterruptedAfterCreate(uuid, selectedGpu, {
            ttlSeconds,
            createdAt,
          });
        }
      } else {
        const pollErrCode = lsParsed?.error?.code;
        const childStderrTail = redactDiagnosticTail(lsRes?.stderr, { secretToken });
        const spawnErrTail = redactDiagnosticTail(lsRes?.spawnError, { secretToken });

        if (pollErrCode === "AUTH_INVALID" || lsRes?.exitCode === EXIT_CODE.AUTH) {
          return {
            ok: false,
            exitCode: EXIT_CODE.AUTH,
            error: {
              code: pollErrCode ?? "AUTH_INVALID",
              message: `实例 ${uuid} 已创建，但轮询开机状态时鉴权失败：${lsParsed?.error?.message ?? "Token 无效"}`,
              hint: `请检查 Token 后立即运行 \`ls --json\` 核查实例 ${uuid}（必要时执行 \`stop ${uuid} --json\`）。`,
              details: {
                instanceUuid: uuid,
                status: lastStatus,
                selectedGpu,
                attempts,
                elapsedMs: Math.max(0, now() - startedAt),
                triedGpus,
                candidates: candidateNames,
                ...(childStderrTail ? { childStderr: childStderrTail } : {}),
                ...(spawnErrTail ? { spawnError: spawnErrTail } : {}),
              },
            },
            mayHaveLiveInstance: true,
            outputDead: getOutputDead(),
            ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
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
                instanceUuid: uuid,
                status: lastStatus,
                selectedGpu,
                attempts,
                elapsedMs: Math.max(0, now() - startedAt),
                triedGpus,
                candidates: candidateNames,
                ...(childStderrTail ? { childStderr: childStderrTail } : {}),
                ...(spawnErrTail ? { spawnError: spawnErrTail } : {}),
              },
            },
            mayHaveLiveInstance: true,
            outputDead: getOutputDead(),
            ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
          };
        }
      }

      if (isAborted()) {
        return await buildInterruptedAfterCreate(uuid, selectedGpu, {
          ttlSeconds,
          createdAt,
        });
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
              instanceUuid: uuid,
              status: lastStatus,
              selectedGpu,
              attempts,
              elapsedMs: Math.max(0, now() - startedAt),
              triedGpus,
              candidates: candidateNames,
            },
          },
          mayHaveLiveInstance: true,
          outputDead: getOutputDead(),
          ...(isStderrBackpressured() ? { stderrBackpressured: true } : {}),
        };
      }

      const nextSleepMs = Math.min(waitPollMs, remainingWaitMs);
      const sleptOk = await sleep(nextSleepMs, abortController.signal);
      if (!sleptOk || isAborted()) {
        return await buildInterruptedAfterCreate(uuid, selectedGpu, {
          ttlSeconds,
          createdAt,
        });
      }
    }
  } finally {
    detachHandlers();
  }
}
