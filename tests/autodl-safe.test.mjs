import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
} from "../scripts/lib/policy.mjs";

const CLI_PATH = join(SKILL_ROOT, "scripts", "autodl-safe.mjs");
const RUNNER_PATH = join(SKILL_ROOT, "scripts", "lib", "runner.mjs");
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
