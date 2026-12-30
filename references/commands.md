# AutoDL Safe CLI 命令与契约参考

所有命令均通过 `node <SKILL_ROOT>/scripts/autodl-safe.mjs <command> [options]` 执行，**Agent 调用时统一加 `--json`**。

## 1. 本地管理命令

| 命令 | 说明 |
|---|---|
| `doctor --json` | 检查 Node（>=22）、上游 `@minato-aqukin/autodl-cli`、Token 配置状态与护栏策略 |
| `policy --json` | 输出当前生效的安全护栏上限及策略文件路径（`~/.config/autodl-safe/policy.json`） |
| `auth status --json` | 检查是否已配置 Token 及来源（只显示脱敏预览 `abcd…wxyz`） |
| `auth set` | **仅由人类在本地终端运行**：无回显输入 Token 并存入 macOS Keychain（或 `--file` 存 `0600` 文件） |
| `auth clear` | **仅由人类在本地终端运行**：清除由 `autodl-safe` 保存的 Token |

## 2. 允许转发的上游命令

### 只读与目录查询

| 命令 | 常用参数 | 说明 |
|---|---|---|
| `account` | `--json` | 余额、代金券、累计消费与 `spendableYuan` |
| `whoami` | `--json` | Token 来源与余额 |
| `ls` | `--status running\|shutdown` | 列出账号下所有实例 |
| `info <id>` | `--json` | 实例详情、单价、资源占用与脱敏后的 SSH 信息（`--show-password` 已拦截） |
| `stock` | `--gpu <spec> --region <code...> --all` | 查询各地区弹性部署 GPU 库存（**仅供择优参考，不代表 Pro 必有货**） |
| `gpus` | `--json` | 内置 Pro GPU 规格列表（无需 Token） |
| `regions` | `--json` | 内置地区代码列表（无需 Token） |
| `images` | `--base` / `--page <n>` | 私有镜像列表；加 `--base` 查看内置公共基础镜像 |
| `guard list` | `--json` | 查看本机 TTL 实例台账（无需 Token） |
| `guard sweep` | `--json` | 立即关闭台账中已超过 TTL 且仍在运行的实例 |
| `files ls <id> [remote]` | `--json` | 列出远端目录（默认 `/root/autodl-tmp`，单层不递归） |
| `queue ls` | `--json` | 列出传输队列任务 |

### 生命周期与远程执行

| 命令 | 常用参数 | 护栏行为 |
|---|---|---|
| `create` | `--gpu <spec> [--num 1] [--image <uuid>] [--region <code...>] [--disk 0] [--name <name>] [--ttl 2h] --wait` | 自动补 `--ttl`（默认 `2h`，上限 `4h`）；`--num <= 1`；`--disk <= 100`；`--min-balance >= 5` |
| `start <id>` | `[--ttl 2h] [--start-command <cmd>] --wait` | 自动补 `--ttl` 并限制不超过 `maxTtl` |
| `stop <id>` | `--json` | 关机并校验状态确实离开 `running`/`starting`（返回 `stopped: true/false`） |
| `rm <id>` / `release <id>` | `--confirm-downloaded --confirm-no-reuse --yes --json` | **有条件释放（不可逆）**：须先 `stop` 处于 `shutdown` 状态；强制要求三个确认参数，禁用 `--force`（也可在 `policy.json` 设 `allowRelease: false` 彻底关闭） |
| `exec <id> <cmd...>` | `[--cwd <dir>] [--timeout 30m] [--env K=V] [--pty]` | 禁止 `--start`；默认走 `bash -lc` 登录 shell；透传远程退出码 |
| `run <cmd...>` | `--gpu <spec> [--sync <dir>] [--workdir <dir>] [--pull <remote>] [--pull-to <local>] [--ttl 2h] [--on-finish poweroff\|keep]` | 自动补/限制 TTL、GPU、磁盘、余额；禁止 `--on-finish release`；校验本地同步/下载路径 |
| `deploy <repo>` | `--gpu <spec> \| --instance <id> [--branch <b >] [--dir <d>] [--setup <cmd>\|--no-setup] [--start <cmd>] [--detach] [--ttl 2h]` | 自动补/限制 TTL 等；禁止 `--git-token` 与 `--on-finish release`；隔离本机 `GITHUB_TOKEN` |
| `guard ttl <id> <dur>` | `--json` | 重设运行中实例的 TTL（上限受 `maxTtl` 限制） |
| `guard idle <id>` | `[--threshold 5] [--samples 6] [--interval 1m] [--dry-run]` | 持续采样 `nvidia-smi` GPU 利用率，闲置自动关机 |
| `image save <id> <name>` | `--json` | 将实例系统盘保存为私有镜像（不含 `/root/autodl-tmp` 数据盘） |

### 文件与队列传输

| 命令 | 说明 |
|---|---|
| `files mkdir <id> <remote>` | 在实例上创建目录（禁止 `--start`） |
| `files mv <id> <from> <to>` | 同端移动/改名，不覆盖已有目标（禁止 `--start`） |
| `queue add <id> <src> <dst> [--download] [--sync] [--checksum] --wait` | **推荐用于目录下载/大文件传输**：带 `safeName` 路径安全检查、断点续传和 SHA-256 校验 |
| `queue resume <jobId>` / `queue cancel <jobId>` / `queue resolve <jobId> <overwrite\|skip\|keep-both> [--all]` | 恢复、取消或解决队列文件冲突 |
| `push <id> <local> [remote]` | SFTP 上传（默认目标 `/root/autodl-tmp/autodl-cli`，自动忽略 `.git`/`node_modules`/`.venv`） |
| `pull <id> <remote> [local]` | SFTP 下载（默认 `./autodl-output`；下载不可信远端目录时优先用 `queue add --download --wait`） |

## 3. 代码层强制拦截的命令与参数

- **拦截的命令**（返回 `GUARD_BLOCKED`，退出码 `5`）：
  `files rm`、`guard cancel`、`ssh`、`tui`、`mcp`、`login`、`logout`（若 `policy.json` 设 `allowRelease: false` 也会拦截 `rm`/`release`）
- **拦截的参数**：
  `--token`、`--base-url`、`--no-sweep`、`--show-password`、`--git-token`、`--on-finish release`、`rm --force`，以及 `exec`/`push`/`pull`/`files` 上的 `--start`。
- **剥离的环境变量**：
  子进程启动前自动清除 `AUTODL_BASE_URL`、`AUTODL_NO_SWEEP`、`AUTODL_MIN_BALANCE`、`GIT_TOKEN`、`GITHUB_TOKEN`、`GITEE_TOKEN`。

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

| 退出码 | Error Code | 含义 |
|---:|---|---|
| `0` | — | 成功 |
| `1` | `GENERIC` / `API_ERROR` / `NETWORK` | 通用错误、上游接口错误、网络错误，或 `run`/`deploy` 收尾关机失败 |
| `2` | `USAGE` | 参数错误 |
| `3` | `AUTH_MISSING` / `AUTH_INVALID` | Token 未配置、失效或账号未实名认证 |
| `4` | `NOT_FOUND` | 实例或资源不存在 |
| `5` | `INSUFFICIENT_BALANCE` / `GUARD_BLOCKED` | 余额低于阈值或被 `autodl-safe` 安全护栏拦截 |
| `6` | `NO_STOCK` | GPU 无库存（换规格或去掉 `--region` 重试） |
| `7` | `TIMEOUT` | 等待开机或命令执行超时 |
| `8` | `SSH_FAILED` | SSH/SFTP 连接失败 |
