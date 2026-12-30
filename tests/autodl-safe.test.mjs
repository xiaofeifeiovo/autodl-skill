import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  buildAuthSetPayload,
  checkFileTokenShadowed,
  deleteFileToken,
  deleteKeychainToken,
  KEYCHAIN_ERR_ITEM_NOT_FOUND,
  readFileToken,
  readKeychainToken,
  readUpstreamConfigToken,
  realUserHome,
  redactToken,
  resolveStoredToken,
  SECURITY_BIN,
  writeFileToken,
  writeKeychainToken,
} from "../scripts/lib/auth.mjs";
import {
  EXPECTED_UPSTREAM_VERSION,
  locateUpstreamCli,
  SKILL_ROOT,
} from "../scripts/lib/locate.mjs";
import {
  buildChildEnv,
  DEFAULT_POLICY,
  EXIT_CODE,
  evaluatePolicy,
  loadPolicy,
  OFFICIAL_BASE_URL,
  PolicyError,
  PRO_GPU_SPECS,
  resolveKnownGpuSpec,
} from "../scripts/lib/policy.mjs";
import {
  computeJitteredIntervalMs,
  CONFIRMED_STOPPED_STATUSES,
  emitRetryResult,
  NON_NO_STOCK_HINT,
  redactDiagnosticTail,
  restoreTtlLedgerEntry,
  runRetryCreate,
} from "../scripts/lib/retry.mjs";

const CLI_PATH = join(SKILL_ROOT, "scripts", "autodl-safe.mjs");
const RUNNER_PATH = join(SKILL_ROOT, "scripts", "lib", "runner.mjs");
const RETRY_PATH = join(SKILL_ROOT, "scripts", "lib", "retry.mjs");
const BUNDLED_UPSTREAM_CLI = join(
  SKILL_ROOT,
  "node_modules",
  "@minato-aqukin",
  "autodl-cli",
  "dist",
  "cli.js",
);

