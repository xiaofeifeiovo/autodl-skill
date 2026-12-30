# AutoDL Safe CLI 命令与契约参考

所有命令均通过 `node "<SKILL_ROOT>/scripts/autodl-safe.mjs" <command> [options]` 执行（`<SKILL_ROOT>` 为 `SKILL.md` 所在目录的带引号绝对路径），**Agent 调用时统一加 `--json`**。

## 1. 本地管理命令

| 命令 | 说明 |
|---|---|
| `doctor --json` | 检查 Node（>=22）、锁定上游 `@minato-aqukin/autodl-cli@0.3.1`、Token 配置状态与护栏策略 |
| `policy --json` | 输出当前生效的安全护栏上限、固定 API 地址（`https://api.autodl.com`）与策略文件路径 |
| `auth status --json` | 检查是否已配置 Token 及来源（只显示脱敏预览 `abcd…wxyz`） |
| `auth set` | **仅由人类在本地终端运行**：无回显输入 Token 并存入 macOS Keychain（或 `--file` 存原子 `0600` 文件；macOS 下若 Keychain 已有条目会提示 `shadowedByKeychain: true`） |
| `auth clear` | **仅由人类在本地终端运行**：清除由 `autodl-safe` 保存的 Token |
| `retry-create` | **内置有上限轮询抢卡**（见下方详表）：仅对精确 `NO_STOCK`（退出码 `6`）自动重试，默认间隔 `15s`（硬限 `10s–5m`，带 ±20% 抖动）、总上限 `10m`（硬限 `10s–30m`），支持 `--gpu` 或 `--gpu-candidates`（最多 7 个），启动前逐候选校验策略，非 `NO_STOCK` 错误立即中止防重复开卡，中断时若已建卡自动调用 `stop` 清理 |

## 2. 允许转发的上游命令

### 只读与目录查询

| 命令 | 常用参数 | 说明 |
|---|---|---|
| `account` / `balance` | `--json` | 余额、代金券、累计消费与 `spendableYuan` |
| `whoami` | `--json` | Token 来源与余额 |
| `ls` / `list` | `--status running\|shutdown` | 列出账号下所有实例（用于**核验 `status === "shutdown"`**） |
| `info <id>` | `--json` | 实例详情、单价、资源占用与脱敏后的 SSH 信息（`--show-password` 已拦截） |
| `stock` | `--gpu <spec> --region <code...> --all` | 查询各地区弹性部署 GPU 库存（**仅供择优参考，不代表 Pro 必有货**） |
| `gpus` | `--json` | 内置 Pro GPU 规格列表（无需 Token） |
| `regions` | `--json` | 内置地区代码列表（无需 Token） |
| `images` | `--base` / `--page <n>` / `--page-size <n>` | 私有镜像列表；加 `--base` 查看内置公共基础镜像（无需 Token） |
| `guard list` | `--json` | 查看本机 TTL 实例台账（无需 Token） |
| `files ls <id> [remote]` | `--json` | 列出远端目录（默认 `/root/autodl-tmp`，单层不递归；禁止 `--start`） |
| `queue ls` | `--json` | 列出传输队列任务及 `result.skipped`（释放前须核验 `result.skipped` 中无异常/符号链接跳过） |

### 生命周期与远程执行

