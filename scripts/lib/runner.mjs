import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";

/**
 * Spawn a child process isolated in its own POSIX process group (`detached: true`)
 * so terminal Ctrl-C (SIGINT broadcast to the foreground process group) hits ONLY
 * this wrapper — preventing double-SIGINT delivery that would cause upstream `run`
 * and `deploy` to skip graceful GPU power_off.
 *
 * The child is NOT `.unref()`ed, so the wrapper waits for graceful shutdown to finish.
 */
export function spawnForwardedChild(command, args, { env, stdio = "inherit", cwd } = {}) {
  return new Promise((resolveExit, reject) => {
    const isPosix = process.platform !== "win32";
    const child = spawn(command, args, {
      stdio,
      env,
      cwd,
      detached: isPosix,
    });

    let settled = false;
    const forwardSignal = (sig) => {
      if (settled || child.exitCode !== null || child.signalCode !== null) return;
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

    const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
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
      if (signal) {
        const sigNum = osConstants.signals[signal];
        resolveExit(typeof sigNum === "number" ? 128 + sigNum : 128);
      } else {
        resolveExit(code ?? 1);
      }
    });
  });
}
