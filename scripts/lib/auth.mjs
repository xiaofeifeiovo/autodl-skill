import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

export const KEYCHAIN_SERVICE = "autodl-safe-token";

export function safeConfigDir(home) {
  if (home) return join(home, ".config", "autodl-safe");
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg || join(homedir(), ".config"), "autodl-safe");
}

export function fallbackTokenPath(home) {
  return join(safeConfigDir(home), "token");
}

export function upstreamConfigPath(home) {
  if (home) return join(home, ".config", "autodl-cli", "config.json");
  const override = process.env.AUTODL_CONFIG_DIR?.trim();
  if (override) return join(override, "config.json");
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg || join(homedir(), ".config"), "autodl-cli", "config.json");
}

export function redactToken(token) {
  if (!token || token.length <= 8) return "****";
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

function keychainAccount() {
  try {
    const name = userInfo().username;
    if (name && /^[A-Za-z0-9._-]+$/.test(name)) return name;
  } catch {
    // Fallback below.
  }
  return "default";
}

function isMacOS() {
  return process.platform === "darwin";
}

export function readKeychainToken() {
  if (!isMacOS()) return null;
  try {
    const out = execFileSync(
      "security",
      ["find-generic-password", "-a", keychainAccount(), "-s", KEYCHAIN_SERVICE, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function writeKeychainToken(token) {
  if (!isMacOS()) {
    throw new Error("macOS Keychain 仅在 macOS 上可用");
  }
  const clean = token.trim();
  if (!clean) throw new Error("Token 不能为空");
  // Pass via stdin (`security -i`) + hex (`-X`) so the token never appears in `ps` argv
  // and cannot trigger shell/argument quoting bugs.
  const hex = Buffer.from(clean, "utf8").toString("hex");
  const account = keychainAccount();
  const cmd = `add-generic-password -U -a ${account} -s ${KEYCHAIN_SERVICE} -X ${hex}\n`;
  execFileSync("security", ["-i"], {
    input: cmd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function deleteKeychainToken() {
  if (!isMacOS()) return false;
  try {
    execFileSync(
      "security",
      ["delete-generic-password", "-a", keychainAccount(), "-s", KEYCHAIN_SERVICE],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    return true;
  } catch {
    return false;
  }
}

export function readFileToken(home = homedir()) {
  const file = fallbackTokenPath(home);
  if (!existsSync(file)) return null;
  const st = statSync(file);
  if (!st.isFile()) return null;
  // Refuse to read a token file readable by group or others on POSIX.
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    throw new Error(
      `拒绝读取权限过宽的 Token 文件 ${file}（当前权限 ${(st.mode & 0o777).toString(8)}，要求 600）。请运行：chmod 600 ${file}`,
    );
  }
  const token = readFileSync(file, "utf8").trim();
  return token || null;
}

export function writeFileToken(token, home = homedir()) {
  const clean = token.trim();
  if (!clean) throw new Error("Token 不能为空");
  const file = fallbackTokenPath(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${clean}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

export function deleteFileToken(home = homedir()) {
  const file = fallbackTokenPath(home);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

function readUpstreamConfigToken(home = homedir()) {
  const file = upstreamConfigPath(home);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed?.token === "string" && parsed.token.trim() ? parsed.token.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the AutoDL developer token without ever exposing it to command-line arguments.
 * Precedence: AUTODL_TOKEN env > macOS Keychain > ~/.config/autodl-safe/token (0600) > ~/.config/autodl-cli/config.json.
 */
export function resolveStoredToken({
  env = process.env,
  home = homedir(),
  useKeychain = isMacOS(),
} = {}) {
  const fromEnv = env.AUTODL_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: "env" };

  if (useKeychain) {
    const fromKeychain = readKeychainToken();
    if (fromKeychain) return { token: fromKeychain, source: "keychain" };
  }

  const fromFile = readFileToken(home);
  if (fromFile) return { token: fromFile, source: "file", path: fallbackTokenPath(home) };

  const fromUpstream = readUpstreamConfigToken(home);
  if (fromUpstream) {
    return { token: fromUpstream, source: "autodl-cli-config", path: upstreamConfigPath(home) };
  }

  return null;
}

/** Read a hidden secret line from TTY without echoing characters. */
export function promptHidden(promptText) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    if (!stdin.isTTY) {
      reject(new Error("非交互终端下请使用 --stdin 通过管道传入 Token，例如：pbpaste | node scripts/autodl-safe.mjs auth set --stdin"));
      return;
    }
    stderr.write(promptText);
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      try {
        stdin.setRawMode(Boolean(wasRaw));
      } catch {
        // Ignore terminal teardown errors.
      }
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        const code = ch.charCodeAt(0);
        if (code === 3) {
          // Ctrl-C
          cleanup();
          stderr.write("\n");
          reject(new Error("已取消输入"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          stderr.write("\n");
          resolve(value.trim());
          return;
        }
        if (code === 127 || code === 8) {
          value = value.slice(0, -1);
          continue;
        }
        if (code >= 0x20) {
          value += ch;
        }
      }
    };

    stdin.on("data", onData);
  });
}

export function readStdinTrimmed() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
    process.stdin.resume();
  });
}