| 命令 | 常用参数 | 护栏行为 |
|---|---|---|
| `create` | `--gpu <spec> [--num 1] [--image <uuid>] [--cuda <v>] [--region <code...>] [--disk 0] [--name <name>] [--ttl 2h] [--wait] [--no-stock-check] --confirm-billing` | 须先获用户确认并传 `--confirm-billing`；自动补 `--ttl`（默认 `2h`，上限 `4h`）；`--num <= 1`；`--disk <= 100`；`--min-balance >= 5`（注：`maxGpus`/`allowedGpus` 仅作用于新创建实例） |
| `retry-create`（内置） | `(--gpu <spec> \| --gpu-candidates <a,b,c>) [--interval 15s] [--max-wait 10m] [--num 1] [--image <uuid>] [--cuda <v>] [--region <code...>] [--disk 0] [--name <name>] [--ttl 2h] [--start-command <cmd>] [--min-balance 5] [--wait] [--no-stock-check] --confirm-billing` | `--gpu` 与 `--gpu-candidates` 必须二选一（启动前按离线 Pro 目录校验规格并按规范规格 ID 去重，最多 7 个、拒绝空段与拼写错误/全角逗号）；`--interval` 默认 `15s`、硬限 `10s–5m`（±20% 随机抖动）；`--max-wait` 默认 `10m`、硬限 `10s–30m`（仅限制发起新尝试，单次在途 HTTP 建卡请求可能使总耗时略超上限；`--wait` 另计独立 `10m` 开机超时；前台工具超时较短时请后台运行或缩短 `--max-wait` / 省略 `--wait`）；启动前对**每个候选 GPU** 执行完整 `create` 策略校验；**仅在退出码 `6` 且 `error.code === "NO_STOCK"` 时重试**，任何其他错误（如 `TIMEOUT`/`NETWORK`/`API_ERROR`）立即中止并提示运行 `ls --json` 防重复开卡；收到 `SIGINT`/`SIGTERM`/`SIGHUP`/`SIGQUIT` 或输出管道断开（含最终 JSON 写入失败）时立即中止，若已建卡则持续轮询至可关机状态并执行 `stop <uuid>`（最长 3 分钟，超时则恢复本机 TTL 台账） |
| `start <id>` | `[--ttl 2h] [--start-command <cmd>] [--wait] --confirm-billing` | 须传 `--confirm-billing`；自动补 `--ttl` 并限制不超过 `maxTtl`（上游开机不检查余额）；**注意检查返回的 `inInstanceTimer` 是否为 `true`** |
| `stop <id>` | `--json` | 发起关机（**不可仅凭 `stopped: true` 结束，必须接着运行 `ls --json` 验证 `status === "shutdown"`**） |
| `rm <id>` / `release <id>` | `--confirm-downloaded --confirm-no-reuse --yes --json` | **有条件释放（不可逆）**：须先 `stop` 并通过 `ls --json` 确认 `status === "shutdown"`；强制要求三个确认参数，禁用 `--force`（也可在 `policy.json` 设 `allowRelease: false` 彻底关闭） |
| `exec <id> <cmd...>` | `[--cwd <dir>] [--timeout 30m] [--env=KEY=VALUE] [--pty]` | 禁止 `--start`；默认走 `bash -lc` 登录 shell；透传远程退出码（支持 `--` 后传递带 `-` 的远端参数） |
| `run <cmd...>` | `--gpu <spec> [--sync <dir>] [--workdir <dir>] [--ttl 2h] [--on-finish poweroff\|keep] [--timeout <dur>] [--env=KEY=VALUE] --confirm-billing` | 须传 `--confirm-billing`；自动补/限制 TTL、GPU、磁盘、余额；**禁用 `--pull`/`--pull-to` 与 `--on-finish release`**；校验 `--sync` 本地路径；**结束后必须用 `ls --json` 验证 `shutdown`** |
| `deploy <repo>` | `--gpu <spec> \| --instance <id> [--branch <b>] [--dir <d>] [--setup <cmd>\|--no-setup] [--start <cmd>] [--detach] [--no-accel] [--no-stock-check] [--ttl 2h] [--on-finish poweroff\|keep] [--env=KEY=VALUE] --confirm-billing` | 须传 `--confirm-billing`；自动补/限制 TTL 等（注：复用 `--instance` 时上游不检查余额）；禁用 `--git-token` 与 `--on-finish release`；隔离本机 `GITHUB_TOKEN`；非 `--detach` 结束后须用 `ls --json` 核验 `shutdown` |
| `guard ttl <id> <dur>` | `--json` | 重设运行中实例的 TTL（上限受 `maxTtl` 限制；延长计费须经用户确认，**并检查返回 `inInstanceTimer` 是否为 `true`**） |
| `guard idle <id>` | `[--threshold 5] [--samples 6] [--interval 1m] [--dry-run]` | 持续采样 `nvidia-smi` GPU 利用率，闲置自动关机 |
| `guard sweep` | `--json` | **写操作（会关机）**：立即关闭本机台账中已超过 TTL 且仍在运行的实例 |
| `image save <id> <name>` | `--json` | 将实例系统盘保存为私有镜像（不含 `/root/autodl-tmp` 数据盘） |

### 文件与队列传输

| 命令 | 说明 |
|---|---|
| `files mkdir <id> <remote>` | 在实例上创建目录（禁止 `--start`） |
| `files mv <id> <from> <to>` | 同端移动/改名，不覆盖已有目标（禁止 `--start`） |
| `queue add <id> <src> <dst> [--download] [--sync] [--checksum] --wait` | **唯一允许的安全下载通道**（亦支持大文件上传）：带 `safeName` 路径安全检查、断点续传和 SHA-256 校验。注意：下载会保留 `<src>` 基名（如 `/remote/outputs` 到 `./outputs` 会写入 `./outputs/outputs`，想落盘为 `./outputs` 请传 `.`），且下载目标必须位于当前项目工作目录内；若目标已有同名文件会以退出码 `1` 停在 `conflict` 状态；**完成后务必检查 `queue ls --json` 中 `result.skipped` 无异常跳过**（全新非 `--sync` 下载应为 `[]`，`--sync` 或续传也会包含未变更文件） |
| `queue resume <jobId>` / `queue cancel <jobId>` / `queue resolve <jobId> <overwrite\|skip\|keep-both> [--all]` | 恢复、取消或解决队列文件冲突（`resume`/`resolve` 执行前会重新校验持久化记录中的本地路径安全性） |
| `push <id> <local> [remote]` | SFTP 上传（默认目标 `/root/autodl-tmp/autodl-cli`，自动忽略 `.git`/`node_modules`/`.venv`；禁止 `--start` 与敏感目录上传；多忽略规则请重复传 `--ignore=*.tmp --ignore=*.log`） |