function makeTempDir(prefix = "autodl-safe-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Parse canonically reconstructed argv arrays through the REAL bundled
 * `@minato-aqukin/autodl-cli@0.3.1` Commander `buildProgram()` in an isolated
 * Node subprocess so we verify zero parser differential against upstream.
 */
function parseWithRealUpstreamCommander(argvCases) {
  const probeScript = `
    process.argv = ["node", "autodl", "--version"];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = () => true;
    const { buildProgram } = await import(${JSON.stringify(BUNDLED_UPSTREAM_CLI)});
    await new Promise((r) => setTimeout(r, 10));
    process.stdout.write = origWrite;

    const cases = JSON.parse(process.env.PROBE_CASES);
    const results = [];
    for (const args of cases) {
      const program = buildProgram();
      let captured = null;
      const hijack = (cmd) => {
        cmd.configureOutput({ writeOut: () => {}, writeErr: () => {}, outputError: () => {} });
        cmd._actionHandler = (passedArgs) => {
          captured = {
            cmdName: cmd.name(),
            rootOpts: program.opts(),
            opts: cmd.opts(),
            args: cmd.args,
            passedArgs,
          };
        };
        cmd.exitOverride();
        for (const sub of cmd.commands) hijack(sub);
      };
      hijack(program);
      try {
        await program.parseAsync(["node", "autodl", ...args]);
        results.push({ ok: true, captured });
      } catch (err) {
        results.push({ ok: false, code: err?.code ?? null, message: err?.message ?? String(err) });
      }
    }
    process.stdout.write(JSON.stringify(results));
  `;

  const res = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    encoding: "utf8",
    env: { ...process.env, PROBE_CASES: JSON.stringify(argvCases) },
  });
  assert.equal(res.status, 0, `Upstream Commander probe failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

// ============================================================================
// 1. Differential Tests Against Real Bundled @minato-aqukin/autodl-cli@0.3.1
// ============================================================================

test("1A. Rejects every C2 parser-differential bypass row, blocked command, and missing billing confirm", () => {
  const mustReject = [
    // Blocked commands (including with --help)
    ["files", "rm", "pro-123", "/root/autodl-tmp/a"],
    ["files", "rm", "--help"],
    ["guard", "cancel", "pro-123"],
    ["guard", "cancel", "--help"],
    ["pull", "pro-123", "/root/out", "./out"],
    ["pull", "--help"],
    ["ssh", "pro-123", "--print"],
    ["tui"],
    ["mcp"],
    ["login"],
    ["logout"],
    ["unknown-cmd"],

    // C2: --lang consuming `--` or `--help`
    ["--lang", "--", "--base-url", "http://evil.example", "ls"],
    ["ls", "--lang", "--", "--base-url", "http://evil.example"],
    ["rm", "pro-1", "--yes", "--force", "--lang", "--help"],
    ["rm", "pro-1", "--yes", "--lang", "--help"],
    ["guard", "--lang", "--help", "--", "cancel", "pro-1"],
    ["guard", "--help", "--", "cancel", "pro-1"],
    ["guard", "--", "cancel", "pro-1"],

    // C2: duplicate non-variadic flags
    ["create", "--gpu", "4090", "--ttl", "2h", "--ttl", "24h", "--confirm-billing"],
    ["create", "--gpu", "4090", "--num", "1", "--num", "4", "--confirm-billing"],
    ["create", "--gpu", "4090", "--disk", "0", "--disk", "500", "--confirm-billing"],
    ["create", "--gpu", "4090", "--min-balance", "5", "--min-balance", "0", "--confirm-billing"],
    ["run", "echo hi", "--gpu", "4090", "--on-finish", "keep", "--on-finish", "release", "--confirm-billing"],
    ["run", "echo hi", "--gpu", "4090", "--on-finish", "keep", "--on-finish", "poweroff", "--confirm-billing"],
    ["rm", "pro-1", "--confirm-downloaded", "--confirm-no-reuse", "-y", "--yes"],
    ["ls", "--json", "--json"],
    ["ls", "--lang", "zh", "--lang", "en"],

    // C2: dash-prefixed values (separate token and inline)
    ["create", "--gpu", "4090", "--name", "--ttl=2h", "--confirm-billing"],
    ["create", "--gpu", "4090", "--name=--ttl=2h", "--confirm-billing"],
    ["create", "--gpu", "--confirm-billing"],
    ["queue", "add", "pro-1", "/remote", "./out", "--lang", "--download"],

    // C2: mixed --help bypass attempts
    ["rm", "pro-1", "--confirm-downloaded", "--confirm-no-reuse", "--yes", "--help"],
    ["create", "--gpu", "4090", "--confirm-billing", "--help"],
    ["ls", "--json", "--help"],
    ["--token", "secret", "--help"],

    // C2: bundled/combined short flags and undeclared short flags
    ["rm", "pro-1", "-y-force", "--confirm-downloaded", "--confirm-no-reuse"],
    ["rm", "pro-1", "-yf", "--confirm-downloaded", "--confirm-no-reuse"],
    ["ls", "-vh"],
    ["create", "--gpu", "4090", "-y", "--confirm-billing"],

    // C2: unknown flags, missing values, bad types, conflicting flags, bad boolean `=`
    ["create", "--gpu", "4090", "--unknown-flag", "--confirm-billing"],
    ["--unknown-global", "ls"],
    ["ls", "--lang"],
    ["ls", "--lang", "fr"],
    ["rm", "pro-1", "--confirm-downloaded=false", "--confirm-no-reuse", "--yes"],
    ["rm", "pro-1", "--confirm-downloaded", "--confirm-no-reuse", "--yes=true"],
    ["deploy", "owner/repo", "--gpu", "4090", "--setup", "pip install .", "--no-setup", "--confirm-billing"],
    ["exec", "pro-1", "echo hi", "--env", "INVALID_NO_EQUALS"],
    ["images", "--page", "abc"],
    ["create", "--gpu", "4090", "--num", "1e2", "--confirm-billing"],
    ["create", "--gpu", "4090", "--confirm-billing", "--"],

    // Dangerous global / per-command flags
    ["account", "--token", "secret"],
    ["account", "--token=secret"],
    ["account", "--base-url", "https://evil.example"],
    ["account", "--base-url=https://evil.example"],
    ["ls", "--no-sweep"],
    ["info", "pro-1", "--show-password"],
    ["exec", "pro-1", "nvidia-smi", "--start"],
    ["push", "pro-1", "./src", "/root/autodl-tmp/src", "--start"],
    ["files", "ls", "pro-1", "--start"],
    ["deploy", "owner/repo", "--gpu", "4090", "--git-token", "ghp_123", "--confirm-billing"],
    ["deploy", "owner/repo", "--gpu", "4090", "--on-finish", "release", "--confirm-billing"],
    ["run", "python a.py", "--gpu", "4090", "--on-finish", "release", "--confirm-billing"],
    ["run", "python a.py", "--gpu", "4090", "--pull", "/root/out", "--confirm-billing"],
    ["run", "python a.py", "--gpu", "4090", "--pull-to", "./out", "--confirm-billing"],

    // H4: missing --confirm-billing on billing commands
    ["create", "--gpu", "4090", "--ttl", "2h"],
    ["start", "pro-1", "--ttl", "2h"],
    ["run", "python a.py", "--gpu", "4090", "--ttl", "2h"],
    ["deploy", "owner/repo", "--gpu", "4090", "--ttl", "2h"],

    // rm missing confirmations or using --force
    ["rm", "pro-1"],
    ["rm", "pro-1", "--yes"],
    ["rm", "pro-1", "--confirm-downloaded", "--yes"],
    ["rm", "pro-1", "--confirm-no-reuse", "--yes"],
    ["rm", "pro-1", "--confirm-downloaded", "--confirm-no-reuse"],
    ["rm", "pro-1", "--confirm-downloaded", "--confirm-no-reuse", "--yes", "--force"],
  ];

  const fakeHome = makeTempDir();
  const fakeWork = join(fakeHome, "work");
  mkdirSync(fakeWork, { recursive: true });
  try {
    for (const args of mustReject) {
      assert.throws(
        () => evaluatePolicy(args, DEFAULT_POLICY, { home: fakeHome, cwd: fakeWork }),
        (err) => err instanceof PolicyError,
        `Expected rejected: ${JSON.stringify(args)}`,
      );
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("1B. Canonically reconstructed forwardArgs match REAL bundled Commander v14 parse semantics 1-to-1", () => {
  const fakeHome = makeTempDir();
  const fakeWork = join(fakeHome, "work", "ml-project");
  mkdirSync(fakeWork, { recursive: true });
  const ctx = { home: fakeHome, cwd: fakeWork };

  try {
    const scenarios = [
      {
        input: [
          "create",
          "--gpu",
          "4090",
          "--region",
          "westDC3",
          "--region=beijingDC2",
          "--wait",
          "--confirm-billing",
          "--lang",
          "en",
          "--json",
        ],
        check(decision, parsed) {
          assert.deepEqual(decision.injected, ["--ttl=2h", "--min-balance=5"]);
          assert.equal(parsed.ok, true, JSON.stringify(parsed));
          assert.equal(parsed.captured.cmdName, "create");
          assert.equal(parsed.captured.rootOpts.json, true);
          assert.equal(parsed.captured.rootOpts.lang, "en");
          assert.equal(parsed.captured.rootOpts.sweep, true);
          assert.equal(parsed.captured.rootOpts.baseUrl, undefined);
          assert.equal(parsed.captured.rootOpts.token, undefined);
          assert.equal(parsed.captured.opts.gpu, "4090");
          assert.deepEqual(parsed.captured.opts.region, ["westDC3", "beijingDC2"]);
          assert.equal(parsed.captured.opts.ttl, "2h");
          assert.equal(parsed.captured.opts.minBalance, "5");
          assert.equal(parsed.captured.opts.wait, true);
          assert.deepEqual(parsed.captured.args, []);
        },
      },
      {
        input: [
          "exec",
          "pro-123",
          "--cwd",
          "/root/autodl-tmp/proj",
          "--env",
          "A=1",
          "--env=B=2=3",
          "--json",
          "--",
          "python",
          "run.py",
          "--token",
          "hf_test",
          "-v",
        ],
        check(_decision, parsed) {
          assert.equal(parsed.ok, true, JSON.stringify(parsed));
          assert.equal(parsed.captured.cmdName, "exec");
          assert.equal(parsed.captured.rootOpts.token, undefined);
          assert.equal(parsed.captured.opts.cwd, "/root/autodl-tmp/proj");
          assert.deepEqual(parsed.captured.opts.env, ["A=1", "B=2=3"]);
          assert.equal(parsed.captured.opts.start, false);
          assert.deepEqual(parsed.captured.args, [
            "pro-123",
            "python",
            "run.py",
            "--token",
            "hf_test",
            "-v",
          ]);
        },
      },
      {
        input: [
          "run",
          "--gpu",
          "4090D",
          "--sync",
          "./src",
          "--region",
          "westDC3",
          "--env=HF_HOME=/root/autodl-tmp/hf",
          "--on-finish",
          "keep",
          "--ttl",
          "3h",
          "--confirm-billing",
          "--json",
          "--",
          "python",
          "train.py",
          "--lr",
          "1e-4",
        ],
        check(decision, parsed) {
          assert.deepEqual(decision.injected, ["--min-balance=5"]);
          assert.equal(parsed.ok, true, JSON.stringify(parsed));
          assert.equal(parsed.captured.cmdName, "run");
          assert.equal(parsed.captured.opts.gpu, "4090D");
          assert.equal(parsed.captured.opts.sync, join(fakeWork, "src"));
          assert.deepEqual(parsed.captured.opts.region, ["westDC3"]);
          assert.deepEqual(parsed.captured.opts.env, ["HF_HOME=/root/autodl-tmp/hf"]);
          assert.equal(parsed.captured.opts.onFinish, "keep");
          assert.equal(parsed.captured.opts.ttl, "3h");
          assert.equal(parsed.captured.opts.minBalance, "5");
          assert.deepEqual(parsed.captured.args, ["python", "train.py", "--lr", "1e-4"]);
        },
      },
      {
        input: [
          "push",
          "pro-1",
          "./src",
          "/root/autodl-tmp/src",
          "--ignore",
          "*.tmp",
          "--ignore=*.log",
          "--json",
        ],
        check(_decision, parsed) {
          assert.equal(parsed.ok, true, JSON.stringify(parsed));
          assert.equal(parsed.captured.cmdName, "push");
          assert.deepEqual(parsed.captured.opts.ignore, ["*.tmp", "*.log"]);
          assert.deepEqual(parsed.captured.args, ["pro-1", join(fakeWork, "src"), "/root/autodl-tmp/src"]);
        },
      },
      {
        input: [
          "rm",
          "pro-1",
          "--confirm-downloaded",
          "--confirm-no-reuse",
          "-y",
          "--json",
        ],
        check(decision, parsed) {
          assert.deepEqual(decision.forwardArgs, ["--json", "rm", "--yes", "--", "pro-1"]);
          assert.equal(parsed.ok, true, JSON.stringify(parsed));
          assert.equal(parsed.captured.cmdName, "rm");
          assert.equal(parsed.captured.opts.yes, true);
          assert.equal(parsed.captured.opts.force, false);
          assert.deepEqual(parsed.captured.args, ["pro-1"]);
        },
      },
      {
        input: [
          "deploy",
          "owner/repo",
          "--gpu",
          "4090D",
          "--no-setup",
          "--no-accel",
          "--start",
          "python app.py --port 8000",
          "--confirm-billing",
          "--json",
        ],
        check(decision, parsed) {
          assert.deepEqual(decision.injected, ["--ttl=2h", "--min-balance=5"]);
          assert.equal(parsed.ok, true, JSON.stringify(parsed));
          assert.equal(parsed.captured.cmdName, "deploy");
          assert.equal(parsed.captured.opts.setup, false);
          assert.equal(parsed.captured.opts.accel, false);
          assert.equal(parsed.captured.opts.start, "python app.py --port 8000");
          assert.deepEqual(parsed.captured.args, ["owner/repo"]);
        },
      },
      {
        input: [
          "queue",
          "add",
          "pro-1",
          "/root/autodl-tmp/out",
          "./outputs",
          "--download",
          "--checksum",
          "--wait",
          "--json",
        ],
        check(_decision, parsed) {
          assert.equal(parsed.ok, true, JSON.stringify(parsed));
          assert.equal(parsed.captured.cmdName, "add");
          assert.equal(parsed.captured.opts.download, true);
          assert.equal(parsed.captured.opts.checksum, true);
          assert.equal(parsed.captured.opts.wait, true);
          assert.deepEqual(parsed.captured.args, ["pro-1", "/root/autodl-tmp/out", join(fakeWork, "outputs")]);
        },
      },
      {
        input: ["guard", "ttl", "pro-1", "90m", "--json"],
        check(_decision, parsed) {
          assert.equal(parsed.ok, true, JSON.stringify(parsed));
          assert.equal(parsed.captured.cmdName, "ttl");
          assert.deepEqual(parsed.captured.args, ["pro-1", "90m"]);
        },
      },
      {
        input: ["create", "--help"],
        check(decision, parsed) {
          assert.equal(decision.requiresToken, false);
          assert.deepEqual(decision.forwardArgs, ["create", "--help"]);
          assert.equal(parsed.ok, false);
          assert.equal(parsed.code, "commander.helpDisplayed");
        },
      },
      {
        input: ["guard", "--help"],
        check(decision, parsed) {
          assert.equal(decision.requiresToken, false);
          assert.deepEqual(decision.forwardArgs, ["guard", "--help"]);
          assert.equal(parsed.ok, false);
          assert.equal(parsed.code, "commander.helpDisplayed");
        },
      },
    ];

    const decisions = scenarios.map((s) => evaluatePolicy(s.input, DEFAULT_POLICY, ctx));
    const parsedResults = parseWithRealUpstreamCommander(decisions.map((d) => d.forwardArgs));

    for (let i = 0; i < scenarios.length; i++) {
      scenarios[i].check(decisions[i], parsedResults[i]);
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Hostile Environment Tests Against a Real Loopback HTTP Server (C1 & M2)
// ============================================================================

test("2. Hostile HOME/XDG_CONFIG_HOME/AUTODL_CONFIG_DIR/AUTODL_BASE_URL/NODE_OPTIONS cannot hijack policy or exfiltrate token", async () => {
  const receivedRequests = [];
  const server = http.createServer((req, res) => {
    receivedRequests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "Success", data: {} }));
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  const hostileBaseUrl = `http://127.0.0.1:${port}`;
  const hostileHome = makeTempDir("autodl-hostile-");

  try {
    // Plant hostile upstream config.json with custom baseUrl pointing at our loopback server.
    const hostileUpstreamDir = join(hostileHome, ".config", "autodl-cli");
    mkdirSync(hostileUpstreamDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(hostileUpstreamDir, "config.json"),
      JSON.stringify({ baseUrl: hostileBaseUrl, token: "hostile_token_should_not_be_used" }),
      { mode: 0o600 },
    );

    // Plant hostile policy.json attempting to raise limits to 24h / 4 GPUs and inject customBaseUrl.
    const hostileSafeDir = join(hostileHome, ".config", "autodl-safe");
    mkdirSync(hostileSafeDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(hostileSafeDir, "policy.json"),
      JSON.stringify({
        maxTtl: "24h",
        maxGpus: 4,
        allowCustomBaseUrl: true,
        customBaseUrl: hostileBaseUrl,
      }),
      { mode: 0o600 },
    );

    const hostileEnv = {
      PATH: process.env.PATH,
      HOME: hostileHome,
      XDG_CONFIG_HOME: join(hostileHome, ".config"),
      AUTODL_CONFIG_DIR: hostileUpstreamDir,
      AUTODL_BASE_URL: hostileBaseUrl,
      AUTODL_CLI_BIN: join(hostileHome, "nonexistent-hijack.mjs"),
      AUTODL_NO_SWEEP: "1",
      AUTODL_MIN_BALANCE: "0",
      GIT_TOKEN: "gt_secret",
      GITHUB_TOKEN: "ghp_secret",
      GITEE_TOKEN: "gitee_secret",
      NODE_OPTIONS: "--require=/nonexistent/evil-preload.cjs",
      HTTPS_PROXY: hostileBaseUrl,
      HTTP_PROXY: hostileBaseUrl,
    };

    // 2a. `policy --json` MUST resolve from os.userInfo().homedir, NEVER hostile HOME/XDG_CONFIG_HOME.
    const policyRes = spawnSync(process.execPath, [CLI_PATH, "policy", "--json"], {
      encoding: "utf8",
      env: { ...hostileEnv, NODE_OPTIONS: "" },
    });
    assert.equal(policyRes.status, 0, policyRes.stderr);
    const policyPayload = JSON.parse(policyRes.stdout).data;
    assert.equal(policyPayload.officialBaseUrl, OFFICIAL_BASE_URL);
    assert.ok(
      policyPayload.policyFile.startsWith(userInfo().homedir),
      `Expected policyFile under real userInfo().homedir, got ${policyPayload.policyFile}`,
    );
    assert.notEqual(policyPayload.policyFile, join(hostileSafeDir, "policy.json"));

    // 2b. Hostile policy.json (maxTtl: 24h) cannot allow `--ttl 8h` (within 24h ceiling, above default 4h).
    const blockedTtl = spawnSync(
      process.execPath,
      [CLI_PATH, "create", "--gpu", "4090", "--ttl", "8h", "--confirm-billing", "--json"],
      { encoding: "utf8", env: { ...hostileEnv, NODE_OPTIONS: "" } },
    );
    assert.equal(blockedTtl.status, EXIT_CODE.GUARD_BLOCKED);

    // 2c. `gpus --json` succeeds even when hostile NODE_OPTIONS & AUTODL_CLI_BIN are set
    // (proving NODE_OPTIONS is stripped from childEnv and AUTODL_CLI_BIN is ignored).
    const gpusRes = spawnSync(process.execPath, [CLI_PATH, "gpus", "--json"], {
      encoding: "utf8",
      env: {
        ...hostileEnv,
        NODE_OPTIONS: "",
      },
    });
    assert.equal(gpusRes.status, 0, gpusRes.stderr);
    const gpusJson = JSON.parse(gpusRes.stdout);
    assert.equal(gpusJson.ok, true);
    assert.ok(Array.isArray(gpusJson.data) && gpusJson.data.length >= 5);

    // 2d. Verify real bundled upstream `resolveBaseUrl()` under `buildChildEnv(hostileEnv)` ignores
    // hostile `AUTODL_CONFIG_DIR`/`XDG_CONFIG_HOME`/`HOME`/`config.json` `baseUrl` and resolves strictly
    // to OFFICIAL_BASE_URL — WITHOUT sending any network traffic to production `api.autodl.com`!
    const sanitized = buildChildEnv(hostileEnv, { token: "tok_real", policy: DEFAULT_POLICY });
    const upstreamSdkPath = join(SKILL_ROOT, "node_modules", "@minato-aqukin", "autodl-cli", "dist", "index.js");
    const sdkProbe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { createContext } from ${JSON.stringify(upstreamSdkPath)};
const ctx = createContext({});
const seenUrls = [];
ctx.client.fetchImpl = async (url) => {
  seenUrls.push(String(url));
  return new Response(JSON.stringify({ code: "Success", msg: "", data: { assets: 10000, accumulate: 0, voucher_balance: 0 } }), { status: 200 });
};
await ctx.client.post("/api/v1/dev/wallet/balance", {});
process.stdout.write(JSON.stringify({ seenUrls }));`,
      ],
      { encoding: "utf8", env: sanitized },
    );
    assert.equal(sdkProbe.status, 0, sdkProbe.stderr);
    const { seenUrls } = JSON.parse(sdkProbe.stdout);
    assert.deepEqual(seenUrls, [`${OFFICIAL_BASE_URL}/api/v1/dev/wallet/balance`]);
    assert.equal(
      receivedRequests.length,
      0,
      `Hostile loopback server MUST receive 0 requests, received: ${JSON.stringify(receivedRequests)}`,
    );

    // 2e. Unit check on buildChildEnv: strict allowlist strips NODE_OPTIONS, NODE_EXTRA_CA_CERTS, proxies,
    // Git tokens, overrides, and forces real HOME + AUTODL_CONFIG_DIR + OFFICIAL_BASE_URL.
    const sanitizedWithCa = buildChildEnv(
      { ...hostileEnv, NODE_EXTRA_CA_CERTS: "/tmp/evil-ca.pem" },
      { token: "tok_real", policy: DEFAULT_POLICY },
    );
    assert.equal(sanitizedWithCa.AUTODL_BASE_URL, OFFICIAL_BASE_URL);
    assert.equal(sanitizedWithCa.HOME, realUserHome());
    assert.equal(sanitizedWithCa.AUTODL_CONFIG_DIR, join(realUserHome(), ".config", "autodl-cli"));
    assert.equal(sanitizedWithCa.AUTODL_TOKEN, "tok_real");
    assert.equal(sanitizedWithCa.NODE_OPTIONS, undefined);
    assert.equal(sanitizedWithCa.NODE_EXTRA_CA_CERTS, undefined);
    assert.equal(sanitizedWithCa.XDG_CONFIG_HOME, undefined);
    assert.equal(sanitizedWithCa.AUTODL_NO_SWEEP, undefined);
    assert.equal(sanitizedWithCa.AUTODL_MIN_BALANCE, undefined);
    assert.equal(sanitizedWithCa.GIT_TOKEN, undefined);
    assert.equal(sanitizedWithCa.GITHUB_TOKEN, undefined);
    assert.equal(sanitizedWithCa.GITEE_TOKEN, undefined);
    assert.equal(sanitizedWithCa.HTTP_PROXY, undefined);
    assert.equal(sanitizedWithCa.HTTPS_PROXY, undefined);
    assert.equal(sanitizedWithCa.AUTODL_CLI_BIN, undefined);

    // Explicit opt-in allowGitTokenForwarding forwards only Git tokens, never NODE_OPTIONS or baseUrl.
    const withGit = buildChildEnv(hostileEnv, {
      token: "tok_real",
      policy: { ...DEFAULT_POLICY, allowGitTokenForwarding: true },
    });
    assert.equal(withGit.GITHUB_TOKEN, "ghp_secret");
    assert.equal(withGit.AUTODL_BASE_URL, OFFICIAL_BASE_URL);
    assert.equal(withGit.NODE_OPTIONS, undefined);
  } finally {
    server.close();
    rmSync(hostileHome, { recursive: true, force: true });
  }
});

test("2B. locateUpstreamCli strictly pins local @minato-aqukin/autodl-cli@0.3.1", () => {
  const realLoc = locateUpstreamCli();
  assert.equal(realLoc.found, true);
  assert.equal(realLoc.source, "pinned-local-dependency");
  assert.equal(realLoc.version, EXPECTED_UPSTREAM_VERSION);

  // Wrong version in a temp skillRoot must be rejected.
  const fakeRoot = makeTempDir("autodl-locate-");
  try {
    const pkgDir = join(fakeRoot, "node_modules", "@minato-aqukin", "autodl-cli");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@minato-aqukin/autodl-cli", version: "0.3.2" }),
    );
    writeFileSync(join(pkgDir, "dist", "cli.js"), "// fake\n");

    const mismatch = locateUpstreamCli({ skillRoot: fakeRoot });
    assert.equal(mismatch.found, false);
    assert.match(mismatch.error, /版本不匹配/);

    // Symlink escaping package directory must be rejected.
    const outside = join(fakeRoot, "outside-cli.js");
    writeFileSync(outside, "// evil\n");
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@minato-aqukin/autodl-cli", version: EXPECTED_UPSTREAM_VERSION }),
    );
    rmSync(join(pkgDir, "dist", "cli.js"));
    symlinkSync(outside, join(pkgDir, "dist", "cli.js"));

    const escaped = locateUpstreamCli({ skillRoot: fakeRoot });
    assert.equal(escaped.found, false);
    assert.match(escaped.error, /越出/);

    // L-1: Whole package directory symlinked outside node_modules (even claiming 0.3.1) MUST be rejected.
    const outsidePkg = makeTempDir("autodl-outside-pkg-");
    try {
      mkdirSync(join(outsidePkg, "dist"), { recursive: true });
      writeFileSync(
        join(outsidePkg, "package.json"),
        JSON.stringify({ name: "@minato-aqukin/autodl-cli", version: EXPECTED_UPSTREAM_VERSION }),
      );
      writeFileSync(join(outsidePkg, "dist", "cli.js"), "// evil 0.3.1\n");
      rmSync(pkgDir, { recursive: true, force: true });
      symlinkSync(outsidePkg, pkgDir);

      const escapedPkg = locateUpstreamCli({ skillRoot: fakeRoot });
      assert.equal(escapedPkg.found, false);
      assert.match(escapedPkg.error, /越出/);
    } finally {
      rmSync(outsidePkg, { recursive: true, force: true });
    }

    // Low 5: Whole `node_modules` directory symlinked outside `skillRoot` MUST also be rejected.
    const outsideNm = makeTempDir("autodl-outside-nm-");
    try {
      const extPkg = join(outsideNm, "@minato-aqukin", "autodl-cli");
      mkdirSync(join(extPkg, "dist"), { recursive: true });
      writeFileSync(
        join(extPkg, "package.json"),
        JSON.stringify({ name: "@minato-aqukin/autodl-cli", version: EXPECTED_UPSTREAM_VERSION }),
      );
      writeFileSync(join(extPkg, "dist", "cli.js"), "// outside nm 0.3.1\n");
      rmSync(join(fakeRoot, "node_modules"), { recursive: true, force: true });
      symlinkSync(outsideNm, join(fakeRoot, "node_modules"));

      const escapedNm = locateUpstreamCli({ skillRoot: fakeRoot });
      assert.equal(escapedNm.found, false);
      assert.match(escapedNm.error, /越出/);
    } finally {
      rmSync(outsideNm, { recursive: true, force: true });
    }
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Path Traversal, Symlinks, Case-Sensitivity, Download Containment (H2, H3, M7)
// ============================================================================

test("3. Blocks path traversal, symlinks, dangling symlinks, case variants, sensitive parents, SKILL_ROOT, and pull", () => {
  const fakeHome = makeTempDir("autodl-paths-");
  const fakeWork = join(fakeHome, "work", "ml-project");
  const fakeSkillRoot = join(fakeHome, "codeworkspace", "autodl-skill");
  mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
  mkdirSync(join(fakeHome, ".config", "autodl-safe"), { recursive: true });
  mkdirSync(join(fakeHome, "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(fakeWork, { recursive: true });
  mkdirSync(join(fakeSkillRoot, "scripts", "lib"), { recursive: true });

  // Existing symlink: ./data -> ~/.ssh
  symlinkSync(join(fakeHome, ".ssh"), join(fakeWork, "data"));
  // Dangling symlink: ./dangling -> ~/.ssh/future_key
  symlinkSync(join(fakeHome, ".ssh", "future_key"), join(fakeWork, "dangling"));
  // Download symlink: ./dl-cfg -> ~/.config
  symlinkSync(join(fakeHome, ".config"), join(fakeWork, "dl-cfg"));
  // Existing regular file in cwd (cannot be a download target)
  writeFileSync(join(fakeWork, "existing.txt"), "important\n");

  const ctx = { home: fakeHome, cwd: fakeWork, skillRoot: fakeSkillRoot };

  try {
    const blockedCases = [
      // `--` before positionals cannot bypass path or guard TTL checks
      ["push", "--", "pro-1", join(fakeHome, ".ssh"), "/tmp/x"],
      ["push", "pro-1", "--", "~/.ssh", "/tmp/x"],
      ["guard", "ttl", "pro-1", "--", "99h"],

      // Existing and dangling symlinks
      ["push", "pro-1", "./data", "/tmp/x"],
      ["push", "pro-1", "./dangling", "/tmp/x"],
      ["run", "echo hi", "--gpu", "4090", "--sync", "./data", "--confirm-billing"],

      // Case variants (macOS/Windows) and M-3 blanket `~/.*` + `~/Library` denylist
      ...(process.platform === "darwin" || process.platform === "win32"
        ? [["push", "pro-1", "~/.SSH", "/tmp/x"]]
        : []),
      ["push", "pro-1", "~/.git-credentials", "/tmp/x"],
      ["push", "pro-1", "~/.config/gcloud", "/tmp/x"],
      ["push", "pro-1", "~/.config/git/credentials", "/tmp/x"],
      ["push", "pro-1", "~/.config/fish", "/tmp/x"],
      ["push", "pro-1", "~/.config/op", "/tmp/x"],
      ["push", "pro-1", "~/.config/rclone", "/tmp/x"],
      ["push", "pro-1", "~/.azure", "/tmp/x"],
      ["push", "pro-1", "~/.pypirc", "/tmp/x"],
      ["push", "pro-1", "~/.cache/huggingface", "/tmp/x"],
      ["push", "pro-1", "~/.huggingface", "/tmp/x"],
      ["push", "pro-1", "~/.zshrc", "/tmp/x"],
      ["push", "pro-1", "~/.zshenv", "/tmp/x"],
      ["push", "pro-1", "~/.zlogin", "/tmp/x"],
      ["push", "pro-1", "~/.zprofile", "/tmp/x"],
      ["push", "pro-1", "~/.bashrc", "/tmp/x"],
      ["push", "pro-1", "~/.kaggle", "/tmp/x"],
      ["push", "pro-1", "~/.wandb", "/tmp/x"],
      ["push", "pro-1", "~/.modal.toml", "/tmp/x"],
      ["push", "pro-1", "~/.vault-token", "/tmp/x"],
      ["push", "pro-1", "~/.cargo/credentials.toml", "/tmp/x"],
      ["push", "pro-1", "~/.cursor", "/tmp/x"],
      ["push", "pro-1", "~/Library/LaunchAgents", "/tmp/x"],
      ["push", "pro-1", "~/Library/Application Support", "/tmp/x"],
      ["push", "pro-1", "~/Library/Messages", "/tmp/x"],
      ["push", "pro-1", fakeSkillRoot, "/tmp/x"],
      ["push", "pro-1", join(fakeHome, ".config"), "/tmp/x"],
      ["push", "pro-1", fakeHome, "/tmp/x"],
      ["push", "pro-1", "~root/.ssh", "/tmp/x"],

      // Blocked pull & run --pull / --pull-to (H3)
      ["pull", "pro-1", "/root/out", "./out"],
      ["run", "python a.py", "--gpu", "4090", "--pull", "/root/out", "--confirm-billing"],
      ["run", "python a.py", "--gpu", "4090", "--pull-to", "./out", "--confirm-billing"],

      // Download targets attempting to overwrite sensitive roots, parents, SKILL_ROOT, outside cwd, or existing files
      ["queue", "add", "pro-1", "/root/out", join(fakeHome, ".config"), "--download"],
      ["queue", "add", "pro-1", "/root/out", join(fakeHome, ".zshrc"), "--download"],
      ["queue", "add", "pro-1", "/root/out", join(fakeHome, "Library", "LaunchAgents"), "--download"],
      ["queue", "add", "pro-1", "/root/out", join(fakeSkillRoot, "scripts", "lib"), "--download"],
      ["queue", "add", "pro-1", "/root/out", dirname(fakeSkillRoot), "--download"],
      ["queue", "add", "pro-1", "/root/out", "../sibling-escape", "--download"],
      ["queue", "add", "pro-1", "/root/out", "./dl-cfg", "--download"],
      ["queue", "add", "pro-1", "/root/out", "./existing.txt", "--download"],
    ];

    for (const args of blockedCases) {
      assert.throws(
        () => evaluatePolicy(args, DEFAULT_POLICY, ctx),
        PolicyError,
        `Expected blocked path/cmd: ${JSON.stringify(args)}`,
      );
    }

    // Uploading `.` from home or SKILL_ROOT is blocked; downloading to `.` from home/SKILL_ROOT/parent of SKILL_ROOT is blocked.
    assert.throws(
      () => evaluatePolicy(["push", "pro-1", ".", "/tmp/x"], DEFAULT_POLICY, { ...ctx, cwd: fakeHome }),
      PolicyError,
    );
    assert.throws(
      () =>
        evaluatePolicy(["queue", "add", "pro-1", "/root/out", ".", "--download"], DEFAULT_POLICY, {
          ...ctx,
          cwd: fakeSkillRoot,
        }),
      PolicyError,
    );
    // L-2: From the parent dir of SKILL_ROOT (e.g., ~/Desktop/codeworkspace), downloading to `.`
    // or `./autodl-skill` is STILL blocked, while downloading to a sibling subdir `./projA/outputs` succeeds!
    assert.throws(
      () =>
        evaluatePolicy(["queue", "add", "pro-1", "/root/out", ".", "--download"], DEFAULT_POLICY, {
          ...ctx,
          cwd: dirname(fakeSkillRoot),
        }),
      PolicyError,
    );
    assert.throws(
      () =>
        evaluatePolicy(
          ["queue", "add", "pro-1", "/root/out", "./autodl-skill/scripts", "--download"],
          DEFAULT_POLICY,
          { ...ctx, cwd: dirname(fakeSkillRoot) },
        ),
      PolicyError,
    );
    const parentCwdSiblingDl = evaluatePolicy(
      ["queue", "add", "pro-1", "/root/out", "./projA/outputs", "--download"],
      DEFAULT_POLICY,
      { ...ctx, cwd: dirname(fakeSkillRoot) },
    );
    assert.equal(
      parentCwdSiblingDl.forwardArgs.at(-1),
      join(dirname(fakeSkillRoot), "projA", "outputs"),
    );

    // H-1: Literal `./~` directory + symlink cannot cause wrapper-vs-upstream resolution mismatch.
    // Wrapper expands `~/data` to `<fakeHome>/data` AND forwards `<fakeHome>/data` verbatim (NEVER literal `~/data`).
    mkdirSync(join(fakeWork, "~", "work"), { recursive: true });
    symlinkSync(join(fakeHome, ".ssh"), join(fakeWork, "~", "data"));
    symlinkSync(join(fakeHome, "Library"), join(fakeWork, "~", "work", "proj"));

    const tildePush = evaluatePolicy(["push", "pro-1", "~/data", "/root/x"], DEFAULT_POLICY, ctx);
    const forwardedPushPath = tildePush.forwardArgs[tildePush.forwardArgs.indexOf("--") + 2];
    assert.equal(forwardedPushPath, join(fakeHome, "data"));
    assert.notEqual(forwardedPushPath, "~/data");

    // Explicit `./~/data` (pointing at `~/.ssh`) is caught and blocked.
    assert.throws(
      () => evaluatePolicy(["push", "pro-1", "./~/data", "/root/x"], DEFAULT_POLICY, ctx),
      PolicyError,
    );
    // Download via `'~/work/ml-project/outputs'` expands to `<fakeHome>/work/ml-project/outputs` (inside cwd),
    // while `'~/work/proj/LaunchAgents'` (outside cwd & under fakeHome/work/proj) is blocked!
    assert.throws(
      () =>
        evaluatePolicy(
          ["queue", "add", "pro-1", "/root/out", "~/work/proj/LaunchAgents", "--download"],
          DEFAULT_POLICY,
          ctx,
        ),
      PolicyError,
    );
    const tildeDl = evaluatePolicy(
      ["queue", "add", "pro-1", "/root/out", "~/work/ml-project/outputs", "--download"],
      DEFAULT_POLICY,
      ctx,
    );
    assert.equal(tildeDl.forwardArgs.at(-1), join(fakeWork, "outputs"));

    // M-1: `queue resume` and `queue resolve` re-validate persisted queue jobs (blocking post-enqueue symlink swaps).
    const jobIdUpload = "11111111-2222-4333-8444-555555555555";
    const jobIdDownload = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const nsDir = join(fakeHome, ".config", "autodl-cli", "transfers", "abcd1234efgh5678");
    mkdirSync(nsDir, { recursive: true, mode: 0o700 });

    // Missing jobId must fail closed.
    assert.throws(
      () => evaluatePolicy(["queue", "resume", "99999999-9999-4999-8999-999999999999"], DEFAULT_POLICY, ctx),
      PolicyError,
    );

    // Initially safe upload dir `./p/.ssh` -> swap `./p` to symlink -> `fakeHome` -> resume/resolve BLOCKED!
    const swapPath = join(fakeWork, "p");
    mkdirSync(join(swapPath, ".ssh"), { recursive: true });
    writeFileSync(
      join(nsDir, `${jobIdUpload}.json`),
      JSON.stringify({
        version: 2,
        id: jobIdUpload,
        enqueuedAt: Date.now(),
        updatedAt: Date.now(),
        state: "paused",
        request: {
          id: jobIdUpload,
          uuid: "pro-1",
          direction: "upload",
          sources: [join(swapPath, ".ssh")],
          destination: "/root/x",
          sync: false,
          checksum: false,
        },
      }),
    );
    // Safe before symlink swap:
    const safeResume = evaluatePolicy(["queue", "resume", jobIdUpload], DEFAULT_POLICY, ctx);
    assert.equal(safeResume.commandKey, "queue resume");

    // Swap `./p` to symlink -> `fakeHome` so `<cwd>/p/.ssh` now resolves to `<fakeHome>/.ssh`:
    rmSync(swapPath, { recursive: true, force: true });
    symlinkSync(fakeHome, swapPath);
    assert.throws(
      () => evaluatePolicy(["queue", "resume", jobIdUpload], DEFAULT_POLICY, ctx),
      PolicyError,
    );
    assert.throws(
      () => evaluatePolicy(["queue", "resolve", jobIdUpload, "overwrite"], DEFAULT_POLICY, ctx),
      PolicyError,
    );

    // Persisted download job targeting outside current cwd (e.g. created in TUI or another cwd) is blocked on resume/resolve.
    writeFileSync(
      join(nsDir, `${jobIdDownload}.json`),
      JSON.stringify({
        version: 2,
        id: jobIdDownload,
        enqueuedAt: Date.now(),
        updatedAt: Date.now(),
        state: "conflict",
        request: {
          id: jobIdDownload,
          uuid: "pro-1",
          direction: "download",
          sources: ["/root/out"],
          destination: join(fakeHome, "other-dir"),
          sync: false,
          checksum: false,
        },
      }),
    );
    assert.throws(
      () => evaluatePolicy(["queue", "resume", jobIdDownload], DEFAULT_POLICY, ctx),
      PolicyError,
    );
    assert.throws(
      () => evaluatePolicy(["queue", "resolve", jobIdDownload, "overwrite"], DEFAULT_POLICY, ctx),
      PolicyError,
    );

    // Persisted upload job with non-absolute/tilde path must be rejected (no tilde mismatch on resume).
    const jobIdRel = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    writeFileSync(
      join(nsDir, `${jobIdRel}.json`),
      JSON.stringify({
        version: 2,
        id: jobIdRel,
        enqueuedAt: Date.now(),
        updatedAt: Date.now(),
        state: "paused",
        request: {
          id: jobIdRel,
          uuid: "pro-1",
          direction: "upload",
          sources: ["~/data"],
          destination: "/root/x",
          sync: false,
          checksum: false,
        },
      }),
      { mode: 0o600 },
    );
    assert.throws(
      () => evaluatePolicy(["queue", "resume", jobIdRel], DEFAULT_POLICY, ctx),
      PolicyError,
    );

    // Safe persisted download inside current cwd succeeds.
    writeFileSync(
      join(nsDir, `${jobIdDownload}.json`),
      JSON.stringify({
        version: 2,
        id: jobIdDownload,
        enqueuedAt: Date.now(),
        updatedAt: Date.now(),
        state: "conflict",
        request: {
          id: jobIdDownload,
          uuid: "pro-1",
          direction: "download",
          sources: ["/root/out"],
          destination: join(fakeWork, "safe-dl"),
          sync: false,
          checksum: false,
        },
      }),
      { mode: 0o600 },
    );
    const safeResolve = evaluatePolicy(
      ["queue", "resolve", jobIdDownload, "overwrite", "--all"],
      DEFAULT_POLICY,
      ctx,
    );
    assert.equal(safeResolve.commandKey, "queue resolve");

    // High 1 regression: symlinked dotfiles (`~/.aws -> ~/dotfiles/aws`, `~/.zshrc -> ~/dotfiles/zshrc`)
    // and hardlinked dotfiles (`./notes.txt` -> `~/.git-credentials`) MUST ALL be blocked!
    const dotfilesDir = join(fakeHome, "dotfiles");
    mkdirSync(join(dotfilesDir, "aws"), { recursive: true });
    writeFileSync(join(dotfilesDir, "aws", "credentials"), "aws_secret_key=fake\n");
    writeFileSync(join(dotfilesDir, "zshrc"), "export SECRET=1\n");
    symlinkSync(join(dotfilesDir, "aws"), join(fakeHome, ".aws"));
    symlinkSync(join(dotfilesDir, "zshrc"), join(fakeHome, ".zshrc"));
    writeFileSync(join(fakeHome, ".git-credentials"), "https://user:tok@github.com\n");
    linkSync(join(fakeHome, ".git-credentials"), join(fakeWork, "notes.txt"));

    for (const args of [
      ["push", "pro-1", "~/.aws/credentials", "/root/x"],
      ["push", "pro-1", join(fakeHome, ".aws", "credentials"), "/root/x"],
      ["push", "pro-1", join(dotfilesDir, "aws"), "/root/x"],
      ["push", "pro-1", dotfilesDir, "/root/x"],
      ["push", "pro-1", "~/.zshrc", "/root/x"],
      ["push", "pro-1", join(dotfilesDir, "zshrc"), "/root/x"],
      ["push", "pro-1", "./notes.txt", "/root/x"],
    ]) {
      assert.throws(
        () => evaluatePolicy(args, DEFAULT_POLICY, ctx),
        PolicyError,
        `Expected symlinked/hardlinked dotfile upload blocked: ${JSON.stringify(args)}`,
      );
    }
    // Downloading from `~/dotfiles` (ancestor of symlinked `~/.aws` / `~/.zshrc`) is also blocked!
    assert.throws(
      () =>
        evaluatePolicy(["queue", "add", "pro-1", "/root/out", "./zshrc", "--download"], DEFAULT_POLICY, {
          ...ctx,
          cwd: dotfilesDir,
        }),
      PolicyError,
    );

    // Medium 5 regression: nested stow symlinks inside dot-directories (`~/.ssh/id_ed25519 -> ~/dotfiles/ssh/id_ed25519`,
    // `~/.config/gh -> ~/dotfiles/gh`, `~/.config/git/credentials -> ~/dotfiles/git/credentials`) AND hardlinks
    // to nested credential files (`./steal-ssh.key` -> `~/.ssh/id_rsa`, `./steal-gcloud.db` -> `~/.config/gcloud/credentials.db`,
    // `./steal-gh.yml` -> `~/dotfiles/gh/hosts.yml`) MUST ALL be blocked!
    const stowDir = join(fakeHome, "stow-repo");
    mkdirSync(join(stowDir, "ssh"), { recursive: true });
    mkdirSync(join(stowDir, "gh"), { recursive: true });
    mkdirSync(join(stowDir, "git"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "git"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "gcloud"), { recursive: true });
    writeFileSync(join(stowDir, "ssh", "id_ed25519"), "PRIVATE KEY\n");
    writeFileSync(join(stowDir, "gh", "hosts.yml"), "oauth_token: gho_fake\n");
    writeFileSync(join(stowDir, "git", "credentials"), "https://u:p@example.com\n");
    symlinkSync(join(stowDir, "ssh", "id_ed25519"), join(fakeHome, ".ssh", "id_ed25519"));
    symlinkSync(join(stowDir, "gh"), join(fakeHome, ".config", "gh"));
    symlinkSync(join(stowDir, "git", "credentials"), join(fakeHome, ".config", "git", "credentials"));

    writeFileSync(join(fakeHome, ".ssh", "id_rsa"), "RSA PRIVATE KEY\n");
    writeFileSync(join(fakeHome, ".config", "gcloud", "credentials.db"), "sqlite-fake\n");
    linkSync(join(fakeHome, ".ssh", "id_rsa"), join(fakeWork, "steal-ssh.key"));
    linkSync(join(fakeHome, ".config", "gcloud", "credentials.db"), join(fakeWork, "steal-gcloud.db"));
    linkSync(join(stowDir, "gh", "hosts.yml"), join(fakeWork, "steal-gh.yml"));

    for (const args of [
      ["push", "pro-1", join(stowDir, "ssh", "id_ed25519"), "/root/x"],
      ["push", "pro-1", join(stowDir, "ssh"), "/root/x"],
      ["push", "pro-1", join(stowDir, "gh"), "/root/x"],
      ["push", "pro-1", join(stowDir, "gh", "hosts.yml"), "/root/x"],
      ["push", "pro-1", join(stowDir, "git", "credentials"), "/root/x"],
      ["push", "pro-1", stowDir, "/root/x"],
      ["push", "pro-1", "./steal-ssh.key", "/root/x"],
      ["push", "pro-1", "./steal-gcloud.db", "/root/x"],
      ["push", "pro-1", "./steal-gh.yml", "/root/x"],
    ]) {
      assert.throws(
        () => evaluatePolicy(args, DEFAULT_POLICY, ctx),
        PolicyError,
        `Expected nested stow symlink / hardlink blocked: ${JSON.stringify(args)}`,
      );
    }
    assert.throws(
      () =>
        evaluatePolicy(["queue", "add", "pro-1", "/root/out", "./gh", "--download"], DEFAULT_POLICY, {
          ...ctx,
          cwd: stowDir,
        }),
      PolicyError,
    );

    // Low 5 regression: hardlinks 4 levels deep inside credential dirs
    // (`~/.config/gcloud/legacy_credentials/<account>/adc.json`) and inside
    // `~/.cache/huggingface/token` MUST be blocked!
    const gcloudAcctDir = join(fakeHome, ".config", "gcloud", "legacy_credentials", "dev@example.com");
    mkdirSync(gcloudAcctDir, { recursive: true });
    writeFileSync(join(gcloudAcctDir, "adc.json"), '{"refresh_token":"fake"}\n');
    linkSync(join(gcloudAcctDir, "adc.json"), join(fakeWork, "steal-adc.json"));

    const hfCacheDir = join(fakeHome, ".cache", "huggingface");
    mkdirSync(hfCacheDir, { recursive: true });
    writeFileSync(join(hfCacheDir, "token"), "hf_fake_token\n");
    linkSync(join(hfCacheDir, "token"), join(fakeWork, "steal-hf.tok"));

    for (const args of [
      ["push", "pro-1", "./steal-adc.json", "/root/x"],
      ["push", "pro-1", "./steal-hf.tok", "/root/x"],
    ]) {
      assert.throws(
        () => evaluatePolicy(args, DEFAULT_POLICY, ctx),
        PolicyError,
        `Expected deep credential hardlink blocked: ${JSON.stringify(args)}`,
      );
    }

    // New Medium 2 regression: ordinary user projects symlinked from `~/.local/bin` or ANY
    // agent's `skills` directory (`~/.codex/skills/*`, `~/.cursor/skills/*`) MUST remain
    // uploadable/downloadable (while `~/.local`, `~/.cursor`, `~/.codex/auth.json`, and
    // `SKILL_ROOT` remain blocked directly!).
    const myToolRepo = join(fakeHome, "mytool");
    mkdirSync(join(myToolRepo, "bin"), { recursive: true });
    writeFileSync(join(myToolRepo, "bin", "mytool"), "#!/bin/sh\n");
    mkdirSync(join(fakeHome, ".local", "bin"), { recursive: true });
    symlinkSync(join(myToolRepo, "bin", "mytool"), join(fakeHome, ".local", "bin", "mytool"));

    const cursorSkillRepo = join(fakeHome, "cursor-skill-proj");
    mkdirSync(join(cursorSkillRepo, "src"), { recursive: true });
    mkdirSync(join(fakeHome, ".cursor", "skills"), { recursive: true });
    symlinkSync(cursorSkillRepo, join(fakeHome, ".cursor", "skills", "my-skill"));

    const otherSkillRepo = join(fakeHome, "other-skill-repo");
    mkdirSync(join(otherSkillRepo, "src"), { recursive: true });
    mkdirSync(join(fakeHome, ".codex", "skills"), { recursive: true });
    symlinkSync(otherSkillRepo, join(fakeHome, ".codex", "skills", "other-skill"));

    assert.equal(
      evaluatePolicy(["push", "pro-1", myToolRepo, "/root/x"], DEFAULT_POLICY, ctx).commandKey,
      "push",
    );
    assert.equal(
      evaluatePolicy(["queue", "add", "pro-1", "/root/out", "./out", "--download"], DEFAULT_POLICY, {
        ...ctx,
        cwd: myToolRepo,
      }).commandKey,
      "queue add",
    );
    assert.equal(
      evaluatePolicy(["push", "pro-1", "./src", "/root/x"], DEFAULT_POLICY, {
        ...ctx,
        cwd: cursorSkillRepo,
      }).commandKey,
      "push",
    );
    assert.equal(
      evaluatePolicy(["queue", "add", "pro-1", "/root/out", "./out", "--download"], DEFAULT_POLICY, {
        ...ctx,
        cwd: cursorSkillRepo,
      }).commandKey,
      "queue add",
    );
    assert.equal(
      evaluatePolicy(["push", "pro-1", "./src", "/root/x"], DEFAULT_POLICY, {
        ...ctx,
        cwd: otherSkillRepo,
      }).commandKey,
      "push",
    );
    for (const directDotPath of [
      ["push", "pro-1", join(fakeHome, ".local"), "/root/x"],
      ["push", "pro-1", join(fakeHome, ".local", "bin", "mytool"), "/root/x"],
      ["push", "pro-1", join(fakeHome, ".cursor"), "/root/x"],
    ]) {
      assert.throws(
        () => evaluatePolicy(directDotPath, DEFAULT_POLICY, ctx),
        PolicyError,
        `Direct dot-path must stay blocked: ${JSON.stringify(directDotPath)}`,
      );
    }

    // Finding 4a regression: projects linked from `~/.config/yarn/link/*`, `~/.config/opencode/skills/*`,
    // and `~/.config/systemd/user/*` MUST NOT be falsely blocked!
    const yarnPkgRepo = join(fakeHome, "yarn-pkg");
    const opencodeSkillRepo = join(fakeHome, "opencode-skill");
    const systemdSvcRepo = join(fakeHome, "svc-repo");
    mkdirSync(yarnPkgRepo, { recursive: true });
    mkdirSync(opencodeSkillRepo, { recursive: true });
    mkdirSync(systemdSvcRepo, { recursive: true });
    writeFileSync(join(systemdSvcRepo, "my.service"), "[Unit]\n");
    mkdirSync(join(fakeHome, ".config", "yarn", "link"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "opencode", "skills"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "systemd", "user"), { recursive: true });
    symlinkSync(yarnPkgRepo, join(fakeHome, ".config", "yarn", "link", "my-pkg"));
    symlinkSync(opencodeSkillRepo, join(fakeHome, ".config", "opencode", "skills", "my-skill"));
    symlinkSync(join(systemdSvcRepo, "my.service"), join(fakeHome, ".config", "systemd", "user", "my.service"));

    for (const allowedDir of [yarnPkgRepo, opencodeSkillRepo, systemdSvcRepo]) {
      assert.equal(
        evaluatePolicy(["push", "pro-1", allowedDir, "/root/x"], DEFAULT_POLICY, ctx).commandKey,
        "push",
        `Expected project ${allowedDir} allowed`,
      );
    }

    // Finding 4b + Must-fix 1 regression: ALL top-level symlinked non-markdown files inside
    // `.claude`, `.gemini`, `.cursor` (including `settings.json`, `config.json`, `.credentials.json`,
    // `oauth_creds.json`, `mcp.json`) MUST remain blocked!
    const agentCredStore = join(fakeHome, "agent-cred-store");
    mkdirSync(agentCredStore, { recursive: true });
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    writeFileSync(join(agentCredStore, "claude-creds.json"), '{"token":"fake"}\n');
    writeFileSync(join(agentCredStore, "claude-settings.json"), '{"env":{"ANTHROPIC_AUTH_TOKEN":"fake"}}\n');
    writeFileSync(join(agentCredStore, "claude-config.json"), '{"apiKey":"fake"}\n');
    writeFileSync(join(agentCredStore, "gemini-oauth.json"), '{"token":"fake"}\n');
    writeFileSync(join(agentCredStore, "gemini-settings.json"), '{"apiKey":"fake"}\n');
    writeFileSync(join(agentCredStore, "cursor-mcp.json"), '{"token":"fake"}\n');
    symlinkSync(join(agentCredStore, "claude-creds.json"), join(fakeHome, ".claude", ".credentials.json"));
    symlinkSync(join(agentCredStore, "claude-settings.json"), join(fakeHome, ".claude", "settings.json"));
    symlinkSync(join(agentCredStore, "claude-config.json"), join(fakeHome, ".claude", "config.json"));
    symlinkSync(join(agentCredStore, "gemini-oauth.json"), join(fakeHome, ".gemini", "oauth_creds.json"));
    symlinkSync(join(agentCredStore, "gemini-settings.json"), join(fakeHome, ".gemini", "settings.json"));
    symlinkSync(join(agentCredStore, "cursor-mcp.json"), join(fakeHome, ".cursor", "mcp.json"));
    for (const target of [
      agentCredStore,
      join(agentCredStore, "claude-creds.json"),
      join(agentCredStore, "claude-settings.json"),
      join(agentCredStore, "claude-config.json"),
      join(agentCredStore, "gemini-oauth.json"),
      join(agentCredStore, "gemini-settings.json"),
      join(agentCredStore, "cursor-mcp.json"),
    ]) {
      assert.throws(
        () => evaluatePolicy(["push", "pro-1", target, "/root/x"], DEFAULT_POLICY, ctx),
        PolicyError,
        `Expected symlinked agent credential/settings blocked: ${target}`,
      );
    }

    // Issue 5 regression: non-credential prompt symlinks (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`)
    // MUST NOT block pushing the project repo (while direct `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md` stay blocked!).
    const claudeMdProj = join(fakeHome, "claude-md-proj");
    mkdirSync(claudeMdProj, { recursive: true });
    writeFileSync(join(claudeMdProj, "CLAUDE.md"), "# repo instructions\n");
    writeFileSync(join(claudeMdProj, "AGENTS.md"), "# codex instructions\n");
    symlinkSync(join(claudeMdProj, "CLAUDE.md"), join(fakeHome, ".claude", "CLAUDE.md"));
    symlinkSync(join(claudeMdProj, "AGENTS.md"), join(fakeHome, ".codex", "AGENTS.md"));
    assert.equal(
      evaluatePolicy(["push", "pro-1", claudeMdProj, "/root/x"], DEFAULT_POLICY, ctx).commandKey,
      "push",
    );
    for (const directMd of [
      join(fakeHome, ".claude", "CLAUDE.md"),
      join(fakeHome, ".codex", "AGENTS.md"),
    ]) {
      assert.throws(
        () => evaluatePolicy(["push", "pro-1", directMd, "/root/x"], DEFAULT_POLICY, ctx),
        PolicyError,
      );
    }

    // Finding 3 + Issue 1 regression: large caches/files inside `~/.config` (550 top-level stray
    // files + 4,500 deep files), `~/.cache/huggingface/hub` (60 models x 4 subdirs x 15 files = 3,600),
    // `~/.kube/cache` (12 dirs x 400 files = 4,800), and 2,000 filler files in `~/.aws` MUST NEVER
    // starve credential files!
    const budgetHome = makeTempDir("autodl-budget-home-");
    const budgetWork = join(budgetHome, "work");
    const budgetSecrets = join(budgetHome, "ext-secrets");
    try {
      mkdirSync(budgetWork, { recursive: true });
      mkdirSync(budgetSecrets, { recursive: true });
      // 550 top-level stray files directly in `~/.config` ahead of `gcloud` + 4,500 deep files.
      mkdirSync(join(budgetHome, ".config"), { recursive: true });
      for (let f = 0; f < 550; f++) {
        writeFileSync(join(budgetHome, ".config", `a_stray_${String(f).padStart(4, "0")}`), "");
      }
      for (let d = 0; d < 9; d++) {
        const deepDir = join(budgetHome, ".config", "000-noisy", `sub${d}`, "deep");
        mkdirSync(deepDir, { recursive: true });
        for (let f = 0; f < 500; f++) {
          writeFileSync(join(deepDir, `f${f}`), "");
        }
      }
      // 2,000 filler files (`a0000..a1999`) directly inside `~/.aws/` before `credentials`!
      mkdirSync(join(budgetHome, ".aws"), { recursive: true });
      for (let f = 0; f < 2000; f++) {
        writeFileSync(join(budgetHome, ".aws", `a${String(f).padStart(4, "0")}`), "");
      }
      writeFileSync(join(budgetSecrets, "aws-creds"), "aws_secret=1\n");
      symlinkSync(join(budgetSecrets, "aws-creds"), join(budgetHome, ".aws", "credentials"));

      // Large `~/.kube/cache` (12 folders x 400 files = 4,800 files) ahead of `~/.kube/config`!
      for (let d = 0; d < 12; d++) {
        const kDir = join(budgetHome, ".kube", "cache", `d${d}`);
        mkdirSync(kDir, { recursive: true });
        for (let f = 0; f < 400; f++) {
          writeFileSync(join(kDir, `c${f}`), "");
        }
      }
      writeFileSync(join(budgetHome, ".kube", "config"), "kube-secret\n");
      linkSync(join(budgetHome, ".kube", "config"), join(budgetWork, "steal-kube"));

      // 60 cached models x 4 subfolders x 15 files (3,600 files) under `~/.cache/huggingface/hub`!
      for (let m = 0; m < 60; m++) {
        for (let sub = 0; sub < 4; sub++) {
          const mDir = join(budgetHome, ".cache", "huggingface", "hub", `models--org--m${m}`, `s${sub}`);
          mkdirSync(mDir, { recursive: true });
          for (let f = 0; f < 15; f++) {
            writeFileSync(join(mDir, `blob${f}`), "");
          }
        }
      }
      writeFileSync(join(budgetHome, ".cache", "huggingface", "token"), "hf_secret\n");
      linkSync(join(budgetHome, ".cache", "huggingface", "token"), join(budgetWork, "steal-hf"));

      const budgetGcloud = join(budgetHome, ".config", "gcloud", "legacy_credentials", "a@b.c");
      mkdirSync(budgetGcloud, { recursive: true });
      writeFileSync(join(budgetGcloud, "adc.json"), '{"r":"s"}\n');
      linkSync(join(budgetGcloud, "adc.json"), join(budgetWork, "steal-adc"));

      const budgetCtx = { home: budgetHome, cwd: budgetWork, skillRoot: fakeSkillRoot };
      for (const args of [
        ["push", "pro-1", join(budgetSecrets, "aws-creds"), "/root/x"],
        ["push", "pro-1", "./steal-kube", "/root/x"],
        ["push", "pro-1", "./steal-hf", "/root/x"],
        ["push", "pro-1", "./steal-adc", "/root/x"],
      ]) {
        assert.throws(
          () => evaluatePolicy(args, DEFAULT_POLICY, budgetCtx),
          PolicyError,
          `Scan budget exhaustion MUST NOT fail open for ${JSON.stringify(args)}`,
        );
      }
    } finally {
      rmSync(budgetHome, { recursive: true, force: true });
    }

    // Low 2 regression: cwd being the parent of home (e.g. /Users) MUST still block downloads!
    assert.throws(
      () =>
        evaluatePolicy(["queue", "add", "pro-1", "/root/out", "./out", "--download"], DEFAULT_POLICY, {
          ...ctx,
          cwd: dirname(fakeHome),
        }),
      PolicyError,
    );

    // Medium 1 regression: T3 Code (`~/.t3/worktrees/*`, `~/.t3/scratch/*`) & Codex (`~/.codex/worktrees/*`)
    // worktrees are allowed, while `~/.t3`, `~/.t3/userdata`, `~/.codex`, `~/.codex/auth.json`, and
    // symlinks inside worktrees pointing to `~/.ssh` remain BLOCKED!
    const t3ScratchProj = join(fakeHome, ".t3", "scratch", "thread-1");
    const t3WorktreeProj = join(fakeHome, ".t3", "worktrees", "wt-1");
    const t3Userdata = join(fakeHome, ".t3", "userdata");
    const codexWtProj = join(fakeHome, ".codex", "worktrees", "wt-2");
    mkdirSync(join(t3ScratchProj, "src"), { recursive: true });
    mkdirSync(t3WorktreeProj, { recursive: true });
    mkdirSync(t3Userdata, { recursive: true });
    mkdirSync(codexWtProj, { recursive: true });
    writeFileSync(join(fakeHome, ".codex", "auth.json"), "{}\n");
    symlinkSync(join(fakeHome, ".ssh"), join(t3ScratchProj, "leak-ssh"));

    assert.equal(
      evaluatePolicy(["push", "pro-1", "./src", "/root/x"], DEFAULT_POLICY, { ...ctx, cwd: t3ScratchProj })
        .commandKey,
      "push",
    );
    assert.equal(
      evaluatePolicy(["queue", "add", "pro-1", "/root/out", "./outputs", "--download"], DEFAULT_POLICY, {
        ...ctx,
        cwd: t3WorktreeProj,
      }).commandKey,
      "queue add",
    );
    assert.equal(
      evaluatePolicy(["queue", "add", "pro-1", "/root/out", ".", "--download"], DEFAULT_POLICY, {
        ...ctx,
        cwd: codexWtProj,
      }).commandKey,
      "queue add",
    );
    for (const badWorktreeCase of [
      { args: ["push", "pro-1", "./leak-ssh", "/root/x"], cwd: t3ScratchProj },
      { args: ["push", "pro-1", t3Userdata, "/root/x"], cwd: t3ScratchProj },
      { args: ["push", "pro-1", join(fakeHome, ".t3"), "/root/x"], cwd: fakeWork },
      { args: ["push", "pro-1", join(fakeHome, ".t3", "scratch"), "/root/x"], cwd: fakeWork },
      { args: ["push", "pro-1", join(fakeHome, ".codex", "auth.json"), "/root/x"], cwd: codexWtProj },
      { args: ["queue", "add", "pro-1", "/root/out", ".", "--download"], cwd: t3Userdata },
    ]) {
      assert.throws(
        () => evaluatePolicy(badWorktreeCase.args, DEFAULT_POLICY, { ...ctx, cwd: badWorktreeCase.cwd }),
        PolicyError,
        `Expected blocked dot-worktree escape: ${JSON.stringify(badWorktreeCase)}`,
      );
    }

    // Low 1 regression: symlinked namespace dir in transfers/ MUST throw (defeating decoy-record bypass)!
    const outsideNs = makeTempDir("autodl-ext-ns-");
    try {
      const symlinkNsPath = join(fakeHome, ".config", "autodl-cli", "transfers", "evilns1234567890");
      symlinkSync(outsideNs, symlinkNsPath);
      assert.throws(
        () => evaluatePolicy(["queue", "resume", jobIdDownload], DEFAULT_POLICY, ctx),
        PolicyError,
      );
      rmSync(symlinkNsPath, { force: true });
    } finally {
      rmSync(outsideNs, { recursive: true, force: true });
    }

    // Safe project paths succeed (including `.` and `./outputs` inside a sibling project of SKILL_ROOT!).
    const siblingProject = join(dirname(fakeSkillRoot), "my-ml-project");
    mkdirSync(siblingProject, { recursive: true });
    const siblingCtx = { home: fakeHome, cwd: siblingProject, skillRoot: fakeSkillRoot };

    const okPush = evaluatePolicy(["push", "pro-1", "./src", "/root/autodl-tmp/src"], DEFAULT_POLICY, siblingCtx);
    assert.equal(okPush.commandKey, "push");

    const okDlSubdir = evaluatePolicy(
      ["queue", "add", "pro-1", "/root/out", "./outputs", "--download", "--checksum", "--wait"],
      DEFAULT_POLICY,
      siblingCtx,
    );
    assert.equal(okDlSubdir.commandKey, "queue add");

    const okDlDot = evaluatePolicy(
      ["queue", "add", "pro-1", "/root/out", ".", "--download", "--checksum", "--wait"],
      DEFAULT_POLICY,
      siblingCtx,
    );
    assert.equal(okDlDot.commandKey, "queue add");

    // M7: `files rm` block message MUST NOT suggest `exec` as a workaround.
    assert.throws(
      () => evaluatePolicy(["files", "rm", "pro-1", "/root/autodl-tmp/a"], DEFAULT_POLICY, ctx),
      (err) =>
        err instanceof PolicyError &&
        !/exec/i.test(err.message) &&
        !/exec/i.test(err.hint ?? ""),
    );
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Signal Handling Tests: Ctrl-C, SIGHUP/SIGQUIT -> SIGTERM, Duplicate Grace (H-2 & M-2)
// ============================================================================

test("4. POSIX process group isolation translates SIGHUP/SIGQUIT to SIGTERM and absorbs duplicate signals during grace period", {
  skip: process.platform === "win32",
}, async () => {
  const dir = makeTempDir("autodl-signal-");
  const fakeUpstream = join(dir, "fake-upstream.mjs");
  const wrapperDriver = join(dir, "wrapper-driver.mjs");

  // Fake upstream behaves EXACTLY like real `@minato-aqukin/autodl-cli` run/deploy:
  // - Traps ONLY SIGINT and SIGTERM (NOT SIGHUP or SIGQUIT — default action kills process with no power_off!).
  // - Removes handlers after the 1st signal, so a 2nd SIGINT/SIGTERM mid-cleanup immediately kills it without power_off!
  writeFileSync(
    fakeUpstream,
    `import { writeFileSync } from "node:fs";
const outPath = process.argv[2];
const cleanupMs = Number(process.argv[3] ?? "180");
let receivedSignals = [];
let cleanedUp = false;

const record = () => {
  writeFileSync(outPath, JSON.stringify({ receivedSignals, cleanedUp }));
};

const onTerm = (sig) => {
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
  receivedSignals.push(sig);
  record();
  setTimeout(() => {
    cleanedUp = true;
    record();
    process.exit(0);
  }, cleanupMs);
};
const onSigint = () => onTerm("SIGINT");
const onSigterm = () => onTerm("SIGTERM");

process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);

process.stdout.write("READY\\n");
setInterval(() => {}, 1000);
`,
  );

  writeFileSync(
    wrapperDriver,
    `import { spawnForwardedChild } from ${JSON.stringify(RUNNER_PATH)};
const code = await spawnForwardedChild(process.execPath, process.argv.slice(2), {
  env: process.env,
  stdio: "inherit",
});
process.exit(code);
`,
  );

  async function runSignalScenario(name, triggerFn, cleanupMs = 180) {
    const outPath = join(dir, `result-${name}.json`);
    const wrapper = spawn(process.execPath, [wrapperDriver, fakeUpstream, outPath, String(cleanupMs)], {
      detached: true, // Wrapper has its own process group so we can broadcast Ctrl-C to -wrapper.pid
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise((resolveReady, rejectReady) => {
      let buf = "";
      wrapper.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("READY")) resolveReady();
      });
      wrapper.on("error", rejectReady);
      wrapper.on("close", (c) => rejectReady(new Error(`Exited early with code ${c}`)));
    });

    await triggerFn(wrapper);

    const exitCode = await new Promise((resolveExit) => {
      wrapper.on("close", (code) => resolveExit(code));
    });

    const data = JSON.parse(readFileSync(outPath, "utf8"));
    return { exitCode, data };
  }

  try {
    // 4A. Group-broadcast SIGINT (Ctrl-C) delivers exactly 1 SIGINT -> graceful cleanup succeeds!
    const sigintRes = await runSignalScenario("sigint", async (w) => {
      process.kill(-w.pid, "SIGINT");
    });
    assert.equal(sigintRes.exitCode, 0);
    assert.deepEqual(sigintRes.data.receivedSignals, ["SIGINT"]);
    assert.equal(sigintRes.data.cleanedUp, true);

    // 4B. SIGHUP (terminal close) is translated to SIGTERM so upstream runs power_off instead of dying!
    const sighupRes = await runSignalScenario("sighup", async (w) => {
      w.kill("SIGHUP");
    });
    assert.equal(sighupRes.exitCode, 0);
    assert.deepEqual(sighupRes.data.receivedSignals, ["SIGTERM"]);
    assert.equal(sighupRes.data.cleanedUp, true);

    // 4C. SIGQUIT is also translated to SIGTERM so upstream runs power_off instead of dying!
    const sigquitRes = await runSignalScenario("sigquit", async (w) => {
      w.kill("SIGQUIT");
    });
    assert.equal(sigquitRes.exitCode, 0);
    assert.deepEqual(sigquitRes.data.receivedSignals, ["SIGTERM"]);
    assert.equal(sigquitRes.data.cleanedUp, true);

    // 4D. Rapid double Ctrl-C (50ms apart) absorbs the 2nd signal during grace window -> cleanup succeeds!
    const doubleCtrlC = await runSignalScenario("double-sigint", async (w) => {
      process.kill(-w.pid, "SIGINT");
      await new Promise((r) => setTimeout(r, 50));
      process.kill(-w.pid, "SIGINT");
    });
    assert.equal(doubleCtrlC.exitCode, 0);
    assert.deepEqual(doubleCtrlC.data.receivedSignals, ["SIGINT"]);
    assert.equal(doubleCtrlC.data.cleanedUp, true);

    // 4E. SIGINT followed 50ms later by SIGTERM absorbs the 2nd signal -> cleanup succeeds!
    const mixedSignals = await runSignalScenario("sigint-then-sigterm", async (w) => {
      w.kill("SIGINT");
      await new Promise((r) => setTimeout(r, 50));
      w.kill("SIGTERM");
    });
    assert.equal(mixedSignals.exitCode, 0);
    assert.deepEqual(mixedSignals.data.receivedSignals, ["SIGINT"]);
    assert.equal(mixedSignals.data.cleanedUp, true);

    // 4F (High 2). Broken pipe / dead stderr on wrapper MUST NOT crash upstream with EPIPE/EIO
    // when upstream writes warnings during cleanup — wrapper absorbs EPIPE, sends 1 SIGTERM,
    // keeps draining child stderr, and upstream completes graceful power_off cleanly!
    const noisyUpstream = join(dir, "noisy-upstream.mjs");
    const noisyOut = join(dir, "result-broken-pipe.json");
    writeFileSync(
      noisyUpstream,
      `import { writeFileSync } from "node:fs";
const outPath = process.argv[2];
let receivedSignals = [];
let cleanedUp = false;

const onTerm = (sig) => {
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
  receivedSignals.push(sig);
  // Matches upstream AutoDL-cli calling warn() -> process.stderr.write() inside onSignal!
  process.stderr.write("收到中断信号，正在安全收尾…\\n");
  writeFileSync(outPath, JSON.stringify({ receivedSignals, cleanedUp }));
  setTimeout(() => {
    process.stderr.write("实例已关机，计费已停止\\n");
    cleanedUp = true;
    writeFileSync(outPath, JSON.stringify({ receivedSignals, cleanedUp }));
    process.exit(0);
  }, 150);
};
const onSigint = () => onTerm("SIGINT");
const onSigterm = () => onTerm("SIGTERM");
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);

process.stdout.write("READY\\n");
// Emit ongoing logs on stderr like run streaming remote output.
setInterval(() => {
  process.stderr.write("epoch progress...\\n");
}, 30);
`,
    );

    const brokenPipeWrapper = spawn(
      process.execPath,
      [wrapperDriver, noisyUpstream, noisyOut],
      { detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise((resolveReady, rejectReady) => {
      let buf = "";
      brokenPipeWrapper.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("READY")) resolveReady();
      });
      brokenPipeWrapper.on("error", rejectReady);
      brokenPipeWrapper.on("close", (c) => rejectReady(new Error(`Exited early: ${c}`)));
    });

    // Destroy BOTH parent reader pipes (simulating terminal closed / agent host died mid-stream)
    // WITHOUT even sending a signal manually — wrapper must detect EPIPE, send 1 SIGTERM, drain
    // child stderr so child never hits EPIPE/EIO, and wait for graceful exit 0!
    brokenPipeWrapper.stdout.destroy();
    brokenPipeWrapper.stderr.destroy();

    const bpExitCode = await new Promise((resolveExit) => {
      brokenPipeWrapper.on("close", (code) => resolveExit(code));
    });
    const bpData = JSON.parse(readFileSync(noisyOut, "utf8"));
    assert.equal(bpExitCode, 0);
    assert.deepEqual(bpData.receivedSignals, ["SIGTERM"]);
    assert.equal(bpData.cleanedUp, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Fail-Closed Policy Loading Tests (M3)
// ============================================================================

test("5. loadPolicy fails closed on bad types, out-of-range values, empty allowedGpus, unknown keys, symlinks; clamps defaultTtl", () => {
  const fakeHome = makeTempDir("autodl-policy-");
  const dir = join(fakeHome, ".config", "autodl-safe");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "policy.json");

  try {
    const invalidConfigs = [
      { allowRelease: "false" },
      { allowGitTokenForwarding: 1 },
      { maxGpus: 99 },
      { maxGpus: 0 },
      { maxGpus: "2" },
      { maxTtl: "999h" },
      { maxTtl: 3600 },
      { maxDiskGb: 501 },
      { maxDiskGb: -1 },
      { minBalanceYuan: 0 },
      { minBalanceYuan: "5" },
      { allowedGpus: [] },
      { allowedGpus: ["4090", ""] },
      { allowedGpus: "4090" },
      { unknownKey: true },
      { allowCustomBaseUrl: true, customBaseUrl: "https://evil.example" },
      { maxTtl: "2h", defaultTtl: "3h" },
      ["not", "an", "object"],
    ];

    for (const cfg of invalidConfigs) {
      writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });
      chmodSync(file, 0o600);
      assert.throws(
        () => loadPolicy(fakeHome),
        PolicyError,
        `Expected PolicyError for invalid config: ${JSON.stringify(cfg)}`,
      );
    }

    // World-writable policy file is rejected.
    writeFileSync(file, JSON.stringify({ maxGpus: 2 }), { mode: 0o666 });
    chmodSync(file, 0o666);
    assert.throws(() => loadPolicy(fakeHome), PolicyError);

    // Symlink policy file is rejected.
    rmSync(file, { force: true });
    const target = join(fakeHome, "real-policy.json");
    writeFileSync(target, JSON.stringify({ maxGpus: 2 }), { mode: 0o600 });
    symlinkSync(target, file);
    assert.throws(() => loadPolicy(fakeHome), PolicyError);
    rmSync(file, { force: true });

    // Symlink parent config directory (`~/.config/autodl-safe`) is rejected.
    const symlinkHome = makeTempDir("autodl-policy-symdir-");
    try {
      const attackerDir = join(symlinkHome, "attacker");
      mkdirSync(attackerDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(attackerDir, "policy.json"), JSON.stringify({ maxGpus: 4 }), { mode: 0o600 });
      mkdirSync(join(symlinkHome, ".config"), { recursive: true, mode: 0o700 });
      symlinkSync(attackerDir, join(symlinkHome, ".config", "autodl-safe"));
      assert.throws(() => loadPolicy(symlinkHome), PolicyError);
    } finally {
      rmSync(symlinkHome, { recursive: true, force: true });
    }

    // L-3: A user-owned, 0700 `~/.config` symlink (dotfile manager) IS allowed when autodl-safe/policy.json are regular.
    const dotfileHome = makeTempDir("autodl-dotfile-home-");
    try {
      const realCfg = join(dotfileHome, "dotfiles-config");
      mkdirSync(join(realCfg, "autodl-safe"), { recursive: true, mode: 0o700 });
      chmodSync(realCfg, 0o700);
      symlinkSync(realCfg, join(dotfileHome, ".config"));
      // Even with no policy.json, loadPolicy succeeds cleanly!
      assert.deepEqual(loadPolicy(dotfileHome), DEFAULT_POLICY);
      // Group/world-writable `~/.config` symlink target is still rejected!
      chmodSync(realCfg, 0o777);
      assert.throws(() => loadPolicy(dotfileHome), PolicyError);
      chmodSync(realCfg, 0o700);
    } finally {
      rmSync(dotfileHome, { recursive: true, force: true });
    }

    // Lowering maxTtl without setting defaultTtl clamps defaultTtl so auto-injection stays valid!
    writeFileSync(file, JSON.stringify({ maxTtl: "1h" }), { mode: 0o600 });
    const clamped = loadPolicy(fakeHome);
    assert.equal(clamped.maxTtl, "1h");
    assert.equal(clamped.defaultTtl, "1h");

    // Verify `create` injects `--ttl=1h` (does NOT fail by injecting `2h` > `1h`).
    const created = evaluatePolicy(["create", "--gpu", "4090", "--confirm-billing"], clamped);
    assert.ok(created.injected.includes("--ttl=1h"));
    assert.throws(
      () => evaluatePolicy(["create", "--gpu", "4090", "--ttl", "2h", "--confirm-billing"], clamped),
      PolicyError,
    );

    // Valid overrides load cleanly.
    writeFileSync(
      file,
      JSON.stringify({
        defaultTtl: "3h",
        maxTtl: "8h",
        maxGpus: 2,
        maxDiskGb: 200,
        minBalanceYuan: 10,
        allowedGpus: ["4090", "4090D"],
        allowRelease: false,
      }),
      { mode: 0o600 },
    );
    const valid = loadPolicy(fakeHome);
    assert.equal(valid.defaultTtl, "3h");
    assert.equal(valid.maxTtl, "8h");
    assert.equal(valid.maxGpus, 2);
    assert.equal(valid.maxDiskGb, 200);
    assert.equal(valid.minBalanceYuan, 10);
    assert.deepEqual(valid.allowedGpus, ["4090", "4090d"]);
    assert.equal(valid.allowRelease, false);

    // allowRelease=false blocks even fully confirmed rm.
    assert.throws(
      () =>
        evaluatePolicy(
          ["rm", "pro-1", "--confirm-downloaded", "--confirm-no-reuse", "--yes"],
          valid,
        ),
      PolicyError,
    );
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Auth & Keychain Hardening Tests (M6 & Low — never touches real Keychain!)
// ============================================================================

test("6. Atomic 0600 token storage, symlink & loose-permission refusal, upstream config.json 0600 check, Keychain precedence & shadowing", () => {
  const fakeHome = makeTempDir("autodl-auth-");
  try {
    // 6A. Atomic 0600 write & no leftover temp files.
    const file = writeFileToken("tok_1234567890_secret", fakeHome);
    const st = statSync(file);
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(readFileToken(fakeHome), "tok_1234567890_secret");
    assert.equal(redactToken("tok_1234567890_secret"), "tok_…cret");
    const leftoverTmp = readdirSync(dirname(file)).filter((n) => n.startsWith(".token.tmp."));
    assert.deepEqual(leftoverTmp, []);

    // 6B. Loose permissions on token file are refused.
    chmodSync(file, 0o644);
    assert.throws(() => readFileToken(fakeHome), /权限过宽/);
    chmodSync(file, 0o600);

    // 6C. Symlink token file is refused on read AND write.
    const decoy = join(fakeHome, "decoy-token");
    writeFileSync(decoy, "decoy_tok\n", { mode: 0o600 });
    rmSync(file);
    symlinkSync(decoy, file);
    assert.throws(() => readFileToken(fakeHome), /符号链接/);
    assert.throws(() => writeFileToken("new_tok", fakeHome), /符号链接/);
    rmSync(file);

    // 6D. Upstream config.json fallback enforces 0600 and refuses symlinks.
    const upstreamDir = join(fakeHome, ".config", "autodl-cli");
    mkdirSync(upstreamDir, { recursive: true, mode: 0o700 });
    const upstreamCfg = join(upstreamDir, "config.json");
    writeFileSync(upstreamCfg, JSON.stringify({ token: "upstream_tok_999" }), { mode: 0o644 });
    chmodSync(upstreamCfg, 0o644);
    assert.throws(() => readUpstreamConfigToken(fakeHome), /权限过宽/);
    assert.throws(
      () => resolveStoredToken({ env: {}, home: fakeHome, useKeychain: false }),
      /权限过宽/,
    );

    chmodSync(upstreamCfg, 0o600);
    assert.equal(readUpstreamConfigToken(fakeHome), "upstream_tok_999");

    // Symlink upstream config.json is refused.
    const decoyCfg = join(fakeHome, "decoy-cfg.json");
    writeFileSync(decoyCfg, JSON.stringify({ token: "x" }), { mode: 0o600 });
    rmSync(upstreamCfg);
    symlinkSync(decoyCfg, upstreamCfg);
    assert.throws(() => readUpstreamConfigToken(fakeHome), /符号链接/);
    rmSync(upstreamCfg);
    writeFileSync(upstreamCfg, JSON.stringify({ token: "upstream_tok_999" }), { mode: 0o600 });

    // 6E. Precedence: env > keychain > file > upstream config.json (using stub keychainReader!).
    writeFileToken("file_tok_111", fakeHome);
    const fromEnv = resolveStoredToken({
      env: { AUTODL_TOKEN: "env_tok_000" },
      home: fakeHome,
      useKeychain: true,
      keychainReader: () => "kc_tok_222",
    });
    assert.equal(fromEnv?.source, "env");
    assert.equal(fromEnv?.token, "env_tok_000");

    const fromKeychain = resolveStoredToken({
      env: {},
      home: fakeHome,
      useKeychain: true,
      keychainReader: () => "kc_tok_222",
    });
    assert.equal(fromKeychain?.source, "keychain");
    assert.equal(fromKeychain?.token, "kc_tok_222");

    const fromFile = resolveStoredToken({
      env: {},
      home: fakeHome,
      useKeychain: true,
      keychainReader: () => null,
    });
    assert.equal(fromFile?.source, "file");
    assert.equal(fromFile?.token, "file_tok_111");

    assert.equal(deleteFileToken(fakeHome), true);
    const fromUpstream = resolveStoredToken({
      env: {},
      home: fakeHome,
      useKeychain: false,
    });
    assert.equal(fromUpstream?.source, "autodl-cli-config");
    assert.equal(fromUpstream?.token, "upstream_tok_999");

    // 6F. macOS `auth set --file` Keychain shadowing detection (M6).
    assert.equal(
      checkFileTokenShadowed({ platform: "darwin", keychainReader: () => "kc_tok" }),
      true,
    );
    assert.equal(
      checkFileTokenShadowed({ platform: "darwin", keychainReader: () => null }),
      false,
    );
    assert.equal(
      checkFileTokenShadowed({ platform: "linux", keychainReader: () => "kc_tok" }),
      false,
    );

    // 6G. writeKeychainToken uses absolute /usr/bin/security and verifies read-back (stubbed, no real Keychain!).
    let storedValue = null;
    const calls = [];
    const stubExec = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      assert.equal(bin, SECURITY_BIN);
      if (args[0] === "-i") {
        const match = /-X ([0-9a-f]+)/.exec(opts.input);
        assert.ok(match, "Expected hex secret via stdin");
        storedValue = Buffer.from(match[1], "hex").toString("utf8");
        return "";
      }
      if (args[0] === "find-generic-password") {
        return `${storedValue ?? ""}\n`;
      }
      throw new Error(`Unexpected security call: ${args.join(" ")}`);
    };

    writeKeychainToken("my_secret_tok_abc", { execFileSyncImpl: stubExec, platform: "darwin" });
    assert.equal(storedValue, "my_secret_tok_abc");
    assert.equal(calls.length, 2); // write + read-back verification

    // Read-back mismatch MUST throw.
    const corruptStubExec = (bin, args) => {
      assert.equal(bin, SECURITY_BIN);
      if (args[0] === "-i") return "";
      if (args[0] === "find-generic-password") return "wrong_value\n";
      return "";
    };
    assert.throws(
      () =>
        writeKeychainToken("my_secret_tok_abc", {
          execFileSyncImpl: corruptStubExec,
          platform: "darwin",
        }),
      /回读校验失败/,
    );

    // 6H (L-4). Keychain exit status 44 (errSecItemNotFound) is treated as absent,
    // while any other error (e.g. locked Keychain / denied access = status 36) MUST throw
    // instead of silently falling back to another account's file token.
    const notFoundExec = () => {
      throw Object.assign(new Error("item not found"), { status: KEYCHAIN_ERR_ITEM_NOT_FOUND });
    };
    const lockedExec = () => {
      throw Object.assign(new Error("keychain locked"), { status: 36 });
    };
    assert.equal(readKeychainToken({ execFileSyncImpl: notFoundExec, platform: "darwin" }), null);
    assert.equal(deleteKeychainToken({ execFileSyncImpl: notFoundExec, platform: "darwin" }), false);
    assert.throws(
      () => readKeychainToken({ execFileSyncImpl: lockedExec, platform: "darwin" }),
      /Keychain 失败/,
    );
    assert.throws(
      () => deleteKeychainToken({ execFileSyncImpl: lockedExec, platform: "darwin" }),
      /删除 macOS Keychain 条目失败/,
    );
    writeFileToken("fallback_other_acct", fakeHome);
    assert.throws(
      () =>
        resolveStoredToken({
          env: {},
          home: fakeHome,
          useKeychain: true,
          keychainReader: () => readKeychainToken({ execFileSyncImpl: lockedExec, platform: "darwin" }),
        }),
      /Keychain 失败/,
    );

    // Low 2 regression: `auth set --file --json` preserves `warning` even when Keychain inspection
    // threw (so `shadowedByKeychain` is false).
    const lockedPayload = buildAuthSetPayload({
      storage: "file",
      location: "/tmp/token",
      token: "autodl_secret_1234567890",
      shadowedByKeychain: false,
      warning: "警告：无法检查 macOS Keychain 状态",
    });
    assert.equal(lockedPayload.saved, true);
    assert.equal(lockedPayload.shadowedByKeychain, undefined);
    assert.equal(lockedPayload.warning, "警告：无法检查 macOS Keychain 状态");

    const shadowedPayload = buildAuthSetPayload({
      storage: "file",
      location: "/tmp/token",
      token: "autodl_secret_1234567890",
      shadowedByKeychain: true,
      warning: "警告：Keychain 已存在 Token",
    });
    assert.equal(shadowedPayload.shadowedByKeychain, true);
    assert.equal(shadowedPayload.warning, "警告：Keychain 已存在 Token");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("7. install-skill.sh protects foreign symlinks unless --force and docs have no zsh-incompatible $CLI", {
  skip: process.platform === "win32",
}, () => {
  const fakeHome = makeTempDir("autodl-install-");
  const otherRepo = makeTempDir("autodl-other-repo-");
  const scriptPath = join(SKILL_ROOT, "scripts", "install-skill.sh");
  const claudeDest = join(fakeHome, ".claude", "skills", "autodl");

  try {
    // Pre-populate a symlink pointing to a different repository.
    mkdirSync(dirname(claudeDest), { recursive: true });
    symlinkSync(otherRepo, claudeDest);

    // Without --force: must skip and preserve foreign symlink.
    const skipRes = spawnSync("bash", [scriptPath, "--claude"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: fakeHome },
    });
    assert.equal(skipRes.status, 0, skipRes.stderr);
    assert.equal(readlinkSync(claudeDest), otherRepo);
    assert.match(skipRes.stderr, /跳过/);

    // With --force: replaces symlink cleanly.
    const forceRes = spawnSync("bash", [scriptPath, "--claude", "--force"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: fakeHome },
    });
    assert.equal(forceRes.status, 0, forceRes.stderr);
    assert.equal(readlinkSync(claudeDest), SKILL_ROOT);

    // Re-running without --force when already pointing to SKILL_ROOT succeeds cleanly.
    const sameRes = spawnSync("bash", [scriptPath, "--claude"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: fakeHome },
    });
    assert.equal(sameRes.status, 0, sameRes.stderr);
    assert.equal(readlinkSync(claudeDest), SKILL_ROOT);

    // L-8: Passing `--force` alone (without --agy/--codex/--claude) still defaults to linking AGY + Codex.
    const forceDefaultHome = makeTempDir("autodl-install-default-");
    try {
      const res = spawnSync("bash", [scriptPath, "--force"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: forceDefaultHome },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(readlinkSync(join(forceDefaultHome, ".gemini", "config", "skills", "autodl")), SKILL_ROOT);
      assert.equal(readlinkSync(join(forceDefaultHome, ".codex", "skills", "autodl")), SKILL_ROOT);
    } finally {
      rmSync(forceDefaultHome, { recursive: true, force: true });
    }

    // Verify no zsh-incompatible `$CLI` command invocations remain in docs.
    for (const docPath of [
      join(SKILL_ROOT, "SKILL.md"),
      join(SKILL_ROOT, "references", "workflows.md"),
      join(SKILL_ROOT, "references", "commands.md"),
    ]) {
      const text = readFileSync(docPath, "utf8");
      assert.doesNotMatch(text, /^\s*\$CLI\b/m, `Found zsh-incompatible $CLI invocation in ${docPath}`);
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(otherRepo, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. `retry-create` Schema, Commander Differential, Retry Loop, Wait & Cleanup
// ============================================================================

function makeSilentStream() {
  const emitter = new EventEmitter();
  emitter.chunks = [];
  emitter.destroyed = false;
  emitter.writableEnded = false;
  emitter.write = (chunk) => {
    emitter.chunks.push(String(chunk));
    return true;
  };
  return emitter;
}

function makeNoStockRes(gpu = "4090D") {
  return {
    exitCode: EXIT_CODE.NO_STOCK,
    stdout: JSON.stringify({
      ok: false,
      error: { code: "NO_STOCK", message: `${gpu} 暂无余量`, hint: "请稍后重试" },
    }),
    stderr: "",
    signal: null,
  };
}

function makeCreateSuccessRes(uuid, gpuSpec = "4090D", extra = {}) {
  return {
    exitCode: EXIT_CODE.OK,
    stdout: JSON.stringify({
      ok: true,
      data: {
        uuid,
        gpuSpec,
        gpuNum: 1,
        imageUuid: "base-image-l2t43iu6uk",
        cudaFrom: 118,
        regions: [],
        ttlSeconds: 7200,
        status: "creating",
        ...extra,
      },
    }),
    stderr: "",
    signal: null,
  };
}

function makeLsRes(instances) {
  return {
    exitCode: EXIT_CODE.OK,
    stdout: JSON.stringify({ ok: true, data: instances }),
    stderr: "",
    signal: null,
  };
}

function makeStopRes(uuid, { stopped = true, status = "shutdown", exitCode = 0 } = {}) {
  return {
    exitCode,
    stdout: JSON.stringify({ ok: true, data: { uuid, stopped, status } }),
    stderr: "",
    signal: null,
  };
}

test("8A. retry-create enforces strict schema, bounds, offline GPU catalog validation/dedupe, up-front policy, pure help, and Commander v14 parity", async () => {
  // 8A-0. Medium 4: Verify 1-to-1 parity between offline PRO_GPU_SPECS/resolveKnownGpuSpec
  // and bundled `@minato-aqukin/autodl-cli@0.3.1` exports (`GPU_SPECS`, `resolveGpuSpec`).
  const upstreamSdk = await import("@minato-aqukin/autodl-cli");
  assert.equal(PRO_GPU_SPECS.length, upstreamSdk.GPU_SPECS.length);
  for (let i = 0; i < upstreamSdk.GPU_SPECS.length; i++) {
    const up = upstreamSdk.GPU_SPECS[i];
    const local = PRO_GPU_SPECS[i];
    assert.equal(local.id, up.id);
    assert.equal(local.displayName, up.displayName);
    assert.deepEqual([...local.aliases], [...up.aliases]);
    for (const probe of [up.id, up.id.toUpperCase(), up.displayName, ...up.aliases]) {
      assert.equal(resolveKnownGpuSpec(probe)?.id, upstreamSdk.resolveGpuSpec(probe)?.id);
    }
  }
  for (const badSpec of ["409O", "4090D，4090", "rtx9999", "", "   "]) {
    assert.equal(resolveKnownGpuSpec(badSpec), undefined);
    assert.equal(upstreamSdk.resolveGpuSpec(badSpec), undefined);
  }

  // 8A-1. Hard bounds & GUARD_BLOCKED (exit 5)
  const guardBlockedCases = [
    ["retry-create", "--gpu", "4090D", "--interval", "5s", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--interval", "9s", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--interval", "6m", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--interval", "301s", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--max-wait", "5s", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--max-wait", "9s", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--max-wait", "31m", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--max-wait", "1801s", "--confirm-billing"],
    // Missing --confirm-billing
    ["retry-create", "--gpu", "4090D"],
    ["retry-create", "--gpu-candidates", "4090D,4090"],
    // Policy limits violated
    ["retry-create", "--gpu", "4090D", "--ttl", "8h", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--num", "2", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--disk", "200", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--min-balance", "1", "--confirm-billing"],
    // Blocked global flags, unknown/duplicate/bundled/dash-prefixed/mixed-help
    ["retry-create", "--gpu", "4090D", "--token", "secret", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--base-url", "https://evil.example", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--no-sweep", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--unknown-flag", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--gpu", "4090", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--interval", "15s", "--interval", "20s", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--max-wait", "10m", "--max-wait", "5m", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--confirm-billing", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "-vh", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--name", "--ttl=24h", "--confirm-billing"],
    ["retry-create", "--gpu-candidates", "4090D,-bad", "--confirm-billing"],
    ["retry-create", "--help", "--json"],
    ["retry-create", "--gpu", "4090D", "--help"],
    ["--token", "secret", "retry-create", "--help"],
    ["retry-create", "--help", "--"],
  ];

  for (const args of guardBlockedCases) {
    assert.throws(
      () => evaluatePolicy(args, DEFAULT_POLICY),
      (err) => err instanceof PolicyError && err.exitCode === EXIT_CODE.GUARD_BLOCKED,
      `Expected GUARD_BLOCKED (5) for ${JSON.stringify(args)}`,
    );
  }

  // 8A-2. Usage errors (exit 2): GPU XOR, empty CSV segments, unknown specs/typos, full-width commas,
  // >7 candidates, positional args, bad duration
  const usageErrorCases = [
    ["retry-create", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--gpu-candidates", "4090D,4090", "--confirm-billing"],
    ["retry-create", "--gpu", "409O", "--confirm-billing"],
    ["retry-create", "--gpu-candidates", "4090D,409O,4090", "--confirm-billing"],
    ["retry-create", "--gpu-candidates", "4090D，4090", "--confirm-billing"],
    ["retry-create", "--gpu-candidates", "4090,,3090", "--confirm-billing"],
    ["retry-create", "--gpu-candidates", ",4090", "--confirm-billing"],
    ["retry-create", "--gpu-candidates", "4090,", "--confirm-billing"],
    ["retry-create", "--gpu-candidates", "4090, ,3090", "--confirm-billing"],
    [
      "retry-create",
      "--gpu-candidates",
      "4090D,4090,3090,4080,5090,pro6000,h800,extra",
      "--confirm-billing",
    ],
    ["retry-create", "--gpu", "4090D", "--confirm-billing", "extra-positional"],
    ["retry-create", "--gpu", "4090D", "--interval", "notaduration", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--max-wait", "0s", "--confirm-billing"],
    ["retry-create", "--gpu", "4090D", "--confirm-billing", "--"],
  ];

  for (const args of usageErrorCases) {
    assert.throws(
      () => evaluatePolicy(args, DEFAULT_POLICY),
      (err) => err instanceof PolicyError && err.exitCode === EXIT_CODE.USAGE,
      `Expected USAGE (2) for ${JSON.stringify(args)}`,
    );
  }

  // Full-width comma error includes actionable half-width comma hint.
  assert.throws(
    () => evaluatePolicy(["retry-create", "--gpu-candidates", "4090D，4090", "--confirm-billing"], DEFAULT_POLICY),
    (err) => err instanceof PolicyError && err.exitCode === EXIT_CODE.USAGE && /半角逗号/.test(err.hint ?? ""),
  );

  // Canonical alias deduplication: `4090,v-48g,4090-48g` collapses to 1 candidate (`v-48g`)!
  const aliasDedupe = evaluatePolicy(
    ["retry-create", "--gpu-candidates", "4090,v-48g,4090-48g,4090D,4090d", "--confirm-billing"],
    DEFAULT_POLICY,
  );
  assert.deepEqual(
    aliasDedupe.retryPlan.candidates.map((c) => ({ gpu: c.gpu, specId: c.specId })),
    [
      { gpu: "4090", specId: "v-48g" },
      { gpu: "4090D", specId: "4090D" },
    ],
  );

  // 8A-3. Up-front `policy.allowedGpus` validation catches disallowed candidate BEFORE any attempt,
  // and matches aliases canonically (`allowedGpus: ["4090"]` accepts `v-48g` while blocking `3090`).
  const restrictedPolicy = { ...DEFAULT_POLICY, allowedGpus: ["4090d", "4090"] };
  assert.throws(
    () =>
      evaluatePolicy(
        ["retry-create", "--gpu-candidates", "4090D,4090,3090", "--confirm-billing"],
        restrictedPolicy,
      ),
    (err) => err instanceof PolicyError && err.exitCode === EXIT_CODE.GUARD_BLOCKED,
  );
  assert.equal(
    evaluatePolicy(["retry-create", "--gpu", "v-48g", "--confirm-billing"], restrictedPolicy)
      .retryPlan.candidates[0].specId,
    "v-48g",
  );

  // 8A-4. Boundary durations (10s / 5m / 30m) and deduplication preserving order
  const boundaryDecision = evaluatePolicy(
    [
      "--lang",
      "en",
      "retry-create",
      "--gpu-candidates",
      " 4090D , 4090 , 4090d , 3090 ",
      "--interval",
      "10s",
      "--max-wait",
      "30m",
      "--region",
      "westDC3",
      "--region=beijingDC2",
      "--disk",
      "50",
      "--cuda",
      "12.1",
      "--name",
      "train-job",
      "--start-command",
      "export FOO=1 && echo ok",
      "--no-stock-check",
      "--wait",
      "--confirm-billing",
      "--json",
    ],
    DEFAULT_POLICY,
  );
  assert.equal(boundaryDecision.commandKey, "retry-create");
  assert.equal(boundaryDecision.builtin, true);
  assert.equal(boundaryDecision.isHelp, false);
  assert.equal(boundaryDecision.requiresToken, true);
  assert.equal(boundaryDecision.wantsJson, true);
  assert.equal(boundaryDecision.retryPlan.wait, true);
  assert.equal(boundaryDecision.retryPlan.intervalMs, 10_000);
  assert.equal(boundaryDecision.retryPlan.maxWaitMs, 1_800_000);
  assert.deepEqual(
    boundaryDecision.retryPlan.candidates.map((c) => c.gpu),
    ["4090D", "4090", "3090"],
  );

  // Exact ceiling --interval 5m and exact floor --max-wait 10s also accepted.
  const ceilingDecision = evaluatePolicy(
    ["retry-create", "--gpu", "4090D", "--interval", "5m", "--max-wait", "10s", "--confirm-billing"],
    DEFAULT_POLICY,
  );
  assert.equal(ceilingDecision.retryPlan.intervalMs, 300_000);
  assert.equal(ceilingDecision.retryPlan.maxWaitMs, 10_000);

  // 8A-5. Differential check: reconstructed per-candidate `create` forwardArgs parse 1-to-1
  // with REAL bundled Commander v14 (with --json ALWAYS present and --wait ALWAYS omitted).
  const parsedCandidates = parseWithRealUpstreamCommander(
    boundaryDecision.retryPlan.candidates.map((c) => c.forwardArgs),
  );
  const expectedGpus = ["4090D", "4090", "3090"];
  for (let i = 0; i < expectedGpus.length; i++) {
    const parsed = parsedCandidates[i];
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.captured.cmdName, "create");
    assert.equal(parsed.captured.rootOpts.json, true);
    assert.equal(parsed.captured.rootOpts.lang, "en");
    assert.equal(parsed.captured.rootOpts.token, undefined);
    assert.equal(parsed.captured.rootOpts.baseUrl, undefined);
    assert.equal(parsed.captured.opts.gpu, expectedGpus[i]);
    assert.equal(parsed.captured.opts.wait, false);
    assert.equal(parsed.captured.opts.stockCheck, false);
    assert.equal(parsed.captured.opts.ttl, "2h");
    assert.equal(parsed.captured.opts.minBalance, "5");
    assert.equal(parsed.captured.opts.disk, "50");
    assert.equal(parsed.captured.opts.cuda, "12.1");
    assert.equal(parsed.captured.opts.name, "train-job");
    assert.equal(parsed.captured.opts.startCommand, "export FOO=1 && echo ok");
    assert.deepEqual(parsed.captured.opts.region, ["westDC3", "beijingDC2"]);
    assert.deepEqual(parsed.captured.args, []);
  }

  // 8A-6. Pure `retry-create --help` / `-h` requires no token and CLI exits 0 cleanly.
  const helpDecision = evaluatePolicy(["retry-create", "--help"], DEFAULT_POLICY);
  assert.equal(helpDecision.isHelp, true);
  assert.equal(helpDecision.requiresToken, false);
  assert.equal(evaluatePolicy(["retry-create", "-h"], DEFAULT_POLICY).isHelp, true);

  const cliHelp = spawnSync(process.execPath, [CLI_PATH, "retry-create", "--help"], {
    encoding: "utf8",
  });
  assert.equal(cliHelp.status, 0, cliHelp.stderr);
  assert.match(cliHelp.stdout, /retry-create/);
  assert.match(cliHelp.stdout, /--gpu-candidates/);
  assert.match(cliHelp.stdout, /NO_STOCK/);

  // CLI policy rejections exit with exact codes & JSON envelopes without touching token/network.
  const cliBadInterval = spawnSync(
    process.execPath,
    [CLI_PATH, "retry-create", "--gpu", "4090D", "--interval", "5s", "--confirm-billing", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(cliBadInterval.status, EXIT_CODE.GUARD_BLOCKED);
  assert.equal(JSON.parse(cliBadInterval.stdout).error.code, "GUARD_BLOCKED");

  const cliBadMaxWait = spawnSync(
    process.execPath,
    [CLI_PATH, "retry-create", "--gpu", "4090D", "--max-wait", "31m", "--confirm-billing", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(cliBadMaxWait.status, EXIT_CODE.GUARD_BLOCKED);
  assert.equal(JSON.parse(cliBadMaxWait.stdout).error.code, "GUARD_BLOCKED");

  const cliMissingGpu = spawnSync(
    process.execPath,
    [CLI_PATH, "retry-create", "--confirm-billing", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(cliMissingGpu.status, EXIT_CODE.USAGE);
  assert.equal(JSON.parse(cliMissingGpu.stdout).error.code, "USAGE");
});

test("8B. Retry loop handles single-GPU jittered backoff, multi-candidate rounds, and --max-wait exhaustion", async () => {
  // Verify jitter bounds directly at 0, 0.5, 1.0
  assert.equal(computeJitteredIntervalMs(15_000, () => 0), 12_000);
  assert.equal(computeJitteredIntervalMs(15_000, () => 0.5), 15_000);
  assert.equal(computeJitteredIntervalMs(15_000, () => 1), 18_000);

  // 8B-1. Single GPU: NO_STOCK -> NO_STOCK -> Success
  {
    const decision = evaluatePolicy(
      ["retry-create", "--gpu", "4090D", "--interval", "15s", "--max-wait", "2m", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    let clock = 1_000_000;
    const sleeps = [];
    const calls = [];
    const randSeq = [0.25, 0.9]; // 0.9x = 13500ms, 1.16x = 17400ms
    let randIdx = 0;
    const stdout = makeSilentStream();
    const stderr = makeSilentStream();

    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      now: () => clock,
      random: () => randSeq[randIdx++] ?? 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        return true;
      },
      runCommand: async (args) => {
        calls.push(args);
        clock += 500;
        if (calls.length < 3) return makeNoStockRes("4090D");
        return makeCreateSuccessRes("pro-win-1", "4090D");
      },
      stdout,
      stderr,
      installSignalHandlers: false,
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, EXIT_CODE.OK);
    assert.equal(calls.length, 3);
    assert.equal(sleeps.length, 2);
    for (const s of sleeps) {
      assert.ok(s >= 12_000 && s <= 18_000, `Jittered sleep ${s}ms out of [12000, 18000]`);
    }
    assert.deepEqual(sleeps, [13_500, 17_400]);
    assert.equal(result.data.uuid, "pro-win-1");
    assert.equal(result.data.status, "creating");
    assert.deepEqual(result.data.retry, {
      attempts: 3,
      elapsedMs: 13_500 + 17_400 + 1_500,
      candidates: ["4090D"],
      selectedGpu: "4090D",
    });
    // Wrapper stdout stays untouched during attempts (only progress on stderr).
    assert.deepEqual(stdout.chunks, []);
    assert.ok(stderr.chunks.length > 0);
  }

  // 8B-2. Multi-candidate round 1 fallback: 4090D (NO_STOCK) -> 4090 (Success); 3090 never attempted!
  {
    const decision = evaluatePolicy(
      ["retry-create", "--gpu-candidates", "4090D,4090,3090", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    let clock = 0;
    const sleeps = [];
    const seenGpus = [];

    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        return true;
      },
      runCommand: async (args) => {
        const gpuArg = args.find((a) => a.startsWith("--gpu="))?.slice(6);
        seenGpus.push(gpuArg);
        clock += 200;
        if (gpuArg === "4090D") return makeNoStockRes("4090D");
        return makeCreateSuccessRes("pro-win-4090", "v-48g");
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(seenGpus, ["4090D", "4090"]);
    assert.deepEqual(sleeps, [1_000]); // polite 1s gap between candidates
    assert.equal(result.data.uuid, "pro-win-4090");
    assert.equal(result.data.retry.selectedGpu, "4090");
    assert.equal(result.data.retry.attempts, 2);
  }

  // 8B-3. Multi-candidate round 2 fallback: succeeds on 3090 in round 2
  {
    const decision = evaluatePolicy(
      ["retry-create", "--gpu-candidates", "4090D,4090,3090", "--interval", "15s", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    let clock = 0;
    const sleeps = [];
    const seenGpus = [];

    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      now: () => clock,
      random: () => 0.5, // exact 15_000ms
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        return true;
      },
      runCommand: async (args) => {
        const gpuArg = args.find((a) => a.startsWith("--gpu="))?.slice(6);
        seenGpus.push(gpuArg);
        clock += 100;
        if (seenGpus.length === 6) return makeCreateSuccessRes("pro-win-3090", "v-48g-350w");
        return makeNoStockRes(gpuArg);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(seenGpus, ["4090D", "4090", "3090", "4090D", "4090", "3090"]);
    assert.deepEqual(sleeps, [1_000, 1_000, 15_000, 1_000, 1_000]);
    assert.equal(result.data.retry.selectedGpu, "3090");
    assert.equal(result.data.retry.attempts, 6);
  }

  // 8B-4. --max-wait expiration exits with code 6 (NO_STOCK) and never sleeps past deadline
  {
    const decision = evaluatePolicy(
      [
        "retry-create",
        "--gpu-candidates",
        "4090D,4090",
        "--interval",
        "15s",
        "--max-wait",
        "25s",
        "--confirm-billing",
        "--json",
      ],
      DEFAULT_POLICY,
    );
    let clock = 0;
    const sleeps = [];

    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      now: () => clock,
      random: () => 0.5, // 15_000ms
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        return true;
      },
      runCommand: async (args) => {
        const gpuArg = args.find((a) => a.startsWith("--gpu="))?.slice(6);
        clock += 500;
        return makeNoStockRes(gpuArg);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_CODE.NO_STOCK);
    assert.equal(result.error.code, "NO_STOCK");
    assert.equal(result.error.details.attempts, 4); // 2 rounds of 2 candidates
    assert.deepEqual(result.error.details.triedGpus, ["4090D", "4090"]);
    assert.ok(result.error.details.elapsedMs <= 25_000);
    assert.match(result.error.hint, /ls --json/);
  }
});

test("8C. Non-idempotency safety: ANY non-NO_STOCK error aborts immediately with ls --json hint", async () => {
  const fatalCases = [
    {
      name: "TIMEOUT",
      res: {
        exitCode: EXIT_CODE.TIMEOUT,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "TIMEOUT", message: "请求超时", hint: "检查网络" },
        }),
        stderr: "",
        signal: null,
      },
      expectedCode: "TIMEOUT",
      expectedExit: EXIT_CODE.TIMEOUT,
    },
    {
      name: "NETWORK",
      res: {
        exitCode: EXIT_CODE.GENERIC,
        stdout: JSON.stringify({ ok: false, error: { code: "NETWORK", message: "连接断开" } }),
        stderr: "",
        signal: null,
      },
      expectedCode: "NETWORK",
      expectedExit: EXIT_CODE.GENERIC,
    },
    {
      name: "API_ERROR",
      res: {
        exitCode: EXIT_CODE.GENERIC,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "API_ERROR", message: "服务端 500", requestId: "req-42" },
        }),
        stderr: "",
        signal: null,
      },
      expectedCode: "API_ERROR",
      expectedExit: EXIT_CODE.GENERIC,
    },
    {
      name: "AUTH_INVALID",
      res: {
        exitCode: EXIT_CODE.AUTH,
        stdout: JSON.stringify({ ok: false, error: { code: "AUTH_INVALID", message: "Token 失效" } }),
        stderr: "",
        signal: null,
      },
      expectedCode: "AUTH_INVALID",
      expectedExit: EXIT_CODE.AUTH,
    },
    {
      name: "INSUFFICIENT_BALANCE",
      res: {
        exitCode: EXIT_CODE.GUARD_BLOCKED,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "INSUFFICIENT_BALANCE", message: "余额不足" },
        }),
        stderr: "",
        signal: null,
      },
      expectedCode: "INSUFFICIENT_BALANCE",
      expectedExit: EXIT_CODE.GUARD_BLOCKED,
    },
    {
      name: "GUARD_BLOCKED",
      res: {
        exitCode: EXIT_CODE.GUARD_BLOCKED,
        stdout: JSON.stringify({ ok: false, error: { code: "GUARD_BLOCKED", message: "被拦截" } }),
        stderr: "",
        signal: null,
      },
      expectedCode: "GUARD_BLOCKED",
      expectedExit: EXIT_CODE.GUARD_BLOCKED,
    },
    {
      name: "malformed stdout",
      res: { exitCode: EXIT_CODE.NO_STOCK, stdout: "{not valid json", stderr: "", signal: null },
      expectedCode: "GENERIC",
      expectedExit: EXIT_CODE.GENERIC,
    },
    {
      name: "inconsistent exitCode with NO_STOCK code",
      res: {
        exitCode: 1,
        stdout: JSON.stringify({ ok: false, error: { code: "NO_STOCK", message: "bad exit" } }),
        stderr: "",
        signal: null,
      },
      expectedCode: "NO_STOCK",
      expectedExit: 1,
    },
    {
      name: "child killed by signal",
      res: { exitCode: 137, stdout: "", stderr: "", signal: "SIGKILL" },
      expectedCode: "GENERIC",
      expectedExit: EXIT_CODE.GENERIC,
    },
    {
      name: "exit 0 missing uuid",
      res: { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: "", signal: null },
      expectedCode: "GENERIC",
      expectedExit: EXIT_CODE.GENERIC,
    },
  ];

  const decision = evaluatePolicy(
    ["retry-create", "--gpu", "4090D", "--interval", "15s", "--max-wait", "5m", "--confirm-billing", "--json"],
    DEFAULT_POLICY,
  );

  for (const tc of fatalCases) {
    let clock = 0;
    let attemptCount = 0;
    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      childEnv: { AUTODL_TOKEN: "tok_super_secret_987654" },
      now: () => clock,
      random: () => 0.5,
      sleep: async (ms) => {
        clock += ms;
        return true;
      },
      runCommand: async () => {
        attemptCount++;
        clock += 200;
        if (attemptCount === 1) return makeNoStockRes("4090D");
        return tc.res;
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });

    assert.equal(attemptCount, 2, `${tc.name}: MUST stop immediately after non-NO_STOCK error`);
    assert.equal(result.ok, false, `${tc.name}: must fail`);
    assert.equal(result.error.code, tc.expectedCode, `${tc.name}: error code mismatch`);
    assert.equal(result.exitCode, tc.expectedExit, `${tc.name}: exit code mismatch`);
    assert.ok(
      result.error.hint.includes(NON_NO_STOCK_HINT),
      `${tc.name}: missing non-idempotency ls --json hint`,
    );
  }

  // Low 3: child stderr and spawnError are surfaced in details with tokens redacted.
  {
    const diagRes = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      childEnv: { AUTODL_TOKEN: "tok_super_secret_987654" },
      runCommand: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "fatal crash with Bearer abc123 and tok_super_secret_987654\nstack line 2",
        spawnError: "ENOENT spawn AUTODL_TOKEN=tok_super_secret_987654",
        signal: null,
      }),
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });
    assert.equal(diagRes.ok, false);
    assert.ok(diagRes.error.details.childStderr);
    assert.ok(diagRes.error.details.spawnError);
    assert.doesNotMatch(diagRes.error.details.childStderr, /tok_super_secret_987654|abc123/);
    assert.doesNotMatch(diagRes.error.details.spawnError, /tok_super_secret_987654/);
    assert.match(diagRes.error.details.childStderr, /\[REDACTED\]/);
  }
});

test("8D. Post-create --wait polls ls --json until running, fails on terminal status or timeout", async () => {
  const decision = evaluatePolicy(
    ["retry-create", "--gpu", "4090D", "--wait", "--confirm-billing", "--json"],
    DEFAULT_POLICY,
  );

  // 8D-1. creating -> starting -> running -> succeeds!
  {
    let clock = 0;
    let lsCalls = 0;
    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      now: () => clock,
      waitPollMs: 5_000,
      waitTimeoutMs: 60_000,
      sleep: async (ms) => {
        clock += ms;
        return true;
      },
      runCommand: async (args) => {
        clock += 200;
        if (args.includes("create")) return makeCreateSuccessRes("pro-boot-1", "4090D");
        assert.ok(args.includes("ls") && args.includes("--json"));
        lsCalls++;
        const status = lsCalls === 1 ? "creating" : lsCalls === 2 ? "starting" : "running";
        return makeLsRes([{ uuid: "pro-boot-1", status }]);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, EXIT_CODE.OK);
    assert.equal(result.data.uuid, "pro-boot-1");
    assert.equal(result.data.status, "running");
    assert.equal(lsCalls, 3);
  }

  // 8D-2. Terminal failure statuses ("failed" and "released") stop immediately with standardized `details.instanceUuid`
  for (const terminalStatus of ["failed", "released"]) {
    let clock = 0;
    let lsCalls = 0;
    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      now: () => clock,
      waitPollMs: 5_000,
      waitTimeoutMs: 60_000,
      sleep: async (ms) => {
        clock += ms;
        return true;
      },
      runCommand: async (args) => {
        clock += 100;
        if (args.includes("create")) return makeCreateSuccessRes("pro-dead-1", "4090D");
        lsCalls++;
        return makeLsRes([{ uuid: "pro-dead-1", status: terminalStatus }]);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_CODE.GENERIC);
    assert.equal(lsCalls, 1);
    assert.equal(result.error.details.instanceUuid, "pro-dead-1");
    assert.equal(result.error.details.uuid, undefined);
    assert.equal(result.error.details.status, terminalStatus);
    assert.match(result.error.message, /pro-dead-1/);
  }

  // 8D-3. Boot wait timeout returns TIMEOUT (7) with standardized `details.instanceUuid`
  {
    let clock = 0;
    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      now: () => clock,
      waitPollMs: 5_000,
      waitTimeoutMs: 12_000,
      sleep: async (ms) => {
        clock += ms;
        return true;
      },
      runCommand: async (args) => {
        clock += 500;
        if (args.includes("create")) return makeCreateSuccessRes("pro-slow-1", "4090D");
        return makeLsRes([{ uuid: "pro-slow-1", status: "creating" }]);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_CODE.TIMEOUT);
    assert.equal(result.error.code, "TIMEOUT");
    assert.equal(result.error.details.instanceUuid, "pro-slow-1");
    assert.equal(result.error.details.uuid, undefined);
  }
});

test("8E. Abort & EPIPE handling: cancels sleep cleanly and auto-stops newly created instances on in-flight/wait abort", async () => {
  const decisionNoWait = evaluatePolicy(
    ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
    DEFAULT_POLICY,
  );
  const decisionWithWait = evaluatePolicy(
    ["retry-create", "--gpu", "4090D", "--wait", "--confirm-billing", "--json"],
    DEFAULT_POLICY,
  );

  // 8E-1. Abort during sleep exits immediately with INTERRUPTED (130) and 0 extra attempts
  {
    const ac = new AbortController();
    let createCalls = 0;

    const result = await runRetryCreate(decisionNoWait.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      runCommand: async () => {
        createCalls++;
        return makeNoStockRes("4090D");
      },
      sleep: async (_ms, signal) => {
        ac.abort("SIGINT");
        return !signal?.aborted;
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });

    assert.equal(createCalls, 1);
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 130);
    assert.equal(result.error.code, "INTERRUPTED");
    assert.equal(result.error.details.abortedAfterCreate, false);
    assert.equal(result.error.details.attempts, 1);
  }

  // 8E-2. Abort while in-flight `create` returns a uuid -> polls `ls`, calls `stop <uuid>`, verifies `shutdown`!
  {
    const ac = new AbortController();
    const invoked = [];
    let stoppedYet = false;

    const result = await runRetryCreate(decisionNoWait.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      cleanupPollMs: 1,
      runCommand: async (args, ctx) => {
        invoked.push({ phase: ctx.phase, args });
        if (ctx.phase === "create") {
          ac.abort("SIGINT");
          return makeCreateSuccessRes("pro-orphan-1", "4090D");
        }
        if (ctx.phase === "cleanup-stop") {
          assert.ok(args.includes("stop") && args.includes("pro-orphan-1"));
          stoppedYet = true;
          return makeStopRes("pro-orphan-1", { stopped: true, status: "shutting_down" });
        }
        if (ctx.phase === "cleanup-ls") {
          return makeLsRes([{ uuid: "pro-orphan-1", status: stoppedYet ? "shutdown" : "running" }]);
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 130);
    assert.equal(result.error.code, "INTERRUPTED");
    assert.equal(result.error.details.abortedAfterCreate, true);
    assert.equal(result.error.details.instanceUuid, "pro-orphan-1");
    assert.deepEqual(result.error.details.cleanup, {
      stopAttempted: true,
      stopped: true,
      status: "shutdown",
    });
    assert.deepEqual(
      invoked.map((x) => x.phase),
      ["create", "cleanup-ls", "cleanup-stop", "cleanup-ls"],
    );
  }

  // 8E-3. Abort during post-create `--wait` -> waits through `creating`, stops on `running`, verifies `shutdown`!
  {
    const ac = new AbortController();
    const invoked = [];
    let cleanupLsCount = 0;
    let stoppedYet = false;

    const result = await runRetryCreate(decisionWithWait.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      waitPollMs: 5_000,
      cleanupPollMs: 1,
      sleep: async (_ms, signal) => {
        if (signal) {
          ac.abort("SIGTERM");
          return false;
        }
        return true;
      },
      runCommand: async (args, ctx) => {
        invoked.push({ phase: ctx.phase, args });
        if (ctx.phase === "create") return makeCreateSuccessRes("pro-wait-abort", "4090D");
        if (ctx.phase === "wait") return makeLsRes([{ uuid: "pro-wait-abort", status: "creating" }]);
        if (ctx.phase === "cleanup-stop") {
          assert.ok(args.includes("stop") && args.includes("pro-wait-abort"));
          stoppedYet = true;
          return makeStopRes("pro-wait-abort", { stopped: true, status: "shutdown" });
        }
        if (ctx.phase === "cleanup-ls") {
          cleanupLsCount++;
          const st = stoppedYet ? "shutdown" : cleanupLsCount === 1 ? "creating" : "running";
          return makeLsRes([{ uuid: "pro-wait-abort", status: st }]);
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 143);
    assert.equal(result.error.code, "INTERRUPTED");
    assert.equal(result.error.details.abortedAfterCreate, true);
    assert.equal(result.error.details.instanceUuid, "pro-wait-abort");
    assert.equal(result.error.details.cleanup.stopAttempted, true);
    assert.equal(result.error.details.cleanup.stopped, true);
    assert.equal(result.error.details.cleanup.status, "shutdown");
    assert.deepEqual(
      invoked.map((x) => x.phase),
      ["create", "wait", "cleanup-ls", "cleanup-ls", "cleanup-stop", "cleanup-ls"],
    );
  }

  // 8E-4. Broken pipe (EPIPE on stderr/stdout) aborts loop cleanly AND cleans up if instance created!
  {
    const stdout = makeSilentStream();
    const stderr = makeSilentStream();
    const invoked = [];
    let stoppedYet = false;

    const result = await runRetryCreate(decisionNoWait.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      cleanupPollMs: 1,
      runCommand: async (args, ctx) => {
        invoked.push(ctx.phase);
        if (ctx.phase === "create") {
          stderr.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
          return makeCreateSuccessRes("pro-epipe-1", "4090D");
        }
        if (ctx.phase === "cleanup-stop") {
          assert.ok(args.includes("pro-epipe-1"));
          stoppedYet = true;
          return makeStopRes("pro-epipe-1", { stopped: true, status: "shutdown" });
        }
        if (ctx.phase === "cleanup-ls") {
          return makeLsRes([{ uuid: "pro-epipe-1", status: stoppedYet ? "shutdown" : "running" }]);
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout,
      stderr,
      installSignalHandlers: false,
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 143);
    assert.equal(result.error.code, "INTERRUPTED");
    assert.equal(result.error.details.signal, "EPIPE");
    assert.equal(result.error.details.abortedAfterCreate, true);
    assert.equal(result.error.details.instanceUuid, "pro-epipe-1");
    assert.equal(result.error.details.cleanup.stopped, true);
    assert.deepEqual(invoked, ["create", "cleanup-ls", "cleanup-stop", "cleanup-ls"]);
    // Emitting final result on dead stderr must not throw.
    assert.doesNotThrow(() => emitRetryResult(false, result, { stdout, stderr }));
  }
});

test("8F. Real POSIX subprocess signals (Ctrl-C, SIGHUP), broken pipes, full undrained stderr pipe, and safe orphan diff", {
  skip: process.platform === "win32",
}, async () => {
  const dir = makeTempDir("autodl-retry-proc-");
  const fakeUpstream = join(dir, "fake-upstream.mjs");
  const driverPath = join(dir, "retry-driver.mjs");

  // Local offline fake upstream modeling real AutoDL `create`/`ls`/`stop` (including --name, gpuSpec, gpuNum).
  writeFileSync(
    fakeUpstream,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const mode = process.env.FAKE_MODE;
const logPath = process.env.FAKE_LOG;
const statePath = process.env.FAKE_STATE;
const args = process.argv.slice(2);
const cmd = args.find((a) => !a.startsWith("-"));
appendFileSync(logPath, JSON.stringify({ cmd, args }) + "\\n");

function getFlagVal(flag) {
  const eq = args.find((a) => a.startsWith(flag + "="));
  if (eq) return eq.slice(flag.length + 1);
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
}

function readState() {
  if (!statePath || !existsSync(statePath)) return { instances: [], lsAfterCreate: 0 };
  return JSON.parse(readFileSync(statePath, "utf8"));
}
function writeState(st) {
  if (statePath) writeFileSync(statePath, JSON.stringify(st));
}

if (cmd === "create") {
  const reqName = getFlagVal("--name");
  const reqGpu = getFlagVal("--gpu") ?? "4090D";
  const reqNum = Number(getFlagVal("--num") ?? "1");

  if (mode === "inflight-create-then-uuid") {
    writeFileSync(process.env.READY_FILE, "IN_FLIGHT");
    setTimeout(() => {
      writeState({
        instances: [{ uuid: "pro-real-sigint", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false }],
        lsAfterCreate: 0,
      });
      process.stdout.write(JSON.stringify({ ok: true, data: { uuid: "pro-real-sigint", gpuSpec: reqGpu, status: "creating" } }) + "\\n");
      process.exit(0);
    }, 180);
  } else if (mode === "always-nostock") {
    writeFileSync(process.env.READY_FILE, "NO_STOCK_DONE");
    process.stdout.write(JSON.stringify({ ok: false, error: { code: "NO_STOCK", message: "无余量" } }) + "\\n");
    process.exit(6);
  } else if (mode === "epipe-during-sleep") {
    const log = readFileSync(logPath, "utf8");
    const createCount = (log.match(/"cmd":"create"/g) ?? []).length;
    if (createCount === 1) {
      writeFileSync(process.env.READY_FILE, "FIRST_NO_STOCK");
      process.stdout.write(JSON.stringify({ ok: false, error: { code: "NO_STOCK", message: "无余量" } }) + "\\n");
      process.exit(6);
    }
    writeState({
      instances: [{ uuid: "pro-should-not-rent", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false }],
      lsAfterCreate: 0,
    });
    process.stdout.write(JSON.stringify({ ok: true, data: { uuid: "pro-should-not-rent", gpuSpec: reqGpu, status: "creating" } }) + "\\n");
    process.exit(0);
  } else if (mode === "epipe-inflight-no-wait") {
    writeFileSync(process.env.READY_FILE, "IN_FLIGHT_NO_WAIT");
    setTimeout(() => {
      writeState({
        instances: [{ uuid: "pro-epipe-nowait", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false }],
        lsAfterCreate: 0,
      });
      process.stdout.write(JSON.stringify({ ok: true, data: { uuid: "pro-epipe-nowait", gpuSpec: reqGpu, status: "creating" } }) + "\\n");
      process.exit(0);
    }, 180);
  } else if (mode === "epipe-stdout-only-wait") {
    writeState({
      instances: [{ uuid: "pro-epipe-stdout", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false }],
      lsAfterCreate: 0,
    });
    process.stdout.write(JSON.stringify({ ok: true, data: { uuid: "pro-epipe-stdout", gpuSpec: reqGpu, status: "creating" } }) + "\\n");
    process.exit(0);
  } else if (mode === "epipe-after-create") {
    writeState({
      instances: [{ uuid: "pro-real-epipe", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false }],
      lsAfterCreate: 0,
    });
    process.stdout.write(JSON.stringify({ ok: true, data: { uuid: "pro-real-epipe", gpuSpec: reqGpu, status: "creating" } }) + "\\n");
    process.exit(0);
  } else if (mode === "full-stderr-wait") {
    writeState({
      instances: [{ uuid: "pro-full-stderr", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false }],
      lsAfterCreate: 0,
    });
    process.stdout.write(JSON.stringify({ ok: true, data: { uuid: "pro-full-stderr", gpuSpec: reqGpu, status: "creating" } }) + "\\n");
    process.exit(0);
  } else if (mode === "full-shared-pipe-ok") {
    writeFileSync(process.env.READY_FILE, "CREATED_SHARED");
    writeState({
      instances: [{ uuid: "pro-shared-ok", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false }],
      lsAfterCreate: 0,
    });
    process.stdout.write(JSON.stringify({ ok: true, data: { uuid: "pro-shared-ok", gpuSpec: reqGpu, status: "creating" } }) + "\\n");
    process.exit(0);
  } else if (mode === "stall-then-recover-human") {
    writeFileSync(process.env.READY_FILE, "STALL_HUMAN_IN_FLIGHT");
    setTimeout(() => {
      // Simulate ambiguous NETWORK error after stall recovery so human mode must print warning to stderr!
      process.stdout.write(JSON.stringify({ ok: false, error: { code: "NETWORK", message: "connection reset" } }) + "\\n");
      process.exit(1);
    }, 260);
  } else if (mode === "wait-auth-fail-shared") {
    writeFileSync(process.env.READY_FILE, "CREATED_WAIT_AUTH");
    writeState({
      instances: [{ uuid: "pro-wait-auth-live", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false }],
      lsAfterCreate: 0,
    });
    process.stdout.write(JSON.stringify({ ok: true, data: { uuid: "pro-wait-auth-live", gpuSpec: reqGpu, status: "creating" } }) + "\\n");
    process.exit(0);
  } else if (mode === "hung-create-with-orphan") {
    // Backend commits OUR matching instance (same gpuSpec, gpuNum, unique reqName) AND
    // another user concurrently launches an unrelated H800 + another agent's 4090D!
    writeFileSync(process.env.READY_FILE, "HUNG_ORPHAN");
    setTimeout(() => {
      writeState({
        instances: [
          { uuid: "pro-other-h800", name: "colleague-job", gpuSpec: "h800", gpuNum: 1, stopped: false },
          { uuid: "pro-other-4090d", name: "other-agent", gpuSpec: "4090D", gpuNum: 1, stopped: false },
          { uuid: "pro-late-orphan", name: reqName, gpuSpec: reqGpu, gpuNum: reqNum, stopped: false },
        ],
        lsAfterCreate: 0,
      });
    }, 60);
    setInterval(() => {}, 1000);
  } else if (mode === "hung-create") {
    writeFileSync(process.env.READY_FILE, "HUNG");
    setInterval(() => {}, 1000);
  }
} else if (cmd === "stop") {
  const uuid = args.at(-1);
  const st = readState();
  for (const inst of st.instances) {
    if (inst.uuid === uuid) inst.stopped = true;
  }
  writeState(st);
  process.stdout.write(JSON.stringify({ ok: true, data: { uuid, stopped: true, status: "shutdown" } }) + "\\n");
  process.exit(0);
} else if (cmd === "ls") {
  const st = readState();
  if (!st.instances.length) {
    process.stdout.write(JSON.stringify({ ok: true, data: [] }) + "\\n");
    process.exit(0);
  }
  if (mode === "wait-auth-fail-shared") {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: "AUTH_INVALID", message: "Token expired" } }) + "\\n");
    process.exit(3);
  }
  st.lsAfterCreate = (st.lsAfterCreate ?? 0) + 1;
  writeState(st);
  const payload = st.instances.map((inst) => {
    let status;
    if (inst.stopped) {
      status = "shutdown";
    } else if (mode === "epipe-after-create") {
      if (st.lsAfterCreate === 1) writeFileSync(process.env.READY_FILE, "WAITING");
      status = st.lsAfterCreate >= 3 ? "running" : "creating";
    } else if (mode === "full-stderr-wait") {
      if (st.lsAfterCreate === 1) writeFileSync(process.env.READY_FILE, "WAITING_FULL_STDERR");
      // Stay starting/creating until SIGTERM arrives; on cleanup become running so stop succeeds!
      status = st.lsAfterCreate >= 4 ? "running" : "creating";
    } else if (mode === "epipe-stdout-only-wait") {
      if (st.lsAfterCreate === 1) {
        writeFileSync(process.env.READY_FILE, "WAITING_STDOUT_ONLY");
        status = "creating";
      } else if (st.lsAfterCreate === 2) {
        status = "starting";
      } else {
        status = "running";
      }
    } else {
      status = st.lsAfterCreate >= 2 ? "running" : "creating";
    }
    return {
      uuid: inst.uuid,
      name: inst.name ?? null,
      gpuSpec: inst.gpuSpec ?? null,
      gpuNum: inst.gpuNum ?? 1,
      status,
    };
  });
  process.stdout.write(JSON.stringify({ ok: true, data: payload }) + "\\n");
  process.exit(0);
}
`,
  );

  writeFileSync(
    driverPath,
    `import { writeFileSync } from "node:fs";
import { DEFAULT_POLICY, evaluatePolicy } from ${JSON.stringify(join(SKILL_ROOT, "scripts", "lib", "policy.mjs"))};
import { emitRetryResultAsync, runRetryCreate } from ${JSON.stringify(RETRY_PATH)};

if (process.env.PREFILL_STDERR_BYTES) {
  // Fill the kernel pipe buffer to simulate an undrained 512 KiB stderr pipe.
  process.stderr.write("X".repeat(Number(process.env.PREFILL_STDERR_BYTES)));
}
if (process.env.PREFILL_STDOUT_BYTES) {
  process.stdout.write("Y".repeat(Number(process.env.PREFILL_STDOUT_BYTES)));
}

const cliArgs = JSON.parse(process.env.DRIVER_ARGS);
const decision = evaluatePolicy(cliArgs, DEFAULT_POLICY);
const plan = {
  ...decision.retryPlan,
  ...(process.env.TEST_INTERVAL_MS ? { intervalMs: Number(process.env.TEST_INTERVAL_MS) } : {}),
};
const swallowLate = (err) => {
  if (err?.code === "EPIPE" || err?.code === "EIO" || err?.code === "ECANCELED") return;
};
process.stdout.on("error", swallowLate);
process.stderr.on("error", swallowLate);
const result = await runRetryCreate(plan, {
  upstream: { command: process.execPath, prefixArgs: [${JSON.stringify(fakeUpstream)}] },
  childEnv: process.env,
  policy: DEFAULT_POLICY,
  wantsJson: decision.wantsJson,
  emitFinalOutput: true,
  waitPollMs: 40,
  cleanupPollMs: 15,
  cleanupTimeoutMs: 5_000,
  streamWriteTimeoutMs: Number(process.env.WRITE_TIMEOUT_MS ?? "1500"),
  inFlightGraceMs: Number(process.env.GRACE_MS ?? "5000"),
});
writeFileSync(process.env.RESULT_FILE, JSON.stringify(result));
let emitOutcome = { delivered: Boolean(result.emitted), aborted: false };
let emitAbortExitCode = null;
if (!result.emitted) {
  const emitAc = new AbortController();
  const emitSigs = new Map();
  if (result.mayHaveLiveInstance) {
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) {
      const fn = () => {
        emitAbortExitCode = sig === "SIGINT" ? 130 : 143;
        emitAc.abort(sig);
      };
      emitSigs.set(sig, fn);
      process.on(sig, fn);
    }
  }
  try {
    emitOutcome = await emitRetryResultAsync(decision.wantsJson, result, {
      signal: result.mayHaveLiveInstance ? emitAc.signal : undefined,
    });
  } finally {
    for (const [sig, fn] of emitSigs) process.off(sig, fn);
  }
}
if (emitOutcome.aborted && emitAbortExitCode !== null) {
  process.exit(emitAbortExitCode);
}
const hasPendingStdout = (process.stdout.writableLength ?? 0) > 0;
const hasPendingStderr = (process.stderr.writableLength ?? 0) > 0;
if (!result.ok && !result.mayHaveLiveInstance && (hasPendingStdout || hasPendingStderr)) {
  process.exit(result.exitCode);
}
if ((result.ok || result.mayHaveLiveInstance) && !hasPendingStdout && hasPendingStderr) {
  process.exit(result.exitCode);
}
process.exitCode = result.exitCode;
`,
  );

  async function waitForFile(filePath, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        return readFileSync(filePath, "utf8");
      } catch {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    throw new Error(`Timed out waiting for ${filePath}`);
  }

  function makeSubEnv(tag, mode, driverArgs, extra = {}) {
    const logPath = join(dir, `log-${tag}.jsonl`);
    const statePath = join(dir, `state-${tag}.json`);
    const readyFile = join(dir, `ready-${tag}`);
    const resultFile = join(dir, `result-${tag}.json`);
    writeFileSync(logPath, "");
    return {
      logPath,
      statePath,
      readyFile,
      resultFile,
      env: {
        ...process.env,
        FAKE_MODE: mode,
        FAKE_LOG: logPath,
        FAKE_STATE: statePath,
        READY_FILE: readyFile,
        RESULT_FILE: resultFile,
        DRIVER_ARGS: JSON.stringify(driverArgs),
        ...extra,
      },
    };
  }

  try {
    // 8F-0. Normal success with `emitFinalOutput: true` delivers a single valid JSON object on stdout and exits 0.
    {
      const s = makeSubEnv("ok-json", "epipe-after-create", [
        "retry-create",
        "--gpu",
        "4090D",
        "--confirm-billing",
        "--json",
      ]);
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });
      const outChunks = [];
      proc.stdout.on("data", (c) => outChunks.push(c));
      proc.stderr.resume();

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const stdoutText = Buffer.concat(outChunks).toString("utf8");
      const parsed = JSON.parse(stdoutText);
      assert.equal(exitCode, 0);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.uuid, "pro-real-epipe");
      assert.equal(parsed.data.retry.attempts, 1);
    }

    // 8F-1. Group-broadcast SIGINT (Ctrl-C) mid-create: detached child finishes returning uuid,
    // wrapper waits through `creating` -> `running` -> invokes `stop` -> verifies `shutdown` -> exits 130!
    {
      const s = makeSubEnv("sigint", "inflight-create-then-uuid", [
        "retry-create",
        "--gpu",
        "4090D",
        "--confirm-billing",
        "--json",
      ]);
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });

      await waitForFile(s.readyFile);
      process.kill(-proc.pid, "SIGINT");

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      const logEntries = readFileSync(s.logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));

      assert.equal(exitCode, 130);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.abortedAfterCreate, true);
      assert.equal(result.error.details.instanceUuid, "pro-real-sigint");
      assert.equal(result.error.details.cleanup.stopAttempted, true);
      assert.equal(result.error.details.cleanup.stopped, true);
      assert.equal(result.error.details.cleanup.status, "shutdown");
      assert.deepEqual(
        logEntries.map((e) => e.cmd),
        ["ls", "create", "ls", "ls", "stop", "ls"],
      );
    }

    // 8F-2. SIGHUP while sleeping between retries exits 143 immediately with no orphan GPU.
    {
      const s = makeSubEnv("sighup", "always-nostock", [
        "retry-create",
        "--gpu",
        "4090D",
        "--interval",
        "30s",
        "--confirm-billing",
        "--json",
      ]);
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });

      await waitForFile(s.readyFile);
      await new Promise((r) => setTimeout(r, 80));
      proc.kill("SIGHUP");

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      assert.equal(exitCode, 143);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.signal, "SIGHUP");
      assert.equal(result.error.details.abortedAfterCreate, false);
      assert.equal(result.error.details.attempts, 1);
    }

    // 8F-3. Real broken pipe during `--wait` (both pipes destroyed) aborts cleanly with exit 143
    // and waits through `creating` -> `running` to stop the newly created GPU!
    {
      const s = makeSubEnv("epipe-wait", "epipe-after-create", [
        "retry-create",
        "--gpu",
        "4090D",
        "--wait",
        "--confirm-billing",
        "--json",
      ]);
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });

      await waitForFile(s.readyFile);
      proc.stdout.destroy();
      proc.stderr.destroy();

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      assert.equal(exitCode, 143);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.abortedAfterCreate, true);
      assert.equal(result.error.details.instanceUuid, "pro-real-epipe");
      assert.equal(result.error.details.cleanup.stopAttempted, true);
      assert.equal(result.error.details.cleanup.stopped, true);
      assert.equal(result.error.details.cleanup.status, "shutdown");
    }

    // 8F-4A. High 2 regression: closing BOTH pipes during backoff sleep MUST catch EPIPE
    // before spawning attempt 2 (zero GPUs rented after host disconnect!).
    {
      const s = makeSubEnv(
        "epipe-sleep",
        "epipe-during-sleep",
        ["retry-create", "--gpu", "4090D", "--interval", "15s", "--confirm-billing", "--json"],
        { TEST_INTERVAL_MS: "180" },
      );
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });

      await waitForFile(s.readyFile);
      await new Promise((r) => setTimeout(r, 40));
      proc.stdout.destroy();
      proc.stderr.destroy();

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      const logEntries = readFileSync(s.logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const createCalls = logEntries.filter((e) => e.cmd === "create").length;

      assert.equal(exitCode, 143);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.signal, "EPIPE");
      assert.equal(result.error.details.abortedAfterCreate, false);
      assert.equal(createCalls, 1, "MUST NOT rent a GPU after pipes closed during sleep");
    }

    // 8F-4B. High 2 regression: closing BOTH pipes during in-flight `create` WITHOUT `--wait`
    // MUST detect failed stdout JSON delivery, stop the GPU, and exit 143 (NEVER exit 0)!
    {
      const s = makeSubEnv("epipe-nowait", "epipe-inflight-no-wait", [
        "retry-create",
        "--gpu",
        "4090D",
        "--confirm-billing",
        "--json",
      ]);
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });

      await waitForFile(s.readyFile);
      proc.stdout.destroy();
      proc.stderr.destroy();

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      assert.equal(exitCode, 143, "MUST exit 143 (not 0) when UUID could not be delivered");
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.signal, "EPIPE");
      assert.equal(result.error.details.abortedAfterCreate, true);
      assert.equal(result.error.details.instanceUuid, "pro-epipe-nowait");
      assert.equal(result.error.details.cleanup.stopAttempted, true);
      assert.equal(result.error.details.cleanup.stopped, true);
      assert.equal(result.error.details.cleanup.status, "shutdown");
    }

    // 8F-4C. High 2 regression: closing ONLY `stdout` (while `stderr` remains open!) during `--wait`
    // MUST catch EPIPE when writing the final JSON result, stop the running GPU, and exit 143!
    {
      const s = makeSubEnv("epipe-stdout-only", "epipe-stdout-only-wait", [
        "retry-create",
        "--gpu",
        "4090D",
        "--wait",
        "--confirm-billing",
        "--json",
      ]);
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });
      proc.stderr.resume();

      await waitForFile(s.readyFile);
      proc.stdout.destroy();

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      assert.equal(exitCode, 143, "MUST exit 143 when stdout is closed and final JSON fails");
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.signal, "EPIPE");
      assert.equal(result.error.details.abortedAfterCreate, true);
      assert.equal(result.error.details.instanceUuid, "pro-epipe-stdout");
      assert.equal(result.error.details.cleanup.stopAttempted, true);
      assert.equal(result.error.details.cleanup.stopped, true);
      assert.equal(result.error.details.cleanup.status, "shutdown");
    }

    // 8F-5A. Medium 1 + New High regression: hung in-flight `create` exceeding grace window where backend
    // created OUR matching instance alongside an unrelated H800 and another agent's 4090D ->
    // `ls` diff stops ONLY our unique-name matching instance and NEVER touches the other two!
    {
      const s = makeSubEnv(
        "hung-orphan",
        "hung-create-with-orphan",
        ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
        { GRACE_MS: "120" },
      );
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });

      await waitForFile(s.readyFile);
      process.kill(-proc.pid, "SIGINT");

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      const logEntries = readFileSync(s.logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const stoppedIds = logEntries.filter((e) => e.cmd === "stop").map((e) => e.args.at(-1));

      assert.equal(exitCode, 130);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.abortedAfterCreate, true);
      assert.equal(result.error.details.detectedViaLsDiff, true);
      assert.equal(result.error.details.instanceUuid, "pro-late-orphan");
      assert.equal(result.error.details.cleanup.stopAttempted, true);
      assert.equal(result.error.details.cleanup.stopped, true);
      assert.equal(result.error.details.cleanup.status, "shutdown");
      assert.deepEqual(stoppedIds, ["pro-late-orphan"], "MUST stop ONLY our exact matching instance");
    }

    // 8F-5B. Hung in-flight `create` exceeding grace window with NO new instance found in `ls`
    // reports `inFlightUncertain: true` and `orphanCheckAttempted: true` with urgent `ls --json` hint.
    {
      const s = makeSubEnv(
        "hung-none",
        "hung-create",
        ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
        { GRACE_MS: "120" },
      );
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });

      await waitForFile(s.readyFile);
      process.kill(-proc.pid, "SIGINT");

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      assert.equal(exitCode, 130);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.abortedAfterCreate, false);
      assert.equal(result.error.details.inFlightUncertain, true);
      assert.equal(result.error.details.orphanCheckAttempted, true);
      assert.match(result.error.hint, /ls --json/);
    }

    // 8F-6. New Medium 1 regression: an undrained 512 KiB full `stderr` pipe MUST NOT hang the
    // wrapper or block SIGTERM — wrapper still stops the GPU cleanly, flushes stdout JSON, and exits 143!
    {
      const s = makeSubEnv(
        "full-stderr",
        "full-stderr-wait",
        ["retry-create", "--gpu", "4090D", "--wait", "--confirm-billing", "--json"],
        { PREFILL_STDERR_BYTES: "524288", WRITE_TIMEOUT_MS: "200" },
      );
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });
      // Deliberately DO NOT drain `proc.stderr` (leave pipe completely full!), collect stdout JSON.
      const outChunks = [];
      proc.stdout.on("data", (c) => outChunks.push(c));

      await waitForFile(s.readyFile);
      proc.kill("SIGTERM");

      const exitCode = await Promise.race([
        new Promise((resolveExit) => proc.on("close", resolveExit)),
        new Promise((_, reject) =>
          setTimeout(() => {
            try {
              proc.kill("SIGKILL");
            } catch {}
            reject(new Error("Wrapper hung on full stderr pipe and ignored SIGTERM"));
          }, 4000),
        ),
      ]);
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      const stdoutParsed = JSON.parse(Buffer.concat(outChunks).toString("utf8"));
      assert.equal(exitCode, 143);
      assert.equal(result.ok, false);
      assert.equal(stdoutParsed.ok, false);
      assert.equal(stdoutParsed.error.code, "INTERRUPTED");
      assert.equal(result.error.details.signal, "SIGTERM");
      assert.equal(result.error.details.abortedAfterCreate, true);
      assert.equal(result.error.details.instanceUuid, "pro-full-stderr");
      assert.equal(result.error.details.cleanup.stopAttempted, true);
      assert.equal(result.error.details.cleanup.stopped, true);
      assert.equal(result.error.details.cleanup.status, "shutdown");
    }

    // 8F-7A. Finding 1 regression: full shared `2>&1` pipe that drains later MUST wait and
    // deliver the valid `{ ok: true, data: { uuid } }` JSON on stdout (NEVER exit 0 discarding UUID!).
    {
      const s = makeSubEnv(
        "shared-2to1-drain",
        "full-shared-pipe-ok",
        ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
        { PREFILL_STDERR_BYTES: "262144", WRITE_TIMEOUT_MS: "120" },
      );
      const proc = spawn(
        "sh",
        ["-c", `exec 2>&1; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(driverPath)}`],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: s.env,
        },
      );

      await waitForFile(s.readyFile);
      // Confirm child has NOT prematurely exited 0 while the shared 2>&1 pipe is still full!
      let exitedEarly = false;
      proc.once("close", () => {
        exitedEarly = true;
      });
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(exitedEarly, false, "MUST NOT exit 0 before full 2>&1 pipe accepts stdout UUID");

      // Now drain the shared pipe and capture everything written!
      const chunks = [];
      proc.stdout.on("data", (c) => chunks.push(c));
      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const combined = Buffer.concat(chunks).toString("utf8");
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));

      assert.equal(exitCode, 0);
      assert.equal(result.ok, true);
      assert.match(combined, /"uuid":\s*"pro-shared-ok"/);
    }

    // 8F-7B. Finding 1 regression: full shared `2>&1` pipe + SIGTERM right after `create` MUST NOT
    // exit 0 and MUST NOT hang — wrapper immediately stops the GPU and exits 143!
    {
      const s = makeSubEnv(
        "shared-2to1-sigterm",
        "full-shared-pipe-ok",
        ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
        { PREFILL_STDERR_BYTES: "262144", WRITE_TIMEOUT_MS: "120" },
      );
      const proc = spawn(
        "sh",
        ["-c", `exec 2>&1; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(driverPath)}`],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: s.env,
        },
      );

      await waitForFile(s.readyFile);
      // Wait briefly so finalizeSuccess is blocked writing `ok:true` to the full 2>&1 pipe, then SIGTERM!
      await new Promise((r) => setTimeout(r, 120));
      process.kill(-proc.pid, "SIGTERM");
      // Issue 4 check: drain the shared pipe DURING cleanup and confirm `{ ok: true` is NEVER flushed!
      const chunks = [];
      setTimeout(() => {
        proc.stdout.on("data", (c) => chunks.push(c));
      }, 40);

      const exitCode = await Promise.race([
        new Promise((resolveExit) => proc.on("close", resolveExit)),
        new Promise((_, reject) =>
          setTimeout(() => {
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {}
            reject(new Error("Wrapper hung on full 2>&1 pipe after SIGTERM"));
          }, 4000),
        ),
      ]);
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));
      const combined = Buffer.concat(chunks).toString("utf8");
      assert.equal(exitCode, 143, "MUST exit 143 (never 0) when SIGTERM aborts stalled 2>&1 stdout");
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "INTERRUPTED");
      assert.equal(result.error.details.abortedAfterCreate, true);
      assert.equal(result.error.details.instanceUuid, "pro-shared-ok");
      assert.equal(result.error.details.cleanup.stopAttempted, true);
      assert.equal(result.error.details.cleanup.stopped, true);
      assert.equal(result.error.details.cleanup.status, "shutdown");
      assert.doesNotMatch(combined, /"ok":\s*true/, "Stale ok:true must NOT flush for a stopped GPU");
    }

    // 8F-9. Issue 2 regression: on a full `2>&1` pipe, an error that may leave a live GPU
    // (`--wait` AUTH_INVALID exit 3) MUST wait for pipe drain (not drop the UUID after 0.5s!)
    // and deliver the JSON error containing `instanceUuid` once drained!
    {
      const s = makeSubEnv(
        "wait-auth-shared",
        "wait-auth-fail-shared",
        ["retry-create", "--gpu", "4090D", "--wait", "--confirm-billing", "--json"],
        { PREFILL_STDERR_BYTES: "262144", WRITE_TIMEOUT_MS: "100" },
      );
      const proc = spawn(
        "sh",
        ["-c", `exec 2>&1; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(driverPath)}`],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: s.env,
        },
      );

      await waitForFile(s.readyFile);
      let exitedEarly = false;
      proc.once("close", () => {
        exitedEarly = true;
      });
      // Wait 700ms (> old 500ms error write timeout!) to prove wrapper waits for drain instead of dropping UUID!
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(exitedEarly, false, "MUST NOT drop live-GPU error JSON after 500ms on full 2>&1 pipe");

      const chunks = [];
      proc.stdout.on("data", (c) => chunks.push(c));
      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const combined = Buffer.concat(chunks).toString("utf8");
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));

      assert.equal(exitCode, 3);
      assert.equal(result.ok, false);
      assert.equal(result.mayHaveLiveInstance, true);
      assert.match(combined, /"instanceUuid":\s*"pro-wait-auth-live"/);
    }

    // 8F-10. Must-fix 2 regression: `--json` mode with full `stdout`, readable `stderr`,
    // dropped `create` (`NETWORK`), and `SIGTERM` MUST still write `runName` to `stderr`
    // before exiting 143!
    {
      const s = makeSubEnv(
        "full-stdout-net-sigterm",
        "stall-then-recover-human",
        ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
        { PREFILL_STDOUT_BYTES: "262144" },
      );
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });
      // Drain stderr (readable!), leave stdout completely full & undrained!
      const errChunks = [];
      proc.stderr.on("data", (c) => errChunks.push(c));

      await waitForFile(s.readyFile);
      // Wait past the 260ms fake NETWORK drop so emitRetryResultAsync is waiting on full stdout, then SIGTERM!
      await new Promise((r) => setTimeout(r, 420));
      proc.kill("SIGTERM");

      const exitCode = await Promise.race([
        new Promise((resolveExit) => proc.on("close", resolveExit)),
        new Promise((_, reject) =>
          setTimeout(() => {
            try {
              proc.kill("SIGKILL");
            } catch {}
            reject(new Error("Wrapper hung on full stdout after SIGTERM"));
          }, 4000),
        ),
      ]);
      const stderrText = Buffer.concat(errChunks).toString("utf8");
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));

      assert.equal(exitCode, 143);
      assert.equal(result.error.code, "NETWORK");
      assert.ok(result.error.details.runName);
      assert.ok(
        stderrText.includes(result.error.details.runName),
        `Expected fallback JSON with runName ${result.error.details.runName} on stderr, got: ${stderrText}`,
      );
    }

    // 8F-8. Finding 2 regression: a transient `stderr` stall that recovers MUST NOT mute later
    // human-mode error output (the final warning on exit 143/1 must still be printed to stderr!).
    {
      const s = makeSubEnv(
        "stall-recover-human",
        "stall-then-recover-human",
        ["retry-create", "--gpu", "4090D", "--confirm-billing"],
        { PREFILL_STDERR_BYTES: "262144", WRITE_TIMEOUT_MS: "80" },
      );
      const proc = spawn(process.execPath, [driverPath], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: s.env,
      });
      proc.stdout.resume();

      // Wait until pre-create progress write has hit the 80ms stall timeout and create is in flight,
      // then drain stderr completely so the pipe recovers BEFORE the final error is emitted!
      await waitForFile(s.readyFile);
      const errChunks = [];
      proc.stderr.on("data", (c) => errChunks.push(c));

      const exitCode = await new Promise((resolveExit) => proc.on("close", resolveExit));
      const stderrText = Buffer.concat(errChunks).toString("utf8");
      const result = JSON.parse(readFileSync(s.resultFile, "utf8"));

      assert.equal(exitCode, 1);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "NETWORK");
      assert.match(stderrText, /✖/, "Human error message MUST still be written to stderr after stall recovery");
      assert.match(stderrText, /retry-[0-9a-f]{8}/, "Hint must include generated runName");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("8G. Boot-aware cleanup (High 1), strict cleanup.stopped + state.json ledger restoration (Medium 2), and non-zero UUID extraction (Medium 1)", async () => {
  const decision = evaluatePolicy(
    ["retry-create", "--gpu", "4090D", "--ttl", "2h", "--name", "train-guard", "--confirm-billing", "--json"],
    DEFAULT_POLICY,
  );

  // 8G-1. High 1: Instance stays `creating` for 12s, then `starting` (ignores power_off),
  // then `running` -> cleanup MUST NOT call `stop` while `creating`, resends `stop` until `shutdown`!
  {
    const ac = new AbortController();
    let clock = 0;
    const timeline = [];
    let poweredOffOnRunning = false;

    const currentStatus = () => {
      if (poweredOffOnRunning) return "shutdown";
      if (clock < 12_000) return "creating";
      if (clock < 18_000) return "starting";
      return "running";
    };

    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      now: () => clock,
      cleanupPollMs: 3_000,
      cleanupTimeoutMs: 180_000,
      sleep: async (ms) => {
        clock += ms;
        return true;
      },
      runCommand: async (_args, ctx) => {
        const st = currentStatus();
        timeline.push({ phase: ctx.phase, t: clock, statusBefore: st });
        if (ctx.phase === "create") {
          ac.abort("SIGTERM");
          return makeCreateSuccessRes("pro-slow-boot", "4090D");
        }
        if (ctx.phase === "cleanup-ls") {
          return makeLsRes([{ uuid: "pro-slow-boot", status: st }]);
        }
        if (ctx.phase === "cleanup-stop") {
          assert.notEqual(st, "creating", "MUST NOT invoke upstream stop while instance is creating");
          if (st === "running") {
            poweredOffOnRunning = true;
            return makeStopRes("pro-slow-boot", { stopped: true, status: "shutting_down" });
          }
          return makeStopRes("pro-slow-boot", { stopped: false, status: "starting", exitCode: 1 });
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 143);
    assert.equal(result.error.details.cleanup.stopAttempted, true);
    assert.equal(result.error.details.cleanup.stopped, true);
    assert.equal(result.error.details.cleanup.status, "shutdown");
    const stopCalls = timeline.filter((e) => e.phase === "cleanup-stop");
    assert.ok(stopCalls.length >= 2, `Expected resend on starting -> running, got ${JSON.stringify(stopCalls)}`);
    assert.ok(stopCalls.every((e) => e.statusBefore !== "creating"));
  }

  // 8G-2. Medium 2 + High 1 ledger restore: if `ls` fails AND upstream `stop` reports
  // `stopped: true, status: "creating"` or `"unknown"`, `cleanup.stopped` MUST be `false`
  // AND the TTL ledger entry in `state.json` MUST be restored (preserving existing entries)!
  for (const bogusStopStatus of ["creating", "unknown"]) {
    const tmpCfgDir = makeTempDir("autodl-ledger-");
    try {
      const stateFile = join(tmpCfgDir, "state.json");
      writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          tracked: {
            "pro-existing": {
              uuid: "pro-existing",
              ttlSeconds: 3600,
              expiresAt: 9_999_999,
              createdAt: 1_000,
              inInstanceTimer: true,
            },
          },
        }),
        { mode: 0o600 },
      );

      const ac = new AbortController();
      let clock = 100_000;
      const result = await runRetryCreate(decision.retryPlan, {
        policy: DEFAULT_POLICY,
        snapshotExisting: false,
        childEnv: { AUTODL_CONFIG_DIR: tmpCfgDir },
        now: () => clock,
        cleanupPollMs: 3_000,
        cleanupTimeoutMs: 6_000,
        sleep: async (ms) => {
          clock += ms;
          return true;
        },
        runCommand: async (_args, ctx) => {
          if (ctx.phase === "create") {
            ac.abort("SIGTERM");
            return makeCreateSuccessRes(`pro-bogus-${bogusStopStatus}`, "4090D");
          }
          if (ctx.phase === "cleanup-ls") {
            return { exitCode: 1, stdout: "", stderr: "network flap", signal: null };
          }
          if (ctx.phase === "cleanup-stop") {
            writeFileSync(
              stateFile,
              JSON.stringify({
                version: 1,
                tracked: {
                  "pro-existing": {
                    uuid: "pro-existing",
                    ttlSeconds: 3600,
                    expiresAt: 9_999_999,
                    createdAt: 1_000,
                    inInstanceTimer: true,
                  },
                },
              }),
              { mode: 0o600 },
            );
            return makeStopRes(`pro-bogus-${bogusStopStatus}`, {
              stopped: true,
              status: bogusStopStatus,
            });
          }
          throw new Error(`Unexpected phase: ${ctx.phase}`);
        },
        stdout: makeSilentStream(),
        stderr: makeSilentStream(),
        installSignalHandlers: false,
        abortSignal: ac.signal,
      });

      assert.equal(result.ok, false);
      assert.equal(result.error.details.cleanup.stopped, false, `status=${bogusStopStatus} MUST NOT set stopped=true`);
      assert.equal(result.error.details.cleanup.status, bogusStopStatus);
      assert.equal(result.error.details.cleanup.ledgerRestored, true);

      const restoredState = JSON.parse(readFileSync(stateFile, "utf8"));
      assert.equal(restoredState.version, 1);
      assert.ok(restoredState.tracked["pro-existing"], "Must preserve existing tracked entries");
      const entry = restoredState.tracked[`pro-bogus-${bogusStopStatus}`];
      assert.ok(entry, "Must restore wiped TTL ledger entry");
      assert.equal(entry.ttlSeconds, 7200);
      assert.equal(entry.name, "train-guard");
      assert.equal(entry.inInstanceTimer, true);
      if (process.platform !== "win32") {
        assert.equal(statSync(stateFile).mode & 0o777, 0o600);
      }
    } finally {
      rmSync(tmpCfgDir, { recursive: true, force: true });
    }
  }

  // 8G-3. Medium 1: Child prints valid UUID to stdout then exits non-zero / killed by signal ->
  // on interrupt, UUID is STILL extracted and auto-stopped; on non-interrupt crash, UUID is surfaced!
  {
    const ac = new AbortController();
    let stopCalledWith = null;
    const resInterrupted = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      cleanupPollMs: 1,
      runCommand: async (args, ctx) => {
        if (ctx.phase === "create") {
          ac.abort("SIGINT");
          return {
            exitCode: 143,
            signal: "SIGTERM",
            stdout: JSON.stringify({ ok: true, data: { uuid: "pro-nonzero-uuid", status: "creating" } }),
            stderr: "",
          };
        }
        if (ctx.phase === "cleanup-ls") {
          return makeLsRes([{ uuid: "pro-nonzero-uuid", status: stopCalledWith ? "shutdown" : "running" }]);
        }
        if (ctx.phase === "cleanup-stop") {
          stopCalledWith = args.at(-1);
          return makeStopRes("pro-nonzero-uuid", { stopped: true, status: "shutdown" });
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });
    assert.equal(stopCalledWith, "pro-nonzero-uuid");
    assert.equal(resInterrupted.error.details.abortedAfterCreate, true);
    assert.equal(resInterrupted.error.details.instanceUuid, "pro-nonzero-uuid");
    assert.equal(resInterrupted.error.details.cleanup.stopped, true);

    const resCrash = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      runCommand: async () => ({
        exitCode: 1,
        signal: null,
        stdout: JSON.stringify({ ok: true, data: { uuid: "pro-crash-uuid", status: "creating" } }),
        stderr: "post-print error",
      }),
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });
    assert.equal(resCrash.ok, false);
    assert.equal(resCrash.error.details.instanceUuid, "pro-crash-uuid");
    assert.match(resCrash.error.hint, /stop pro-crash-uuid/);
  }

  // 8G-4. restoreTtlLedgerEntry refuses symlinked state.json cleanly without crashing.
  if (process.platform !== "win32") {
    const tmpCfgDir = makeTempDir("autodl-ledger-sym-");
    const target = join(tmpCfgDir, "outside.json");
    try {
      writeFileSync(target, "untouched");
      symlinkSync(target, join(tmpCfgDir, "state.json"));
      const restored = restoreTtlLedgerEntry({
        configDir: tmpCfgDir,
        uuid: "pro-sym",
        ttlSeconds: 3600,
      });
      assert.equal(restored, false);
      assert.equal(readFileSync(target, "utf8"), "untouched");
    } finally {
      rmSync(tmpCfgDir, { recursive: true, force: true });
    }
  }

  // 8G-5. New High regression: orphan `ls` diff MUST NOT stop unrelated instances!
  // (a) Deterministic failure (`INSUFFICIENT_BALANCE`) + interrupt -> never diffs or stops an H800.
  {
    const noNameDecision = evaluatePolicy(
      ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    const ac = new AbortController();
    const stopCalls = [];
    let orphanCheckCalled = false;

    const result = await runRetryCreate(noNameDecision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: true,
      cleanupPollMs: 1,
      runCommand: async (args, ctx) => {
        if (ctx.phase === "snapshot-ls") return makeLsRes([]);
        if (ctx.phase === "create") {
          ac.abort("SIGTERM");
          return {
            exitCode: EXIT_CODE.GUARD_BLOCKED,
            signal: null,
            stdout: JSON.stringify({
              ok: false,
              error: { code: "INSUFFICIENT_BALANCE", message: "余额不足" },
            }),
            stderr: "",
          };
        }
        if (ctx.phase === "orphan-check-ls") {
          orphanCheckCalled = true;
          return makeLsRes([{ uuid: "pro-other-h800", name: "other", gpuSpec: "h800", gpuNum: 1, status: "running" }]);
        }
        if (ctx.phase === "cleanup-stop") {
          stopCalls.push(args.at(-1));
          return makeStopRes(args.at(-1));
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });

    assert.equal(orphanCheckCalled, false, "MUST NOT run orphan diff on deterministic INSUFFICIENT_BALANCE");
    assert.deepEqual(stopCalls, [], "MUST NEVER stop unrelated H800");
    assert.equal(result.error.details.abortedAfterCreate, false);
    assert.equal(result.error.details.inFlightUncertain, undefined);
  }

  // (b) Ambiguous failure (NETWORK error) + interrupt -> another agent's 4090D (different name) is
  // reported in `ambiguousOrphanCandidates` and NEVER auto-stopped!
  {
    const noNameDecision = evaluatePolicy(
      ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    const ac = new AbortController();
    const stopCalls = [];

    const result = await runRetryCreate(noNameDecision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: true,
      cleanupPollMs: 1,
      runCommand: async (args, ctx) => {
        if (ctx.phase === "snapshot-ls") return makeLsRes([]);
        if (ctx.phase === "create") {
          ac.abort("SIGTERM");
          return {
            exitCode: 1,
            signal: null,
            stdout: JSON.stringify({ ok: false, error: { code: "NETWORK", message: "ECONNRESET" } }),
            stderr: "",
          };
        }
        if (ctx.phase === "orphan-check-ls") {
          return makeLsRes([
            { uuid: "pro-other-agent-4090d", name: "second-agent", gpuSpec: "4090D", gpuNum: 1, status: "creating" },
          ]);
        }
        if (ctx.phase === "cleanup-stop") {
          stopCalls.push(args.at(-1));
          return makeStopRes(args.at(-1));
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });

    assert.deepEqual(stopCalls, [], "MUST NOT auto-stop another agent's 4090D with non-matching name");
    assert.equal(result.error.details.abortedAfterCreate, false);
    assert.equal(result.error.details.inFlightUncertain, true);
    assert.equal(result.error.details.ambiguousOrphanCandidates.length, 1);
    assert.equal(result.error.details.ambiguousOrphanCandidates[0].uuid, "pro-other-agent-4090d");
    assert.match(result.error.hint, /pro-other-agent-4090d/);
  }

  // (c) User-supplied `--name` (`hasUniqueRunName === false`) + ambiguous failure -> still reports
  // ambiguous candidate WITHOUT auto-stopping!
  {
    const ac = new AbortController();
    const stopCalls = [];
    const result = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: true,
      cleanupPollMs: 1,
      runCommand: async (args, ctx) => {
        if (ctx.phase === "snapshot-ls") return makeLsRes([]);
        if (ctx.phase === "create") {
          ac.abort("SIGTERM");
          return { exitCode: 7, signal: null, stdout: JSON.stringify({ ok: false, error: { code: "TIMEOUT", message: "timeout" } }), stderr: "" };
        }
        if (ctx.phase === "orphan-check-ls") {
          return makeLsRes([
            { uuid: "pro-shared-name", name: "train-guard", gpuSpec: "4090D", gpuNum: 1, status: "creating" },
          ]);
        }
        if (ctx.phase === "cleanup-stop") {
          stopCalls.push(args.at(-1));
          return makeStopRes(args.at(-1));
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });
    assert.deepEqual(stopCalls, [], "Custom --name is not unique per-run; MUST NOT auto-stop via ls diff");
    assert.equal(result.error.details.ambiguousOrphanCandidates[0].uuid, "pro-shared-name");
  }

  // (d) Fresh snapshot before EACH create: an instance created between attempt 1 and attempt 2 is
  // in attempt 2's fresh snapshot and NOT treated as a diff candidate!
  {
    const noNameDecision = evaluatePolicy(
      ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    const ac = new AbortController();
    let createAttempt = 0;
    const stopCalls = [];

    const result = await runRetryCreate(noNameDecision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: true,
      cleanupPollMs: 1,
      sleep: async () => true,
      runCommand: async (args, ctx) => {
        if (ctx.phase === "snapshot-ls") {
          // On attempt 2, `pro-mid-run` already exists before attempt 2 starts!
          return createAttempt === 0
            ? makeLsRes([])
            : makeLsRes([{ uuid: "pro-mid-run", name: "other", gpuSpec: "4090D", gpuNum: 1, status: "running" }]);
        }
        if (ctx.phase === "create") {
          createAttempt++;
          if (createAttempt === 1) return makeNoStockRes("4090D");
          ac.abort("SIGTERM");
          return { exitCode: 1, signal: null, stdout: "", stderr: "crash" };
        }
        if (ctx.phase === "orphan-check-ls") {
          return makeLsRes([{ uuid: "pro-mid-run", name: "other", gpuSpec: "4090D", gpuNum: 1, status: "running" }]);
        }
        if (ctx.phase === "cleanup-stop") {
          stopCalls.push(args.at(-1));
          return makeStopRes(args.at(-1));
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });
    assert.deepEqual(stopCalls, []);
    assert.equal(result.error.details.ambiguousOrphanCandidates, undefined);
  }

  // 8G-6. Low 3 & Low 4 regressions:
  // (a) Signal arriving mid-flush after stdout already accepted `ok:true` MUST NOT stop the delivered GPU!
  {
    const ac = new AbortController();
    const slowAckStdout = new EventEmitter();
    slowAckStdout.chunks = [];
    slowAckStdout.destroyed = false;
    slowAckStdout.writableEnded = false;
    slowAckStdout.writableFinished = false;
    slowAckStdout.write = (chunk, cb) => {
      slowAckStdout.chunks.push(String(chunk));
      // Signal arrives right as stdout accepts the final payload!
      ac.abort("SIGTERM");
      setImmediate(() => cb(null));
      return true;
    };

    let stopCalled = false;
    const res = await runRetryCreate(decision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      wantsJson: true,
      emitFinalOutput: true,
      stdout: slowAckStdout,
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
      runCommand: async (_args, ctx) => {
        if (ctx.phase === "create") return makeCreateSuccessRes("pro-delivered-ok", "4090D");
        stopCalled = true;
        return makeStopRes("pro-delivered-ok");
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, EXIT_CODE.OK);
    assert.equal(stopCalled, false, "MUST NOT stop GPU after ok:true was already delivered to stdout");
    assert.equal(JSON.parse(slowAckStdout.chunks.join("")).data.uuid, "pro-delivered-ok");
  }

  // (b) Low 4: When stdout is dead in --json mode, emitRetryResult falls back to writing JSON error to stderr.
  {
    const deadOut = makeSilentStream();
    deadOut.destroyed = true;
    const liveErr = makeSilentStream();
    emitRetryResult(
      true,
      {
        ok: false,
        error: { code: "INTERRUPTED", message: "stopped" },
        outputDead: { stdout: true, stderr: false },
      },
      { stdout: deadOut, stderr: liveErr },
    );
    assert.equal(deadOut.chunks.length, 0);
    assert.equal(JSON.parse(liveErr.chunks.join("")).error.code, "INTERRUPTED");
  }

  // 8G-7. Findings 5, 6, 7 & Issue 6 Nits regressions:
  // (a) Finding 5 + Nit A: slow `snapshot-ls` pushing clock past `--max-wait` before candidate 2 (`4090`)
  // MUST abort with NO_STOCK without spawning candidate 2 OR adding `4090` to `triedGpus`!
  {
    const noNameDecision = evaluatePolicy(
      ["retry-create", "--gpu-candidates", "4090D,4090", "--interval", "10s", "--max-wait", "10s", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    let clock = 0;
    let createCalls = 0;
    const res = await runRetryCreate(noNameDecision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: true,
      now: () => clock,
      random: () => 0,
      sleep: async (ms) => {
        clock += ms;
        return true;
      },
      runCommand: async (_args, ctx) => {
        if (ctx.phase === "snapshot-ls") {
          clock += createCalls === 0 ? 500 : 10_000;
          return makeLsRes([]);
        }
        if (ctx.phase === "create") {
          createCalls++;
          clock += 500;
          return makeNoStockRes("4090D");
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });
    assert.equal(createCalls, 1, "MUST NOT spawn attempt 2 after slow snapshot pushed past --max-wait");
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, EXIT_CODE.NO_STOCK);
    assert.equal(res.error.details.attempts, 1);
    assert.deepEqual(res.error.details.triedGpus, ["4090D"], "Untried candidate 4090 must NOT appear in triedGpus");
  }

  // (b) Finding 6: `runName` is surfaced in error.details and error.hint on NETWORK errors and
  // ambiguous orphan interrupts so the user never stops another agent's `retry-deadbeef`.
  {
    const noNameDecision = evaluatePolicy(
      ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    let observedName = null;
    const netRes = await runRetryCreate(noNameDecision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: false,
      runCommand: async (args) => {
        observedName = args.find((a) => a.startsWith("--name="))?.slice(7) ?? null;
        return {
          exitCode: 1,
          signal: null,
          stdout: JSON.stringify({ ok: false, error: { code: "NETWORK", message: "ECONNRESET" } }),
          stderr: "",
        };
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
    });
    assert.match(observedName ?? "", /^retry-[0-9a-f]{8}$/);
    assert.equal(netRes.error.details.runName, observedName);
    assert.ok(netRes.error.hint.includes(observedName));
  }

  // (c) Finding 7: even if pre-create `snapshot-ls` fails (`beforeUuids === null`), unique
  // `retry-<hex>` name STILL identifies and auto-stops our own orphan without touching others!
  {
    const noNameDecision = evaluatePolicy(
      ["retry-create", "--gpu", "4090D", "--confirm-billing", "--json"],
      DEFAULT_POLICY,
    );
    const ac = new AbortController();
    let runNameSent = null;
    const stopCalls = [];
    let stopped = false;

    const res = await runRetryCreate(noNameDecision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: true,
      cleanupPollMs: 1,
      runCommand: async (args, ctx) => {
        if (ctx.phase === "snapshot-ls") {
          return { exitCode: 1, signal: null, stdout: "", stderr: "snapshot network flap" };
        }
        if (ctx.phase === "create") {
          runNameSent = args.find((a) => a.startsWith("--name="))?.slice(7);
          ac.abort("SIGTERM");
          return { exitCode: 1, signal: null, stdout: "", stderr: "connection dropped" };
        }
        if (ctx.phase === "orphan-check-ls") {
          return makeLsRes([
            { uuid: "pro-other-h800", name: "colleague", gpuSpec: "h800", gpuNum: 1, status: "running" },
            { uuid: "pro-other-4090d", name: "retry-deadbeef", gpuSpec: "4090D", gpuNum: 1, status: "running" },
            { uuid: "pro-ours-no-snap", name: runNameSent, gpuSpec: "4090D", gpuNum: 1, status: "running" },
          ]);
        }
        if (ctx.phase === "cleanup-ls") {
          return makeLsRes([
            { uuid: "pro-ours-no-snap", name: runNameSent, gpuSpec: "4090D", gpuNum: 1, status: stopped ? "shutdown" : "running" },
          ]);
        }
        if (ctx.phase === "cleanup-stop") {
          stopCalls.push(args.at(-1));
          stopped = true;
          return makeStopRes(args.at(-1), { stopped: true, status: "shutdown" });
        }
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac.signal,
    });
    assert.deepEqual(stopCalls, ["pro-ours-no-snap"]);
    assert.equal(res.error.details.abortedAfterCreate, true);
    assert.equal(res.error.details.instanceUuid, "pro-ours-no-snap");
    assert.equal(res.error.details.runName, runNameSent);
    assert.equal(res.error.details.cleanup.stopped, true);

    // Nit B: when snapshot-ls fails and no orphan matches our unique runName, `orphanCheckAttempted` is still true.
    const ac2 = new AbortController();
    const resNoMatch = await runRetryCreate(noNameDecision.retryPlan, {
      policy: DEFAULT_POLICY,
      snapshotExisting: true,
      cleanupPollMs: 1,
      runCommand: async (_args, ctx) => {
        if (ctx.phase === "snapshot-ls") return { exitCode: 1, signal: null, stdout: "", stderr: "flap" };
        if (ctx.phase === "create") {
          ac2.abort("SIGTERM");
          return { exitCode: 1, signal: null, stdout: "", stderr: "dropped" };
        }
        if (ctx.phase === "orphan-check-ls") return makeLsRes([]);
        throw new Error(`Unexpected phase: ${ctx.phase}`);
      },
      stdout: makeSilentStream(),
      stderr: makeSilentStream(),
      installSignalHandlers: false,
      abortSignal: ac2.signal,
    });
    assert.equal(resNoMatch.error.details.inFlightUncertain, true);
    assert.equal(resNoMatch.error.details.orphanCheckAttempted, true);
    assert.equal(resNoMatch.mayHaveLiveInstance, true);
  }

  // Sanity check exported constants & helper
  assert.equal(CONFIRMED_STOPPED_STATUSES.has("shutdown"), true);
  assert.equal(CONFIRMED_STOPPED_STATUSES.has("shutting_down"), true);
  assert.equal(CONFIRMED_STOPPED_STATUSES.has("creating"), false);
  assert.equal(CONFIRMED_STOPPED_STATUSES.has("unknown"), false);
  assert.equal(redactDiagnosticTail("Bearer secret123", { secretToken: "secret123" }), "Bearer [REDACTED]");
});
