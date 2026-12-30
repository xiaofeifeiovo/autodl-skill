import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";

export const DEFAULT_SIGNAL_GRACE_MS = 30_000;

/**
 * Spawn a child process isolated in its own POSIX process group (`detached: true`)
 * with piped stdout/stderr drained through the wrapper.
 *
 * Why both process-group isolation AND piped stdout/stderr are required:
 * 1. Terminal Ctrl-C broadcasts SIGINT to the foreground process group. Isolating the
 *    child prevents double-SIGINT delivery that would trigger upstream's second-Ctrl-C
 *    force-quit and skip GPU `power_off`.
 * 2. Upstream `run`/`deploy` only handle SIGINT and SIGTERM; SIGHUP (terminal close)
 *    and SIGQUIT kill upstream immediately without `power_off`. We translate SIGHUP
 *    and SIGQUIT to SIGTERM and absorb duplicate signals during a 30s grace window.
 * 3. When a terminal closes (EIO) or an agent host pipe breaks (EPIPE), an inherited
 *    stderr/stdout causes upstream's `warn()` inside its signal handler to crash with
 *    uncaught EIO/EPIPE BEFORE `power_off` runs. Piping child stdout/stderr through
 *    the wrapper lets us swallow parent write errors, keep draining child pipes so
 *    cleanup never crashes or stalls, and trigger one SIGTERM when output is lost.
 *
 * The child is NOT `.unref()`ed, so the wrapper waits for graceful shutdown to finish.
 */
export function spawnForwardedChildDetailed(
  command,
  args,
  {
    env,
    cwd,
    graceMs = DEFAULT_SIGNAL_GRACE_MS,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  return new Promise((resolveExit, reject) => {
    const isPosix = process.platform !== "win32";
    const child = spawn(command, args, {
      stdio: ["inherit", "pipe", "pipe"],
      env,
      cwd,
      detached: isPosix,
    });

    let settled = false;
    let firstForwardedAt = null;
    let firstSignal = null;
    let suppressedNoticePrinted = false;
    let stdoutDead = false;
    let stderrDead = false;
    let stdoutPaused = false;
    let stderrPaused = false;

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
          if (!suppressedNoticePrinted && !stderrDead) {
            suppressedNoticePrinted = true;
            const remainingSec = Math.max(1, Math.ceil((graceMs - elapsed) / 1000));
            try {
              stderr.write(
                `⚠ 正在等待实例安全收尾关机，已忽略重复中断信号（${remainingSec}s 宽限期内不强制终止）…\n`,
              );
            } catch {
              stderrDead = true;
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

    const onOutputLost = (which) => {
      if (which === "stdout") {
        if (stdoutDead) return;
        stdoutDead = true;
        if (stdoutPaused) {
          stdoutPaused = false;
          try {
            child.stdout?.resume();
          } catch {
            // Ignore closed stream.
          }
        }
      } else {
        if (stderrDead) return;
        stderrDead = true;
        if (stderrPaused) {
          stderrPaused = false;
          try {
            child.stderr?.resume();
          } catch {
            // Ignore closed stream.
          }
        }
      }
      // Output sink disappeared (terminal closed / broken pipe): ask upstream to
      // gracefully power off instead of continuing unattended until TTL.
      forwardSignal("SIGTERM");
    };

    const onStdoutErr = () => onOutputLost("stdout");
    const onStderrErr = () => onOutputLost("stderr");
    const onStdoutDrain = () => {
      if (stdoutPaused) {
        stdoutPaused = false;
        try {
          child.stdout?.resume();
        } catch {
          // Ignore closed stream.
        }
      }
    };
    const onStderrDrain = () => {
      if (stderrPaused) {
        stderrPaused = false;
        try {
          child.stderr?.resume();
        } catch {
          // Ignore closed stream.
        }
      }
    };

    stdout.on("error", onStdoutErr);
    stdout.on("close", onStdoutErr);
    stdout.on("drain", onStdoutDrain);
    stderr.on("error", onStderrErr);
    stderr.on("close", onStderrErr);
    stderr.on("drain", onStderrDrain);

    child.stdout?.on("data", (chunk) => {
      if (stdoutDead) return; // Drain silently so child cleanup never hits EPIPE/EIO.
      try {
        const ok = stdout.write(chunk);
        if (!ok && !stdoutDead) {
          stdoutPaused = true;
          child.stdout?.pause();
        }
      } catch {
        onOutputLost("stdout");
      }
    });

    child.stderr?.on("data", (chunk) => {
      if (stderrDead) return; // Drain silently so child cleanup never hits EPIPE/EIO.
      try {
        const ok = stderr.write(chunk);
        if (!ok && !stderrDead) {
          stderrPaused = true;
          child.stderr?.pause();
        }
      } catch {
        onOutputLost("stderr");
      }
    });

    // Swallow stream errors on child pipes during abrupt teardown.
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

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
      stdout.off("error", onStdoutErr);
      stdout.off("close", onStdoutErr);
      stdout.off("drain", onStdoutDrain);
      stderr.off("error", onStderrErr);
      stderr.off("close", onStderrErr);
      stderr.off("drain", onStderrDrain);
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
