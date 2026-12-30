import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";

export const DEFAULT_SIGNAL_GRACE_MS = 30_000;

/**
 * Spawn a child process isolated in its own POSIX process group (`detached: true`)
 * so terminal Ctrl-C (SIGINT broadcast to the foreground process group) hits ONLY
 * this wrapper — preventing double-SIGINT delivery that would cause upstream `run`
 * and `deploy` to skip graceful GPU power_off.
 *
 * Signal translation & grace window:
 * - Upstream `run` and `deploy` handle only SIGINT and SIGTERM; SIGHUP (terminal
 *   close) and SIGQUIT would kill upstream outright without calling `power_off`.
 *   We translate SIGHUP and SIGQUIT to SIGTERM before forwarding.
 * - Upstream removes its signal handlers after the first signal, so a second rapid
 *   signal kills it mid-cleanup. We forward only the FIRST termination signal, then
 *   absorb duplicates for `graceMs` (default 30s) so graceful `power_off` completes.
 *
 * The child is NOT `.unref()`ed, so the wrapper waits for graceful shutdown to finish.
 */
export function spawnForwardedChildDetailed(
  command,
  args,
  { env, stdio = "inherit", cwd, graceMs = DEFAULT_SIGNAL_GRACE_MS } = {},
) {
  return new Promise((resolveExit, reject) => {
    const isPosix = process.platform !== "win32";
    const child = spawn(command, args, {
      stdio,
      env,
      cwd,
      detached: isPosix,
    });

    let settled = false;
    let firstForwardedAt = null;
    let firstSignal = null;
    let suppressedNoticePrinted = false;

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

    const forwardSignal = (incomingSig) => {
      if (settled || child.exitCode !== null || child.signalCode !== null) return;
      const translatedSig =
        incomingSig === "SIGHUP" || incomingSig === "SIGQUIT" ? "SIGTERM" : incomingSig;

      const now = Date.now();
      if (firstForwardedAt !== null) {
        const elapsed = now - firstForwardedAt;
        if (elapsed < graceMs) {
          if (!suppressedNoticePrinted) {
            suppressedNoticePrinted = true;
            const remainingSec = Math.max(1, Math.ceil((graceMs - elapsed) / 1000));
            try {
              process.stderr.write(
                `⚠ 正在等待实例安全收尾关机，已忽略重复中断信号（${remainingSec}s 宽限期内不强制终止）…\n`,
              );
            } catch {
              // Ignore EPIPE if stderr is closed (e.g. terminal hangup).
            }
          }
          return;
        }
        // Grace period expired — allow force forwarding so caller is never wedged forever.
        firstForwardedAt = now;
        sendToChild(translatedSig);
        return;
      }

      firstForwardedAt = now;
      firstSignal = incomingSig;
      sendToChild(translatedSig);
    };

    const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
    const handlers = new Map();
    for (const sig of signals) {
      const fn = () => forwardSignal(sig);
      handlers.set(sig, fn);
      process.on(sig, fn);
    }

    const cleanup = () => {
      for (const [sig, fn] of handlers) {
        process.off(sig, fn);
      }
    };

    child.on("error", (err) => {
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code, signal) => {
      settled = true;
      cleanup();
      let exitCode;
      if (signal) {
        const sigNum = osConstants.signals[signal];
        exitCode = typeof sigNum === "number" ? 128 + sigNum : 128;
      } else {
        exitCode = code ?? 1;
      }
      resolveExit({
        exitCode,
        terminatedBySignal: signal ?? null,
        forwardedSignal: firstSignal,
      });
    });
  });
}

export async function spawnForwardedChild(command, args, options = {}) {
  const result = await spawnForwardedChildDetailed(command, args, options);
  return result.exitCode;
}
