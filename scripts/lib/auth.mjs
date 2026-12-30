import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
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
import { userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

export const KEYCHAIN_SERVICE = "autodl-safe-token";
export const SECURITY_BIN = "/usr/bin/security";
/** macOS Security.framework errSecItemNotFound exit status from `/usr/bin/security`. */
export const KEYCHAIN_ERR_ITEM_NOT_FOUND = 44;

const OPEN_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/**
 * Resolve the real OS user's home directory from passwd/OS user info.
 * Deliberately ignores HOME, XDG_CONFIG_HOME, and AUTODL_CONFIG_DIR so an untrusted
 * shell environment cannot redirect policy.json or token lookups.
 */
export function realUserHome() {
  const info = userInfo();
  if (!info?.homedir) {
    throw new Error("无法通过系统用户信息获取真实主目录（os.userInfo().homedir）");
  }
  return info.homedir;
}

export function safeConfigDir(home) {
  return join(home ?? realUserHome(), ".config", "autodl-safe");
}

export function upstreamConfigDir(home) {
  return join(home ?? realUserHome(), ".config", "autodl-cli");
}

export function fallbackTokenPath(home) {
  return join(safeConfigDir(home), "token");
}

export function upstreamConfigPath(home) {
  return join(upstreamConfigDir(home), "config.json");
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

function isMacOS(platform = process.platform) {
  return platform === "darwin";
}

/**
 * Verify that no existing path component between `baseDir` and `targetPath`
 * (inclusive) is a symbolic link, and that existing intermediate components are directories.
 *
 * Exception: a top-level `<baseDir>/.config` symlink (common with dotfile managers)
 * is permitted ONLY when the resolved directory is owned by the current OS user and
 * not group/world-writable. Every child inside `.config` (`autodl-safe`, `autodl-cli`,
 * `policy.json`, `token`, `config.json`) still strictly forbids symlinks.
 */
export function assertNoSymlinksUnderBase(targetPath, baseDir, { expectTargetFile = true } = {}) {
  const baseResolved = resolve(baseDir);
  const targetResolved = resolve(targetPath);
  const rel = relative(baseResolved, targetResolved);
  if (!rel || rel.startsWith("..") || rel === ".") {
    return;
  }
  const parts = rel.split(sep).filter(Boolean);
  let cursor = baseResolved;
  for (let i = 0; i < parts.length; i++) {
    cursor = join(cursor, parts[i]);
    const isLast = i === parts.length - 1;
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    if (st.isSymbolicLink()) {
      // Allow a user-owned, non-group/world-writable `.config` directory symlink.
      if (i === 0 && parts[0] === ".config" && !isLast) {
        let resolvedSt;
        try {
          resolvedSt = statSync(cursor);
        } catch (err) {
          throw new Error(`符号链接配置目录无法访问：${cursor}（${err.message}）`);
        }
        if (!resolvedSt.isDirectory()) {
          throw new Error(`符号链接配置目录目标不是目录：${cursor}`);
        }
        if (process.platform !== "win32") {
          const myUid = typeof process.getuid === "function" ? process.getuid() : null;
          if (myUid !== null && resolvedSt.uid !== myUid) {
            throw new Error(`拒绝访问非当前用户所有的 .config 符号链接目录：${cursor}`);
          }
          if ((resolvedSt.mode & 0o022) !== 0) {
            throw new Error(
              `拒绝访问权限过宽的 .config 符号链接目录：${cursor}（当前权限 ${(resolvedSt.mode & 0o777).toString(8)}）`,
            );
          }
        }
        continue;
      }
      throw new Error(`拒绝访问符号链接路径：${cursor}`);
    }
    if (!isLast && !st.isDirectory()) {
      throw new Error(`路径组件不是目录：${cursor}`);
    }
    if (isLast && expectTargetFile && !st.isFile()) {
      throw new Error(`目标路径不是普通文件：${cursor}`);
    }
    if (isLast && !expectTargetFile && !st.isDirectory()) {
      throw new Error(`目标路径不是目录：${cursor}`);
    }
  }
}

function readStrictPrivateFile(file, baseHome, label) {
  assertNoSymlinksUnderBase(file, baseHome, { expectTargetFile: true });

  let fd;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | OPEN_NOFOLLOW);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    if (err?.code === "ELOOP") {
      throw new Error(`拒绝读取符号链接 ${label}：${file}`);
    }
    throw err;
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`拒绝读取非普通文件 ${label}：${file}`);
    }
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new Error(
        `拒绝读取权限过宽的 ${label} ${file}（当前权限 ${(st.mode & 0o777).toString(8)}，要求 600）。请运行：chmod 600 ${file}`,
      );
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function readKeychainToken({ execFileSyncImpl = execFileSync, platform = process.platform } = {}) {
  if (!isMacOS(platform)) return null;
  try {
    const out = execFileSyncImpl(
      SECURITY_BIN,
      ["find-generic-password", "-a", keychainAccount(), "-s", KEYCHAIN_SERVICE, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out || null;
  } catch (err) {
    if (err?.status === KEYCHAIN_ERR_ITEM_NOT_FOUND) {
      return null;
    }
    const statusText = typeof err?.status === "number" ? `退出码 ${err.status}` : err?.message ?? "未知错误";
    throw new Error(
      `读取 macOS Keychain 失败（${statusText}）：钥匙串可能已锁定或访问被拒绝，已阻止静默回退到其他凭证来源。请解锁钥匙串或重新运行 auth set。`,
    );
  }
}

export function writeKeychainToken(
  token,
  { execFileSyncImpl = execFileSync, platform = process.platform } = {},
) {
  if (!isMacOS(platform)) {
    throw new Error("macOS Keychain 仅在 macOS 上可用");
  }
  const clean = token.trim();
  if (!clean) throw new Error("Token 不能为空");
  // Pass via stdin (`/usr/bin/security -i`) + hex (`-X`) so the token never appears in `ps` argv
  // and cannot trigger shell/argument quoting bugs.
  const hex = Buffer.from(clean, "utf8").toString("hex");
  const account = keychainAccount();
  const cmd = `add-generic-password -U -a ${account} -s ${KEYCHAIN_SERVICE} -X ${hex}\n`;
  execFileSyncImpl(SECURITY_BIN, ["-i"], {
    input: cmd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Read back and verify the stored secret matches verbatim.
  const verified = readKeychainToken({ execFileSyncImpl, platform });
  if (verified !== clean) {
    throw new Error("Keychain 写入后回读校验失败：保存的 Token 与输入不一致，请检查 macOS Keychain 权限。");
  }
}

export function deleteKeychainToken({ execFileSyncImpl = execFileSync, platform = process.platform } = {}) {
  if (!isMacOS(platform)) return false;
  try {
    execFileSyncImpl(
      SECURITY_BIN,
      ["delete-generic-password", "-a", keychainAccount(), "-s", KEYCHAIN_SERVICE],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    return true;
  } catch (err) {
    if (err?.status === KEYCHAIN_ERR_ITEM_NOT_FOUND) {
      return false;
    }
    const statusText = typeof err?.status === "number" ? `退出码 ${err.status}` : err?.message ?? "未知错误";
    throw new Error(`删除 macOS Keychain 条目失败（${statusText}）：请检查钥匙串解锁与访问权限。`);
  }
}

export function checkFileTokenShadowed({
  platform = process.platform,
  keychainReader = readKeychainToken,
} = {}) {
  if (!isMacOS(platform)) return false;
  return Boolean(keychainReader());
}

/**
 * Build the structured `auth set` response payload, preserving `warning` whenever set
 * (including when Keychain inspection fails and `shadowedByKeychain` is false).
 */
export function buildAuthSetPayload({
  storage,
  location,
  token,
  shadowedByKeychain = false,
  warning = undefined,
}) {
  return {
    saved: true,
    storage,
    location,
    maskedToken: redactToken(token),
    ...(shadowedByKeychain ? { shadowedByKeychain: true } : {}),
    ...(warning ? { warning } : {}),
  };
}

export function readFileToken(home = realUserHome()) {
  const file = fallbackTokenPath(home);
  const content = readStrictPrivateFile(file, home, "Token 文件");
  if (content === null) return null;
  const token = content.trim();
  return token || null;
}

export function writeFileToken(token, home = realUserHome()) {
  const clean = token.trim();
  if (!clean) throw new Error("Token 不能为空");
  const file = fallbackTokenPath(home);
  const dir = dirname(file);

  assertNoSymlinksUnderBase(dir, home, { expectTargetFile: false });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoSymlinksUnderBase(file, home, { expectTargetFile: true });

  // Atomic 0600 temp file creation + fsync + rename eliminates any chmod race window.
  const tmpFile = join(dir, `.token.tmp.${process.pid}.${randomBytes(8).toString("hex")}`);
  let fd;
  try {
    fd = openSync(
      tmpFile,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | OPEN_NOFOLLOW,
      0o600,
    );
    writeSync(fd, `${clean}\n`, 0, "utf8");
    fsyncSync(fd);
    if (process.platform !== "win32") {
      const st = fstatSync(fd);
      if ((st.mode & 0o077) !== 0) {
        throw new Error(`临时 Token 文件权限异常：${(st.mode & 0o777).toString(8)}`);
      }
    }
    closeSync(fd);
    fd = undefined;

    // Re-check target is not a symlink immediately before replacing it.
    assertNoSymlinksUnderBase(file, home, { expectTargetFile: true });
    renameSync(tmpFile, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }

  return file;
}

export function deleteFileToken(home = realUserHome()) {
  const file = fallbackTokenPath(home);
  assertNoSymlinksUnderBase(dirname(file), home, { expectTargetFile: false });
  try {
    lstatSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  rmSync(file, { force: true });
  return true;
}

export function readUpstreamConfigToken(home = realUserHome()) {
  const file = upstreamConfigPath(home);
  const content = readStrictPrivateFile(file, home, "上游配置文件");
  if (content === null) return null;
  try {
    const parsed = JSON.parse(content);
    return typeof parsed?.token === "string" && parsed.token.trim() ? parsed.token.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the AutoDL developer token without ever exposing it to command-line arguments.
 * Precedence: AUTODL_TOKEN env > macOS Keychain > ~/.config/autodl-safe/token (0600) > ~/.config/autodl-cli/config.json (0600).
 */
export function resolveStoredToken({
  env = process.env,
  home = realUserHome(),
  useKeychain = isMacOS(),
  keychainReader = readKeychainToken,
} = {}) {
  const fromEnv = env.AUTODL_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: "env" };

  if (useKeychain) {
    const fromKeychain = keychainReader();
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
  return new Promise((resolvePrompt, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    if (!stdin.isTTY) {
      reject(
        new Error(
          "非交互终端下请使用 --stdin 通过管道传入 Token，例如：pbpaste | node scripts/autodl-safe.mjs auth set --stdin",
        ),
      );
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
          resolvePrompt(value.trim());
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
  return new Promise((resolveStdin, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolveStdin(Buffer.concat(chunks).toString("utf8").trim()));
    process.stdin.resume();
  });
}
