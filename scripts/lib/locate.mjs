import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
export const SKILL_ROOT = resolve(HERE, "..", "..");
export const EXPECTED_UPSTREAM_PACKAGE = "@minato-aqukin/autodl-cli";
export const EXPECTED_UPSTREAM_VERSION = "0.3.1";

function isWithin(childPath, parentPath) {
  return childPath === parentPath || childPath.startsWith(`${parentPath}${sep}`);
}

/**
 * Locate the strictly pinned upstream `@minato-aqukin/autodl-cli@0.3.1` entry point.
 *
 * Security invariants:
 *   - Only uses `<skillRoot>/node_modules/@minato-aqukin/autodl-cli/dist/cli.js`.
 *   - Verifies package name and exact version (`0.3.1`) from its package.json.
 *   - Never falls back to `AUTODL_CLI_BIN`, sibling checkouts, `PATH`, or `npx`.
 */
export function locateUpstreamCli({ skillRoot = SKILL_ROOT } = {}) {
  const nodeModulesDir = join(skillRoot, "node_modules");
  const pkgDir = join(nodeModulesDir, "@minato-aqukin", "autodl-cli");
  const pkgJsonPath = join(pkgDir, "package.json");
  const cliPath = join(pkgDir, "dist", "cli.js");

  if (!existsSync(pkgJsonPath) || !existsSync(cliPath)) {
    return {
      found: false,
      error: `未找到锁定的上游依赖 ${EXPECTED_UPSTREAM_PACKAGE}@${EXPECTED_UPSTREAM_VERSION}。请在 ${skillRoot} 目录运行 \`npm ci\` 安装。`,
    };
  }

  let skillRootReal;
  let nodeModulesReal;
  let pkgDirReal;
  let pkgJsonReal;
  let cliReal;
  try {
    skillRootReal = realpathSync(skillRoot);
    nodeModulesReal = realpathSync(nodeModulesDir);
    pkgDirReal = realpathSync(pkgDir);
    pkgJsonReal = realpathSync(pkgJsonPath);
    cliReal = realpathSync(cliPath);
  } catch (err) {
    return {
      found: false,
      error: `无法解析上游依赖真实路径：${err.message}`,
    };
  }

  if (
    !isWithin(nodeModulesReal, skillRootReal) ||
    !isWithin(pkgDirReal, nodeModulesReal) ||
    !isWithin(pkgJsonReal, pkgDirReal) ||
    !isWithin(cliReal, pkgDirReal)
  ) {
    return {
      found: false,
      error: `上游依赖路径异常（符号链接越出依赖包目录），已拒绝加载。`,
    };
  }

  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgJsonReal, "utf8"));
  } catch (err) {
    return {
      found: false,
      error: `无法解析上游依赖 package.json：${err.message}`,
    };
  }

  if (pkg?.name !== EXPECTED_UPSTREAM_PACKAGE || pkg?.version !== EXPECTED_UPSTREAM_VERSION) {
    return {
      found: false,
      error: `上游依赖版本不匹配：要求 ${EXPECTED_UPSTREAM_PACKAGE}@${EXPECTED_UPSTREAM_VERSION}，实际为 ${pkg?.name ?? "unknown"}@${pkg?.version ?? "unknown"}。请运行 \`npm ci\` 恢复锁定版本。`,
    };
  }

  return {
    found: true,
    source: "pinned-local-dependency",
    version: pkg.version,
    path: cliReal,
    command: process.execPath,
    prefixArgs: [cliReal],
  };
}
