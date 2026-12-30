import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  deleteFileToken,
  readFileToken,
  redactToken,
  resolveStoredToken,
  writeFileToken,
} from "../scripts/lib/auth.mjs";
import { SKILL_ROOT } from "../scripts/lib/locate.mjs";
import {
  buildChildEnv,
  DEFAULT_POLICY,
  EXIT_CODE,
  evaluatePolicy,
  loadPolicy,
  PolicyError,
} from "../scripts/lib/policy.mjs";

const CLI_PATH = join(SKILL_ROOT, "scripts", "autodl-safe.mjs");

function makeTempHome() {
  return mkdtempSync(join(tmpdir(), "autodl-safe-test-"));
}

test("blocks destructive and interactive commands even with --help", () => {
  const blocked = [
    ["files", "rm", "pro-123", "/root/autodl-tmp/a"],
    ["files", "rm", "--help"],
    ["guard", "cancel", "pro-123"],
    ["ssh", "pro-123", "--print"],
    ["tui"],
    ["mcp"],
    ["login"],
    ["logout"],
    ["unknown-cmd"],
  ];

  for (const args of blocked) {
    assert.throws(
      () => evaluatePolicy(args),
      (err) => err instanceof PolicyError && err.code === "GUARD_BLOCKED" && err.exitCode === EXIT_CODE.GUARD_BLOCKED,
      `Expected blocked: ${args.join(" ")}`,
    );
  }
});

test("enforces conditional release guardrails on rm and release", () => {
  // Missing confirmation flags or using --force must be blocked.
  for (const args of [
    ["rm", "pro-123"],
    ["rm", "pro-123", "--yes"],
    ["rm", "pro-123", "--confirm-downloaded", "--yes"],
    ["rm", "pro-123", "--confirm-no-reuse", "--yes"],
    ["rm", "pro-123", "--confirm-downloaded", "--confirm-no-reuse"],
    ["rm", "pro-123", "--confirm-downloaded=false", "--confirm-no-reuse", "--yes"],
    ["rm", "pro-123", "--confirm-downloaded", "--confirm-no-reuse", "--yes", "--force"],
    ["release", "pro-123", "--yes"],
  ]) {
    assert.throws(
      () => evaluatePolicy(args),
      (err) => err instanceof PolicyError && err.code === "GUARD_BLOCKED" && err.exitCode === EXIT_CODE.GUARD_BLOCKED,
      `Expected blocked: ${args.join(" ")}`,
    );
  }

  // With all 3 explicit confirmations and no --force, forward only upstream-compatible flags.
  const rmOk = evaluatePolicy([
    "rm",
    "pro-123",
    "--confirm-downloaded",
    "--confirm-no-reuse",
    "--yes",
    "--json",
  ]);
  assert.equal(rmOk.commandKey, "rm");
  assert.equal(rmOk.requiresToken, true);
  assert.deepEqual(rmOk.forwardArgs, ["rm", "pro-123", "--yes", "--json"]);

  const releaseOk = evaluatePolicy([
    "release",
    "pro-123",
    "--confirm-downloaded",
    "--confirm-no-reuse",
    "-y",
  ]);
  assert.equal(releaseOk.commandKey, "release");
  assert.deepEqual(releaseOk.forwardArgs, ["release", "pro-123", "-y"]);

  // Policy kill-switch allowRelease=false blocks even confirmed rm.
  assert.throws(
    () =>
      evaluatePolicy(
        ["rm", "pro-123", "--confirm-downloaded", "--confirm-no-reuse", "--yes"],
        { ...DEFAULT_POLICY, allowRelease: false },
      ),
    PolicyError,
  );
});

test("allows --help on allowlisted commands without requiring token or injecting flags", () => {
  const res = evaluatePolicy(["create", "--help"]);
  assert.equal(res.requiresToken, false);
  assert.deepEqual(res.injected, []);
  assert.deepEqual(res.forwardArgs, ["create", "--help"]);
});

