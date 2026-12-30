import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
export const SKILL_ROOT = resolve(HERE, "..", "..");

/**
 * Locate the upstream `@minato-aqukin/autodl-cli` entry point.
 *
 * Resolution order:
 *   1. `AUTODL_CLI_BIN` explicit override (if set by human)
 *   2. Local pinned dependency `<skill>/node_modules/@minato-aqukin/autodl-cli/dist/cli.js`
 *   3. Sibling audited checkout `<skill>/../AutoDL-cli/dist/cli.js`
 *   4. `autodl` binary in `PATH`
 *
 * Never triggers an implicit network download (no `npx -y`).
 */
export function locateUpstreamCli({
  env = process.env,
  skillRoot = SKILL_ROOT,
  selfPath = resolve(skillRoot, "scripts", "autodl-safe.mjs"),
} = {}) {
  const explicit = env.AUTODL_CLI_BIN?.trim();
  if (explicit) {
    if (!existsSync(explicit)) {
      return {
        found: false,
        error: `AUTODL_CLI_BIN 指向的文件不存在：${explicit}`,
      };
    }
    return makeTarget(explicit, "env:AUTODL_CLI_BIN");
  }

  const localDep = join(skillRoot, "node_modules", "@minato-aqukin", "autodl-cli", "dist", "cli.js");
  if (existsSync(localDep)) {
    return makeTarget(localDep, "local-dependency");
  }

  const siblingCheckout = resolve(skillRoot, "..", "AutoDL-cli", "dist", "cli.js");
  if (existsSync(siblingCheckout)) {
    return makeTarget(siblingCheckout, "sibling-checkout");
  }

  const pathVar = env.PATH ?? "";
  const binNames = process.platform === "win32" ? ["autodl.cmd", "autodl.exe", "autodl"] : ["autodl"];
  const normalizedSelf = safeRealpath(selfPath);

  for (const dir of pathVar.split(delimiter).filter(Boolean)) {
    for (const name of binNames) {
      const candidate = join(dir, name);
      if (!existsSync(candidate)) continue;
      if (safeRealpath(candidate) === normalizedSelf) continue;
      return makeTarget(candidate, "PATH");
    }
  }

  return {
    found: false,
    error: `未找到上游 AutoDL-cli。请在 ${skillRoot} 目录运行 \`npm install\` 安装锁定的 @minato-aqukin/autodl-cli@0.3.1。`,
  };
}

function makeTarget(targetPath, source) {
  const isJs = targetPath.endsWith(".js") || targetPath.endsWith(".mjs");
  return {
    found: true,
    source,
    path: targetPath,
    command: isJs ? process.execPath : targetPath,
    prefixArgs: isJs ? [targetPath] : [],
  };
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}
