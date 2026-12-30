# AutoDL Skill

[`@minato-aqukin/autodl-cli@0.3.1`](https://github.com/Minato-Aqukin/AutoDL-cli) 的安全薄封装 CLI（`scripts/autodl-safe.mjs`）+ Agent Skill（`SKILL.md`），适配 AGY / Codex / Claude Code。不挂 MCP 常驻 Schema，按需加载省上下文，由代码层强制执行凭证隔离、计费上限与路径护栏。

## 快速开始

环境要求：Node.js >= 22

```bash
git clone https://github.com/xiaofeifeiovo/autodl-skill.git && cd autodl-skill && npm ci

# 软链安装 Skill（默认链接到 AGY 和 Codex；--all 含 Claude Code；替换异源软链加 --force）
./scripts/install-skill.sh

# 本机终端录入开发者 Token（macOS 默认存 Keychain 且优先于文件；Linux 或 --file 存 0600 文件；支持 --stdin）
node scripts/autodl-safe.mjs auth set

# 自检 Node、锁定 CLI (0.3.1)、凭证与护栏状态
node scripts/autodl-safe.mjs doctor
```

允许命令与工作流详见 [`SKILL.md`](./SKILL.md)、[`references/commands.md`](./references/commands.md) 与 [`references/workflows.md`](./references/workflows.md)。

## 护栏摘要

- **凭证与网络**：Token 存 macOS Keychain（锁屏/拒访不静默回退文件）或 `~/.config/autodl-safe/token`（`0600`），仅经子进程环境变量注入，不入 `argv` 与上下文；主目录取 `os.userInfo().homedir`；固定请求 `https://api.autodl.com`，锁定本地 `node_modules` 内 `0.3.1` 依赖；环境变量白名单（剥离 `NODE_OPTIONS`、`NODE_EXTRA_CA_CERTS`、代理及宿主 `GITHUB_TOKEN`/`GIT_TOKEN` 等）。
- **计费与释放**：`create`/`retry-create`/`start`/`run`/`deploy` 强制 `--confirm-billing` 与自动 TTL（默认 `2h`、上限 `4h`）；新建限单卡、`--disk ≤ 100GB`、`--min-balance ≥ ¥5`（`start`/`deploy --instance` 复用实例时上游不验余额，`maxGpus`/`allowedGpus` 仅约束新建）；`rm`/`release` 须先 `stop` 确认 `shutdown` 并带 `--confirm-downloaded --confirm-no-reuse --yes`（禁用 `--force`）。
- **无余量抢卡（`retry-create`）**：有上限轮询抢卡，仅对精确 `NO_STOCK`（退出码 `6`）重试，默认 `15s` 间隔（硬限 `10s–5m`，±20% 抖动）、`10m` 超时（硬限 `10s–30m`），支持 `--gpu-candidates`（最多 7 项），非 `NO_STOCK` 错误立即中止防重复开卡，中断时若已建卡自动调用 `stop` 清理。
- **禁用高危操作**：拦截 `pull`、`run --pull`/`--pull-to`（改用 `queue add --download --checksum --wait`）、`files rm`、`guard cancel`、`ssh`/`tui`/`mcp`/`login`/`logout`，以及无 TTL `--start`、`--on-finish release`、`--token`/`--base-url`/`--no-sweep`/`--show-password`/`--git-token`。
- **参数规范重建**：按 `0.3.1` Schema 逐命令校验选项与位置参数，统一重建为 `--opt=val` + `--` 后转发，防止解析差异绕过。
- **路径与信号防护**：拦截 `~/.*`（含软/硬链点文件，仅放行 `~/.t3/worktrees/*`、`~/.t3/scratch/*`、`~/.codex/worktrees/*` 下项目目录）、`~/Library`、系统目录与本 Skill 目录；下载限当前工作目录内，`queue resume`/`resolve` 复检路径；POSIX 独立进程组 + 输出管道接管，防 Ctrl-C 或关终端跳过 `power_off`。
- **安全边界**：本封装用于同用户 Shell 下的防误操作与防上下文泄露，不能替代 OS/VM 强沙箱；`--confirm-billing` 仅为防呆检查点，非人工审批的密码学证明。

## 自定义策略（可选）

创建 `~/.config/autodl-safe/policy.json`（`0600` 普通文件，禁软链）可调整策略上限：

```json
{
  "defaultTtl": "2h",
  "maxTtl": "8h",
  "maxGpus": 2,
  "maxDiskGb": 200,
  "minBalanceYuan": 10,
  "allowRelease": true,
  "allowedGpus": ["4090", "4090d", "3090"]
}
```

策略采用 **Fail-Closed** 加载：未知字段、类型/范围错误（硬顶 `maxTtl ≤ 24h`、`maxGpus ≤ 4`、`maxDiskGb ≤ 500`、`minBalanceYuan ≥ 1`）或空 `allowedGpus` 直接报错拒载（仅调低 `maxTtl` 时 `defaultTtl` 自动收敛）；运行 `node scripts/autodl-safe.mjs policy --json` 查看生效策略。

## 测试与致谢

如需本地验证安全护栏（纯离线运行，不联网、不产生费用）：

```bash
npm test
```

致谢上游 [Minato-Aqukin/AutoDL-cli](https://github.com/Minato-Aqukin/AutoDL-cli)（`v0.3.1`，MIT License）；本仓库采用 [MIT License](./LICENSE)。
