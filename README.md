# AutoDL Skill（CLI + Skill 安全轻封装版）

面向 **AGY（Antigravity）**、**Codex**、**Claude Code** 等终端型 AI Agent 的独立 AutoDL GPU 管理 Skill 仓库。

不以 MCP Server 方式常驻暴露工具，而是对经过代码审计的官方开放 API 客户端 [`@minato-aqukin/autodl-cli@0.3.1`](https://github.com/Minato-Aqukin/AutoDL-cli) 做一层**代码级安全薄封装（`scripts/autodl-safe.mjs`）+ 渐进式披露 `SKILL.md`**，在保持开箱即用的同时把凭证与高危权限锁死在 Agent 上下文之外。

## 为什么选 CLI + Skill 而不是 MCP

- **节省上下文**：MCP 会把 15 个工具的完整 JSON Schema 常驻在每一轮对话；Skill 平时只占一行简介，仅在涉及 AutoDL 任务时按需加载。
- **跨 Agent 通用**：一套 `SKILL.md` 即可软链同时接入 AGY（`~/.gemini/config/skills/`）、Codex（`~/.codex/skills/`）与 Claude Code（`~/.claude/skills/`）。
- **代码级安全护栏**：不再只靠 prompt 提醒 Agent "别删卡、别忘关机"，而是由 `autodl-safe.mjs` 在执行前做确定性拦截与参数补全。
- **凭证完全隔离**：Token 存在 macOS Keychain（或仓库外的 `0600` 文件），运行时仅通过子进程环境变量注入，**不会进入 Git 仓库、Skill 文件、命令行参数（`ps`）或模型对话上下文**。

## 安全护栏清单

| 风险类别 | `autodl-safe` 代码层防护 |
|---|---|
| **凭证防泄露** | macOS 默认存系统 Keychain（通过 `security -i` + `-X` 十六进制走 stdin 写入，零 argv 暴露）；禁用 `--token`、`--base-url`（防提示词注入将 Token 发往恶意域名）与 `info --show-password` |
| **宿主 Git 凭证隔离** | 自动从子进程环境剥离 `GIT_TOKEN` / `GITHUB_TOKEN` / `GITEE_TOKEN`，并禁用 `--git-token`（避免部署公开仓库时把本机高权限 Token 发往远端容器，也规避上游失败时残留 `.git/config`） |
| **不可逆操作拦截** | 禁用 `files rm`（递归删文件）、`guard cancel`（取消定时关机）、`--on-finish release` 与 `rm --force`；`rm`/`release` 实行**有条件放行**（须先 `stop` 关机，且显式传 `--confirm-downloaded --confirm-no-reuse --yes`；亦可在 `policy.json` 设 `"allowRelease": false` 彻底禁用） |
| **成本上限控制** | `create`/`start`/`run`/`deploy` 缺失 `--ttl` 时自动补 `--ttl 2h`，强制限制 TTL ≤ `4h`、`--num` ≤ `1`、`--disk` ≤ `100` GB、`--min-balance` ≥ `¥5`；禁用 `--no-sweep` 与 `exec`/`push`/`pull`/`files` 的无 TTL `--start` |
| **敏感路径保护** | 拦截 `push`/`run --sync`/`queue add` 上传 `~/.ssh`、`~/.aws`、`~/.config/autodl*`、`~/.gemini`、`~/.codex`、`~/.claude`、`/etc` 等敏感目录，拦截下载覆盖这些目录 |
| **环境覆盖防绕过** | 护栏上限仅从人工维护的 `~/.config/autodl-safe/policy.json` 读取（且有代码硬顶），不接受 Agent 在单条命令前缀里通过环境变量调高上限 |

## 目录结构

```text
autodl-skill/
├── SKILL.md                   # Skill 主入口（AGY / Codex / Claude Code 通用）
├── README.md                  # 本说明文档
├── LICENSE                    # MIT License
├── package.json               # 精确锁定 @minato-aqukin/autodl-cli@0.3.1
├── scripts/
│   ├── autodl-safe.mjs        # 安全薄封装 CLI 主入口
│   ├── install-skill.sh       # 一键软链安装到 AGY / Codex / Claude Code
│   └── lib/
│       ├── auth.mjs           # macOS Keychain / 0600 隔离文件鉴权
│       ├── locate.mjs         # 定位上游 autodl CLI（不触发 npx 联网拉包）
│       └── policy.mjs         # 命令白名单、参数校验与环境净化引擎
├── references/
│   ├── commands.md            # 允许命令、GPU/地区目录、退出码与 JSON 契约
│   └── workflows.md           # 端到端实操工作流与 AutoDL 常见坑位
└── tests/
    └── autodl-safe.test.mjs   # Node 原生测试套件（node --test）
```

## 快速安装与初始化

> 环境要求：Node.js >= 22

### 1. 安装锁定的上游依赖

```bash
npm install
```

### 2. 软链安装 Skill 到 AGY / Codex

```bash
# 默认同时链接到 AGY (~/.gemini/config/skills/autodl) 和 Codex (~/.codex/skills/autodl)
./scripts/install-skill.sh

# 或包含 Claude Code
./scripts/install-skill.sh --all
```

### 3. 配置 AutoDL 开发者 Token（由你本人在终端执行）

先在 AutoDL 控制台（设置 → 开发者 Token，需完成实名认证）获取 Token，然后在本地终端运行：

```bash
# macOS：默认无回显写入系统 Keychain（服务名 autodl-safe-token）
node scripts/autodl-safe.mjs auth set

# 如在 Linux 或希望使用 0600 独立文件（~/.config/autodl-safe/token）：
node scripts/autodl-safe.mjs auth set --file

# 也可从剪贴板管道写入（不留 shell 历史）
pbpaste | node scripts/autodl-safe.mjs auth set --stdin
```

### 4. 自检

```bash
node scripts/autodl-safe.mjs doctor
```

看到 Node、上游 CLI、凭证状态均为 `✔` 即可直接在 AGY / Codex 中使用。

## 可选：自定义安全策略上限

如需放宽单卡或 TTL 限制（例如允许双卡 8 小时），可由人工创建 `~/.config/autodl-safe/policy.json`（权限 `600`）：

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

可通过 `node scripts/autodl-safe.mjs policy --json` 查看当前生效的策略。

## 运行测试

```bash
npm test
```

## 来源与致谢（Attribution）

本仓库基于开源项目 **[Minato-Aqukin/AutoDL-cli](https://github.com/Minato-Aqukin/AutoDL-cli)**（`v0.3.1`，MIT License）进行薄封装与安全加固，特此致谢原作者。