> **多值参数规范写法**：`--env=KEY=VALUE`、`--region=westDC3`、`--ignore=*.tmp` 在重复指定时每次携带一个值（例如 `--env=HF_HOME=/root/autodl-tmp/hf --env=CUDA_VISIBLE_DEVICES=0`）；wrapper 会以规范 `--opt=value` + `--` 位置参数形式转发给上游 CLI。

## 3. 代码层强制拦截的命令、参数与环境

- **拦截的命令**（返回 `GUARD_BLOCKED`，退出码 `5`）：
  `pull`（缺少 SFTP 文件名路径穿越校验）、`files rm`、`guard cancel`、`ssh`、`tui`、`mcp`、`login`、`logout`（若 `policy.json` 设 `allowRelease: false` 也会拦截 `rm`/`release`）。
- **拦截的参数**：
  `--token`、`--base-url`、`--no-sweep`、`--show-password`、`--git-token`、`--on-finish release`、`rm --force`、`run --pull`、`run --pull-to`，`exec`/`push`/`files` 上的 `--start`，以及未知参数、重复单值参数、组合短参数（如 `-y-force`）、`-` 开头选项值与混合参数 `--help`。
- **子进程环境变量白名单**：
  子进程仅继承 `PATH`/`USER`/`LOGNAME`/`SHELL`/`TERM`/`LANG`/`LC_ALL`/`LC_CTYPE`/`TMPDIR`/`TZ`/`NO_COLOR`/`FORCE_COLOR`/`COLORTERM`，强制固定 `HOME` 为系统真实主目录、`AUTODL_CONFIG_DIR` 为真实主目录下的 `~/.config/autodl-cli`、`AUTODL_BASE_URL=https://api.autodl.com`，彻底剥离 `NODE_OPTIONS`、`NODE_EXTRA_CA_CERTS`（企业 TLS 拦截代理环境需留意）、`XDG_CONFIG_HOME`、`AUTODL_NO_SWEEP`、`AUTODL_MIN_BALANCE`、代理变量及宿主 `GIT_TOKEN`/`GITHUB_TOKEN`/`GITEE_TOKEN`。

## 4. 内置 Pro GPU 规格与可建地区

| 规格 ID | 常用别名 | 型号 | 显存 |
|---|---|---|---|
| `v-48g` | `4090`, `4090-48g` | 4090-48G | 48G |
| `4090D` | `4090d` | 4090D | 24G |
| `v-48g-350w` | `3090`, `3090-48g` | 3090-48G | 48G |
| `v-32g-p` | `4080`, `4080s` | 4080(S)-32G | 32G |
| `5090-p` | `5090`, `5090-32g` | 5090-32G | 32G |
| `pro6000-p` | `pro6000` | PRO6000-96G | 96G |
| `h800` | `h800-80g` | H800-80G | 80G |

- **Pro 实例可创建地区**仅有 2 个：`westDC3`（西北B区）、`beijingDC2`（北京B区）。**强烈建议不传 `--region`，由 AutoDL 自动调度成功率最高**。

## 5. JSON 契约与退出码

```json
// 成功
{ "ok": true, "data": { ... } }

// 失败
{ "ok": false, "error": { "code": "GUARD_BLOCKED", "message": "...", "hint": "..." } }
```

> **重要提示（远程退出码透传）**：`exec`、`run`、`deploy` 会直接透传远端进程的退出码。因此退出码 `5`（或其他非零值）**可能来自远端脚本自身而非 `GUARD_BLOCKED` / `INSUFFICIENT_BALANCE`**。自动化脚本与 Agent 必须始终解析 stdout JSON 中的 `ok`、`error.code` 与 `data.exitCode`，切勿仅凭进程退出码推断失败原因。

| 退出码 | Error Code | 含义 |
|---:|---|---|
| `0` | — | 成功 |
| `1` | `GENERIC` / `API_ERROR` / `NETWORK` | 通用错误、上游接口错误、网络错误，或 `run`/`deploy` 收尾关机失败 |
| `2` | `USAGE` | 参数错误 |
| `3` | `AUTH_MISSING` / `AUTH_INVALID` | Token 未配置、失效或账号未实名认证 |
| `4` | `NOT_FOUND` | 实例或资源不存在 |
| `5` | `INSUFFICIENT_BALANCE` / `GUARD_BLOCKED` | 余额低于阈值或被 `autodl-safe` 安全护栏拦截（注意 `exec`/`run`/`deploy` 也可能透传远端退出码 `5`） |
| `6` | `NO_STOCK` | GPU 无库存（先去 `--region` 重试或查可复用实例；经用户确认后可换相近规格或用 `retry-create` 有上限轮询） |
| `7` | `TIMEOUT` | 等待开机或命令执行超时（须立即 `ls --json` 核查是否残留运行中实例） |
| `8` | `SSH_FAILED` | SSH/SFTP 连接失败 |
| `128+N`（如 `130`/`143`） | `INTERRUPTED` | 计费命令被信号终止（如 `130` = `SIGINT`、`143` = `SIGTERM`）；实例可能仍在运行计费，**须立即运行 `ls --json` 并 `stop <id>`** |
