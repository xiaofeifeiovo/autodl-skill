# AutoDL Skill（CLI + Skill 安全轻封装版）

面向 **AGY（Antigravity）**、**Codex**、**Claude Code** 等终端型 AI Agent 的独立 AutoDL GPU 管理 Skill 仓库。

不以 MCP Server 方式常驻暴露工具，而是对经过代码审计的官方开放 API 客户端 [`@minato-aqukin/autodl-cli@0.3.1`](https://github.com/Minato-Aqukin/AutoDL-cli) 做一层**代码级安全薄封装（`scripts/autodl-safe.mjs`）+ 渐进式披露 `SKILL.md`**，在保持开箱即用的同时提供可验证的成本与安全护栏。

## 为什么选 CLI + Skill 而不是 MCP

- **节省上下文**：MCP 会把 15 个工具的完整 JSON Schema 常驻在每一轮对话；Skill 平时只占一行简介，仅在涉及 AutoDL 任务时按需加载。
- **跨 Agent 通用**：一套 `SKILL.md` 即可软链同时接入 AGY（`~/.gemini/config/skills/`）、Codex（`~/.codex/skills/`）与 Claude Code（`~/.claude/skills/`）。
- **代码级安全护栏**：不再只靠 prompt 提醒 Agent "别删卡、别忘关机"，而是由 `autodl-safe.mjs` 在执行前做确定性校验、规范参数重建与环境净化。
- **降低凭证暴露面**：Token 默认保存在 macOS Keychain（或仓库外的 `0600` 文件），运行时仅通过子进程环境变量注入，**不会进入 Git 仓库、Skill 文件、命令行参数（`ps`）或模型对话上下文**。

## 威胁模型与安全边界（诚实声明）

请明确区分**代码护栏（Guardrails）**与**操作系统强隔离（Hard Isolation）**：

- **本仓库能防什么**：防止 AI Agent 误操作、提示词注入诱导、解析器差异绕过、意外超支（无限期开机/多卡/大扩容）、不可逆误删（`files rm` / `rm --force` / `guard cancel`）、SFTP 路径穿越覆盖本机文件，以及防止 Token 意外进入 Git 仓库、命令行历史、进程参数列表或对话上下文。
- **本仓库不能替代什么**：如果 AI Agent 运行在**与当前用户同权限的共享 Shell 中且无 OS/VM 沙箱约束**，拥有任意 Shell 执行权限的进程理论上仍可直接调用 `/usr/bin/security`、原始 `node_modules` 二进制或读取当前用户可访问的文件。如需真正的强制安全边界，请将 Agent 运行在独立 OS 用户、容器/VM 沙箱或独立权限代理（privilege broker）之后。
- **关于 `--confirm-billing`**：`create`/`start`/`run`/`deploy` 强制要求的 `--confirm-billing` 参数是一项**高摩擦确认检查点与防呆提醒**，配合 `SKILL.md` 的计费前确认规则使用，并非人工审批的密码学证明。

## 安全护栏清单

| 风险类别 | `autodl-safe` 代码层防护 |
|---|---|
| **凭证防泄露与固定 API 地址** | macOS 默认存系统 Keychain（通过 `/usr/bin/security -i` + `-X` 十六进制走 stdin 写入并回读校验，零 argv 暴露；仅将退出码 `44` 视为未配置，锁屏/拒绝访问不会静默回退到其他文件）；备用文件采用原子 `0600` 写入（允许用户自有的 `~/.config` 软链，其子目录/文件严禁软链）；API 地址硬编码固定为 `https://api.autodl.com`（彻底移除自定义 baseUrl，且向子进程显式注入 `AUTODL_BASE_URL`）；通过 `os.userInfo().homedir` 解析真实主目录，不受 `HOME`/`XDG_CONFIG_HOME`/`AUTODL_CONFIG_DIR` 环境变量劫持 |
| **子进程环境白名单** | 子进程仅继承最小白名单环境变量（`PATH`/`LANG`/`TERM` 等），强制剥离 `NODE_OPTIONS`、`NODE_EXTRA_CA_CERTS`（若处于企业 TLS 拦截代理网络请注意此限制）、`XDG_CONFIG_HOME`、`AUTODL_NO_SWEEP`、`AUTODL_MIN_BALANCE`、代理变量及宿主 `GIT_TOKEN`/`GITHUB_TOKEN`/`GITEE_TOKEN`（禁用 `--git-token`） |
| **严格 Schema 解析与规范重建** | 绝不透传原始 argv：按 `@minato-aqukin/autodl-cli@0.3.1` 逐命令 Schema 校验选项类型、数量与位置参数，拦截未知参数、重复单值参数、组合短参数（如 `-y-force`）、`-` 开头选项值（如 `--name --ttl=2h`、`--lang --`）及混合参数 `--help`；统一重建为 `--opt=val` + `--` 位置参数后再转发 |
| **上游版本精确锁定** | 仅加载本仓库 `node_modules/@minato-aqukin/autodl-cli`（校验包目录自身与入口文件 `realpath` 均位于本仓库 `node_modules` 内且版本严格为 `0.3.1`），移除 `AUTODL_CLI_BIN` / 相邻目录 / `PATH` 隐式回退 |
| **不可逆操作与计费护栏** | 禁用 `files rm`、`guard cancel`、`--on-finish release`、`rm --force`；`create`/`start`/`run`/`deploy` 强制 `--confirm-billing`，缺失 `--ttl` 时自动补全（默认 `2h`，上限 `4h`）；新建实例限制 `--num ≤ 1`、`--disk ≤ 100GB`、`--min-balance ≥ ¥5`（注：`start` 与 `deploy --instance` 复用已有实例时上游不检查余额，且 `maxGpus`/`allowedGpus` 仅作用于新创建实例）；`rm`/`release` 须先 `stop` 确认 `shutdown` 且显式传 `--confirm-downloaded --confirm-no-reuse --yes`；POSIX 独立进程组（`detached: true`）配合 wrapper 接管子进程 stdout/stderr 管道，将 `SIGHUP`/`SIGQUIT` 及输出流断开（`EIO`/`EPIPE`）统一转为单次 `SIGTERM` 并在 30 秒宽限期内吸收重复信号，同时持续排空子进程输出管道，防止关闭终端、断管或连按 Ctrl-C 导致上游崩溃跳过 `power_off` |
| **SFTP 穿越与本地路径保护** | 拦截缺少 SFTP `safeName()` 校验的 `pull` 与 `run --pull`/`--pull-to`（统一改用 `queue add --download --checksum --wait`）；拦截主目录下所有隐藏路径（`~/.*`，同时校验原始路径、规范路径及实际 `~/.*` 软链/硬链目标，仅窄放行 `~/.t3/worktrees/*`、`~/.t3/scratch/*` 与 `~/.codex/worktrees/*` 内的具体项目目录）、整个 `~/Library`、系统目录与本 Skill 目录，支持悬空链接解析、大小写折叠与 `(dev, ino)` 校验，并将校验后的绝对路径直接转发给上游（消除 `~` 展开差异）；`queue resume`/`resolve` 执行前重检持久化任务路径并拒绝符号链接命名空间目录；下载目标严格限定在当前安全工作目录内 |
| **策略文件 Fail-Closed** | `~/.config/autodl-safe/policy.json` 拒绝符号链接与过宽权限（允许用户自有 `~/.config` 软链），任何未知键、错误类型（如 `"allowRelease": "false"`）、超上限值或空 `allowedGpus: []` 均直接报错拒绝执行，不再静默忽略 |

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
│       ├── auth.mjs           # macOS Keychain (/usr/bin/security) / 原子 0600 文件鉴权
│       ├── locate.mjs         # 严格校验锁定版本 @minato-aqukin/autodl-cli@0.3.1
│       ├── policy.mjs         # 严格 Schema 解析器、规范重建、路径防护与环境白名单引擎
│       └── runner.mjs         # POSIX 独立进程组子进程执行与单次信号转发
├── references/
│   ├── commands.md            # 允许命令、GPU/地区目录、退出码与 JSON 契约
│   └── workflows.md           # 端到端实操工作流与 AutoDL 常见坑位
└── tests/
    └── autodl-safe.test.mjs   # Node 原生测试套件（含真实上游解析差分、回环隔离、信号等测试）
```

## 快速安装与初始化

> 环境要求：Node.js >= 22

### 1. 按 lockfile 精确安装锁定的上游依赖

```bash
npm ci
```

### 2. 软链安装 Skill 到 AGY / Codex

```bash
# 默认同时链接到 AGY (~/.gemini/config/skills/autodl) 和 Codex (~/.codex/skills/autodl)
./scripts/install-skill.sh

# 或包含 Claude Code（如已有指向其他仓库的软链，默认会跳过保护，确认替换可加 --force）
./scripts/install-skill.sh --all
```

### 3. 配置 AutoDL 开发者 Token（由你本人在终端执行）

先在 AutoDL 控制台（设置 → 开发者 Token，需完成实名认证）获取 Token，然后在本地终端运行：

```bash
# macOS：默认无回显写入系统 Keychain（服务名 autodl-safe-token），写入后自动回读校验
node scripts/autodl-safe.mjs auth set

# 如在 Linux 或希望使用 0600 独立文件（~/.config/autodl-safe/token）：
# 注意：macOS 下若 Keychain 已有 Token，Keychain 优先级高于文件，auth set --file 会明确提示被覆盖
node scripts/autodl-safe.mjs auth set --file

# 也可从剪贴板管道写入（不留 shell 历史）
pbpaste | node scripts/autodl-safe.mjs auth set --stdin
```

### 4. 自检

```bash
node scripts/autodl-safe.mjs doctor
```

看到 Node、锁定上游 CLI（`0.3.1`）、凭证状态、安全护栏均为 `✔` 即可直接在 AGY / Codex / Claude Code 中使用。

## 可选：自定义安全策略上限

如需调整单卡或 TTL 限制（例如允许双卡 8 小时），可由人工创建 `~/.config/autodl-safe/policy.json`（权限 `600`，普通文件，不可为符号链接）：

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

规则说明：
- 策略加载为 **Fail-Closed**：未知字段、类型错误（如布尔值写成字符串）、超出硬顶上限（`maxTtl ≤ 24h`、`maxGpus ≤ 4`、`maxDiskGb ≤ 500`、`minBalanceYuan ≥ 1`）或 `allowedGpus: []` 均会直接拒绝执行；
- 若仅调低 `maxTtl`（如 `{"maxTtl": "1h"}`）而未设置 `defaultTtl`，`defaultTtl` 会自动收敛至 `maxTtl`（`"1h"`）；若显式设置 `defaultTtl > maxTtl` 则报错拒绝。

可通过 `node scripts/autodl-safe.mjs policy --json` 查看当前生效的策略。

## 运行测试

```bash
npm test
```

## 来源与致谢（Attribution）

本仓库基于开源项目 **[Minato-Aqukin/AutoDL-cli](https://github.com/Minato-Aqukin/AutoDL-cli)**（`v0.3.1`，MIT License）进行薄封装与安全加固，特此致谢原作者。