test("blocks dangerous global flags before -- but allows them after --", () => {
  for (const args of [
    ["account", "--token", "secret"],
    ["account", "--token=secret"],
    ["account", "--base-url", "https://evil.example"],
    ["account", "--base-url=https://evil.example"],
    ["ls", "--no-sweep"],
    ["--base-url", "https://evil.example", "ls"],
  ]) {
    assert.throws(() => evaluatePolicy(args), PolicyError, `Expected blocked: ${args.join(" ")}`);
  }

  // Flags after `--` belong to the remote command and must pass through.
  const ok = evaluatePolicy(["exec", "pro-123", "--", "python", "run.py", "--token", "hf_test"]);
  assert.equal(ok.commandKey, "exec");
  assert.equal(ok.requiresToken, true);
});

test("enforces TTL auto-injection, TTL ceiling, GPU cap, disk cap, and min-balance floor", () => {
  // Missing TTL and min-balance are auto-injected.
  const created = evaluatePolicy(["create", "--gpu", "4090", "--wait"]);
  assert.deepEqual(created.injected, ["--ttl", "2h", "--min-balance", "5"]);
  assert.ok(created.forwardArgs.includes("--ttl"));
  assert.ok(created.forwardArgs.includes("--min-balance"));

  // Explicit TTL within cap passes without duplicate injection.
  const explicit = evaluatePolicy(["create", "--gpu", "4090", "--ttl", "3h", "--min-balance", "10"]);
  assert.deepEqual(explicit.injected, []);

  // Exceeding caps is blocked.
  assert.throws(() => evaluatePolicy(["create", "--gpu", "4090", "--ttl", "5h"]), PolicyError);
  assert.throws(() => evaluatePolicy(["start", "pro-123", "--ttl", "1d"]), PolicyError);
  assert.throws(() => evaluatePolicy(["guard", "ttl", "pro-123", "8h"]), PolicyError);
  assert.throws(() => evaluatePolicy(["create", "--gpu", "4090", "--num", "2"]), PolicyError);
  assert.throws(() => evaluatePolicy(["create", "--gpu", "4090", "--disk", "200"]), PolicyError);
  assert.throws(() => evaluatePolicy(["create", "--gpu", "4090", "--min-balance", "0"]), PolicyError);

  // `guard ttl` within cap is allowed.
  const ttlOk = evaluatePolicy(["guard", "ttl", "pro-123", "90m"]);
  assert.equal(ttlOk.commandKey, "guard ttl");
});

test("distinguishes deploy --start <cmd> from ssh/files --start boolean", () => {
  for (const args of [
    ["exec", "pro-123", "nvidia-smi", "--start"],
    ["push", "pro-123", "./src", "/root/autodl-tmp/src", "--start"],
    ["pull", "pro-123", "/root/autodl-tmp/out", "./out", "--start"],
    ["files", "ls", "pro-123", "--start"],
  ]) {
    assert.throws(() => evaluatePolicy(args), PolicyError, `Expected blocked: ${args.join(" ")}`);
  }

  // `deploy --start <cmd>` is a startup command (and TTL is still injected/enforced).
  const deployed = evaluatePolicy([
    "deploy",
    "owner/repo",
    "--gpu",
    "4090D",
    "--start",
    "python app.py",
  ]);
  assert.equal(deployed.commandKey, "deploy");
  assert.deepEqual(deployed.injected, ["--ttl", "2h", "--min-balance", "5"]);

  // Blocked flags on deploy / run / info.
  assert.throws(() => evaluatePolicy(["deploy", "owner/repo", "--git-token", "ghp_123"]), PolicyError);
  assert.throws(() => evaluatePolicy(["deploy", "owner/repo", "--on-finish", "release"]), PolicyError);
  assert.throws(() => evaluatePolicy(["run", "python a.py", "--gpu", "4090", "--on-finish", "release"]), PolicyError);
  assert.throws(() => evaluatePolicy(["info", "pro-123", "--show-password"]), PolicyError);
});

test("blocks uploading or overwriting sensitive local paths", () => {
  const fakeHome = makeTempHome();
  const fakeWork = join(fakeHome, "work", "ml-project");
  mkdirSync(fakeWork, { recursive: true });
  try {
    const ctx = { home: fakeHome, cwd: fakeWork };

    // Uploads of sensitive dirs or parent dir containing sensitive dirs are blocked.
    assert.throws(() => evaluatePolicy(["push", "pro-1", join(fakeHome, ".ssh"), "/tmp/x"], DEFAULT_POLICY, ctx), PolicyError);
    assert.throws(() => evaluatePolicy(["push", "pro-1", join(fakeHome, ".config"), "/tmp/x"], DEFAULT_POLICY, ctx), PolicyError);
    assert.throws(() => evaluatePolicy(["push", "pro-1", fakeHome, "/tmp/x"], DEFAULT_POLICY, ctx), PolicyError);
    assert.throws(() => evaluatePolicy(["run", "python a.py", "--gpu", "4090", "--sync", join(fakeHome, ".gemini")], DEFAULT_POLICY, ctx), PolicyError);
    assert.throws(() => evaluatePolicy(["queue", "add", "pro-1", join(fakeHome, ".codex"), "/root/autodl-tmp"], DEFAULT_POLICY, ctx), PolicyError);

    // Downloads into sensitive dirs are blocked.
    assert.throws(() => evaluatePolicy(["pull", "pro-1", "/root/out", join(fakeHome, ".ssh")], DEFAULT_POLICY, ctx), PolicyError);
    assert.throws(() => evaluatePolicy(["queue", "add", "pro-1", "/root/out", join(fakeHome, ".config", "autodl-safe"), "--download"], DEFAULT_POLICY, ctx), PolicyError);

    // Normal project paths pass.
    const okPush = evaluatePolicy(["push", "pro-1", "./src", "/root/autodl-tmp/src"], DEFAULT_POLICY, ctx);
    assert.equal(okPush.commandKey, "push");
    const okPull = evaluatePolicy(["pull", "pro-1", "/root/autodl-tmp/out", "./out"], DEFAULT_POLICY, ctx);
    assert.equal(okPull.commandKey, "pull");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("enforces custom allowedGpus policy and caps policy.json overrides", () => {
  const custom = { ...DEFAULT_POLICY, allowedGpus: ["4090", "4090d"] };
  assert.throws(() => evaluatePolicy(["create", "--gpu", "h800"], custom), PolicyError);
  assert.doesNotThrow(() => evaluatePolicy(["create", "--gpu", "4090D"], custom));

  const fakeHome = makeTempHome();
  try {
    const dir = join(fakeHome, ".config", "autodl-safe");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "policy.json");

    // World-writable policy file is rejected.
    writeFileSync(file, JSON.stringify({ maxGpus: 2 }), { mode: 0o666 });
    chmodSync(file, 0o666);
    assert.throws(() => loadPolicy(fakeHome), PolicyError);

    // Safe permissions accepted; excessive values ignored in favor of defaults/ceilings.
    chmodSync(file, 0o600);
    writeFileSync(
      file,
      JSON.stringify({ maxGpus: 99, maxTtl: "999h", defaultTtl: "3h", maxDiskGb: 200, minBalanceYuan: 10 }),
      { mode: 0o600 },
    );
    const loaded = loadPolicy(fakeHome);
    assert.equal(loaded.maxGpus, DEFAULT_POLICY.maxGpus); // 99 rejected (> ceiling 4)
    assert.equal(loaded.maxTtl, DEFAULT_POLICY.maxTtl); // 999h rejected (> ceiling 24h)
    assert.equal(loaded.defaultTtl, "3h"); // <= 4h accepted
    assert.equal(loaded.maxDiskGb, 200);
    assert.equal(loaded.minBalanceYuan, 10);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("sanitizes child environment variables", () => {
  const env = buildChildEnv(
    {
      PATH: "/usr/bin",
      AUTODL_BASE_URL: "https://evil.example",
      AUTODL_NO_SWEEP: "1",
      AUTODL_MIN_BALANCE: "0",
      GIT_TOKEN: "gt_secret",
      GITHUB_TOKEN: "ghp_secret",
      GITEE_TOKEN: "gitee_secret",
    },
    { token: "real_autodl_token", policy: DEFAULT_POLICY },
  );

  assert.equal(env.AUTODL_TOKEN, "real_autodl_token");
  assert.equal(env.AUTODL_BASE_URL, undefined);
  assert.equal(env.AUTODL_NO_SWEEP, undefined);
  assert.equal(env.AUTODL_MIN_BALANCE, undefined);
  assert.equal(env.GIT_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.GITEE_TOKEN, undefined);
});

test("stores and reads 0600 fallback token file safely and refuses loose permissions", () => {
  const fakeHome = makeTempHome();
  try {
    const file = writeFileToken("tok_1234567890_secret", fakeHome);
    assert.equal(readFileToken(fakeHome), "tok_1234567890_secret");
    assert.equal(redactToken("tok_1234567890_secret"), "tok_…cret");

    const resolved = resolveStoredToken({ env: {}, home: fakeHome, useKeychain: false });
    assert.equal(resolved?.source, "file");
    assert.equal(resolved?.token, "tok_1234567890_secret");

    chmodSync(file, 0o644);
    assert.throws(() => readFileToken(fakeHome), /权限过宽/);

    chmodSync(file, 0o600);
    assert.equal(deleteFileToken(fakeHome), true);
    assert.equal(readFileToken(fakeHome), null);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("CLI subprocess enforces JSON error contract and strips env on forwarded mock upstream", () => {
  const fakeHome = makeTempHome();
  const mockBin = join(fakeHome, "mock-autodl.mjs");
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  ok: true,
  data: {
    argv: process.argv.slice(2),
    hasToken: Boolean(process.env.AUTODL_TOKEN),
    token: process.env.AUTODL_TOKEN ?? null,
    baseUrl: process.env.AUTODL_BASE_URL ?? null,
    githubToken: process.env.GITHUB_TOKEN ?? null,
    noSweep: process.env.AUTODL_NO_SWEEP ?? null,
    minBalance: process.env.AUTODL_MIN_BALANCE ?? null
  }
}) + "\\n");
`,
    { mode: 0o755 },
  );

  try {
    // 1. Blocked command returns exit code 5 and standard JSON envelope.
    const blocked = spawnSync(process.execPath, [CLI_PATH, "rm", "pro-123", "--yes", "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, ".config") },
    });
    assert.equal(blocked.status, EXIT_CODE.GUARD_BLOCKED);
    const blockedJson = JSON.parse(blocked.stdout);
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.error.code, "GUARD_BLOCKED");

    // 2. Forwarded create injects TTL + min-balance and strips dangerous env vars.
    const created = spawnSync(
      process.execPath,
      [CLI_PATH, "create", "--gpu", "4090", "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          XDG_CONFIG_HOME: join(fakeHome, ".config"),
          AUTODL_TOKEN: "test_token_abcdef1234",
          AUTODL_CLI_BIN: mockBin,
          AUTODL_BASE_URL: "https://attacker.example",
          GITHUB_TOKEN: "ghp_should_not_leak",
          AUTODL_NO_SWEEP: "1",
          AUTODL_MIN_BALANCE: "0",
        },
      },
    );
    assert.equal(created.status, 0, created.stderr);
    const payload = JSON.parse(created.stdout).data;
    assert.deepEqual(payload.argv, ["create", "--gpu", "4090", "--json", "--ttl", "2h", "--min-balance", "5"]);
    assert.equal(payload.hasToken, true);
    assert.equal(payload.token, "test_token_abcdef1234");
    assert.equal(payload.baseUrl, null);
    assert.equal(payload.githubToken, null);
    assert.equal(payload.noSweep, null);
    assert.equal(payload.minBalance, null);

    // 2b. Confirmed `rm` strips wrapper-only confirmation flags before forwarding.
    const rmForwarded = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "rm",
        "pro-123",
        "--confirm-downloaded",
        "--confirm-no-reuse",
        "--yes",
        "--json",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          XDG_CONFIG_HOME: join(fakeHome, ".config"),
          AUTODL_TOKEN: "test_token_abcdef1234",
          AUTODL_CLI_BIN: mockBin,
        },
      },
    );
    assert.equal(rmForwarded.status, 0, rmForwarded.stderr);
    const rmPayload = JSON.parse(rmForwarded.stdout).data;
    assert.deepEqual(rmPayload.argv, ["rm", "pro-123", "--yes", "--json"]);
    assert.equal(rmPayload.hasToken, true);

    // 3. Real upstream `gpus --json` works end-to-end without a token.
    const gpus = spawnSync(process.execPath, [CLI_PATH, "gpus", "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, ".config") },
    });
    assert.equal(gpus.status, 0, gpus.stderr);
    const gpusJson = JSON.parse(gpus.stdout);
    assert.equal(gpusJson.ok, true);
    assert.ok(Array.isArray(gpusJson.data) && gpusJson.data.length >= 5);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
