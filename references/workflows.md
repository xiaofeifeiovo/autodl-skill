# AutoDL 常用工作流与排障指南

> **Shell 调用约定**：将下文中的 `<SKILL_ROOT>` 替换为 `SKILL.md` 所在目录的**带引号绝对路径**，直接执行 `node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ...`（不要使用 `CLI="node ..."` + `$CLI`，zsh 默认不做变量分词）。
>
> **计费确认提醒**：执行任何 `create`、`retry-create`、`start`、`run`、`deploy` 之前，必须先向用户展示操作类型、GPU 规格/卡数、TTL、结束后动作与当前余额并获明确确认，再附加 `--confirm-billing`。

## 工作流 1A：纯计算一次性任务（无需回传文件，跑完自动关机）

适合仅需查看 stdout/stderr 或将结果推送到外部存储（如 W&B/OSS）的任务：

```bash
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" run \
  "python eval.py --epochs 3" \
  --gpu 4090D \
  --sync ./project \
  --ttl 2h \
  --timeout 90m \
  --confirm-billing \
  --json

# 无论 run 返回成功、报错还是被中断，务必执行 ls --json 核验实例已严格进入 shutdown！
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json
```

## 工作流 1B：带产物回传的一次性任务（安全下载 + 核验 + 关机）

> `pull` 与 `run --pull`/`--pull-to` 因上游缺少 SFTP 文件名穿越校验已被拦截，带产物下载的任务统一采用 `--on-finish keep` + `queue add --download --checksum --wait`：

```bash
# 1. 运行任务（完成后暂时保持开机以便安全拉取产物，仍有 --ttl 兜底）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" run \
  "python train.py --epochs 3 --out /root/autodl-tmp/autodl-cli/outputs" \
  --gpu 4090D \
  --sync ./project \
  --on-finish keep \
  --ttl 2h \
  --timeout 90m \
  --confirm-billing \
  --json

# 2. 安全下载产物到当前工作目录内（注意 basename 行为：目标传 `.` 会落盘为 `./outputs`；传 `./outputs` 会落盘为 `./outputs/outputs`）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" queue add \
  <id> /root/autodl-tmp/autodl-cli/outputs . \
  --download --checksum --wait --json

# 3. 必须检查 queue ls --json 中该任务的 result.skipped 为空数组 []（防止静默跳过符号链接）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" queue ls --json

# 4. 对照远端核验文件齐全非空
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" files ls <id> /root/autodl-tmp/autodl-cli/outputs --json

# 5. 立即关机，并通过 ls --json 严格确认 status === "shutdown"
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" stop <id> --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json
```

## 工作流 2：多步骤调试（开卡 → 上传 → 分步执行 → 回传 → 关机）

```bash
# 1. 开卡并等就绪（务必 --wait，不要指定 --region；须先获用户确认）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" create \
  --gpu 4090 --ttl 2h --name exp-run --wait --confirm-billing --json

# 2. 上传项目到数据盘
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" push \
  <id> ./project /root/autodl-tmp/project --json

# 3. 远程检查 GPU 与运行命令（--cwd 切到项目目录，--env 采用 --env=KEY=VALUE）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" exec <id> "nvidia-smi" --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" exec <id> \
  "pip install -r requirements.txt && python eval.py" \
  --cwd /root/autodl-tmp/project \
  --env=HF_HOME=/root/autodl-tmp/hf-cache \
  --timeout 45m \
  --json

# 4. 安全回传结果目录（目标传 `.` 会创建 `./outputs`；传 `./outputs` 会落盘为 `./outputs/outputs`）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" queue add \
  <id> /root/autodl-tmp/project/outputs . \
  --download --checksum --wait --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" queue ls --json

# 5. 无后续操作时立即关机，并用 ls --json 确认 status === "shutdown"
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" stop <id> --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json

# 6.（可选）若全部产物已核验（queue ls skipped: [] + 远端对照），确认不再复用并获用户授权，
#    且 ls --json 已确认 status === "shutdown" 后再释放：
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" rm <id> \
  --confirm-downloaded --confirm-no-reuse --yes --json
```

## 工作流 3：复用之前已关机的实例（省去重装环境）

已关机的实例磁盘完整保留（注意：AutoDL 连续关机超过 15 天会被平台回收释放）：

```bash
# 1. 确认实例 ID 与状态
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json

# 2. 获用户确认后带 TTL 开机并等就绪；务必检查返回 JSON 中 data.inInstanceTimer === true
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" start <id> \
  --ttl 2h --wait --confirm-billing --json

# 若 inInstanceTimer 为 false（仅本机台账生效，实例内定时器未装上），立刻重设 TTL：
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" guard ttl <id> 2h --json

# 3. 同步改动并执行
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" push <id> ./project /root/autodl-tmp/project --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" exec <id> "python train.py" \
  --cwd /root/autodl-tmp/project --json

# 4. 用完关机，并用 ls --json 确认 status === "shutdown"
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" stop <id> --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json
```

## 工作流 4：部署公开 Git 仓库

> 注意：`autodl-safe` 默认屏蔽本机 `GITHUB_TOKEN`/`GIT_TOKEN`/`GITEE_TOKEN` 与 `--git-token`，因此 `deploy` 默认仅面向公开仓库；私有仓库请先在本地克隆后再通过 `run --sync` 或 `push` 上传。

```bash
# 首次部署（结束后默认关机保留环境；须先获用户确认）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" deploy owner/repo \
  --gpu 4090D --start "python benchmark.py" --ttl 2h --confirm-billing --json

# 验证实例已严格进入 shutdown（若使用经用户批准的 --detach，cleanup.stopped 会为 false）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json

# 后续复用同一台实例（开机 -> git pull -> 重跑 -> 关机）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" deploy owner/repo \
  --instance <id> --start "python benchmark.py" --ttl 2h --confirm-billing --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json
```

## 工作流 5：数据下载完毕且不再复用 → 安全释放实例

仅在**全部所需数据已下载到本地核验无误**且**确认不再复用该实例（并获用户明确授权）**时执行：

```bash
# 1. 安全下载产物并校验
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" queue add \
  <id> /root/autodl-tmp/project/outputs . \
  --download --checksum --wait --json

# 2. 检查 queue ls --json 中对应任务的 result.skipped 为 []（防止跳过符号链接导致遗漏）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" queue ls --json

# 3. 对照远端文件列表与本地文件，确认关键产物均存在且非空
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" exec <id> \
  "find /root/autodl-tmp/project/outputs -maxdepth 3 -ls" --json

# 4. 先关机，再循环检查 ls --json 直至 status 严格等于 "shutdown"（禁止 --force）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" stop <id> --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json

# 5. 确认 status === "shutdown" 后执行有条件释放
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" rm <id> \
  --confirm-downloaded --confirm-no-reuse --yes --json
```

## 工作流 6：云端无余量（`NO_STOCK`）→ 有上限自动轮询抢卡（`retry-create`）

> 仅在去掉 `--region` 重试仍无余量、无可复用已关机实例、且**用户明确选择自动轮询或本轮已授权候选列表**后使用。
>
> **前台命令超时提示**：默认 `--max-wait 10m` 加上 `--wait`（最长 `10m`）可能超过多数 Agent 客户端的前台 Bash 工具超时（常见 2m 默认 / 10m 上限；超时强杀 `SIGKILL` 会跳过一切清理）。在 Agent 环境下请优先**使用后台模式运行**，或**调小 `--max-wait`（如 `90s`–`3m`）并去掉 `--wait`**（拿到 `uuid` 后再分步 `ls --json` 观察开机）。另外 `--max-wait` 仅约束发起新尝试，单次在途建卡 HTTP 请求（上游超时 30s）可能使实际总耗时略高于上限。

```bash
# 场景 A：单卡规格有上限轮询（后台模式可用 10m + --wait；前台受限工具建议缩短 --max-wait 且可去掉 --wait）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" retry-create \
  --gpu 4090D \
  --interval 15s \
  --max-wait 3m \
  --ttl 2h \
  --confirm-billing \
  --json

# 场景 B：按优先级轮询多个已获授权的相近显存备选规格（同轮内按顺序尝试，满轮后带 ±20% 抖动退避；后台运行可加 --max-wait 10m --wait）
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" retry-create \
  --gpu-candidates 4090D,4090,3090 \
  --interval 20s \
  --max-wait 10m \
  --ttl 2h \
  --wait \
  --confirm-billing \
  --json

# 若 retry-create 因非 NO_STOCK 错误（如 TIMEOUT/NETWORK）、宿主机超时或中断退出，务必立即核查是否有残留实例！
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json
```

## 工作流 7：超时实例兜底清理

```bash
# 查看本地台账记录
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" guard list --json

# 手动立即清理所有超时仍在计费的实例
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" guard sweep --json

# 核验所有实例当前真实状态
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json
```

## AutoDL 平台常见坑位与排障

1. **绝不盲信单次 `stopped: true` 或异常返回（含宿主超时强杀）**：
   - 上游 `stop` 在状态查询失败时可能仍返回 `stopped: true, status: "unknown"`（退出码 0）；`run`/`deploy` 报错或中断时 JSON 可能不含 `data.cleanup` 和实例 ID；宿主机/工具超时发送的 `SIGKILL` 无法被 wrapper 捕获，可能遗留后台 `run` 进程或仍在计费的实例。
   - **唯一可靠标准**：每次 `stop`、`run`、`deploy` 或任意计费命令失败/超时/中断后，**重试前必须立即运行 `ls --json`** 确认实例 `status === "shutdown"`；若为 `"shutting_down"` 则稍等再查，若仍在 `"running"` 则补发 `stop <id> --json`。
2. **`inInstanceTimer: false`（定时器未写入实例内部）**：
   - `start` 与 `guard ttl` 在 SSH 短暂失败时仍可能成功返回，但 `data.inInstanceTimer` 为 `false`（只有本机台账记录，若本机离线/休眠则不会自动关机）。
   - 解决：立刻重试 `guard ttl <id> <dur> --json` 直到 `inInstanceTimer: true`，否则不要无人值守离开，应先 `stop <id>`。
3. **`queue add --download` 的基名保留、同名冲突与符号链接跳过**：
   - `queue add <id> /root/autodl-tmp/project/outputs ./outputs --download` 会把远端目录基名 `outputs` 放进目标目录，最终路径是 `./outputs/outputs`；希望落盘到 `./outputs` 时，本地目标应传 `.`。
   - **重复下载同名冲突**：若目标目录已存在同名文件（且未加 `--sync`），`queue add --wait` 会以退出码 `1` 停在 `conflict` 状态。用 `queue ls --json` 拿到 `jobId`，再用 `queue resolve <jobId> overwrite|skip|keep-both --all --json` 处理并等待完成（`resolve`/`resume` 前会重新校验持久化任务路径）。
   - **`result.skipped` 核验**：`queue` 会跳过远端符号链接并仍将任务标记为 `completed`，且 `queue add --wait` 输出不显示 `result.skipped`、`--checksum` 只校验实际传输的文件。释放实例前务必运行 `queue ls --json`：全新非 `--sync` 下载要求 `result.skipped` 为 `[]`；若使用了 `--sync` 或续传，`result.skipped` 也会包含未变更文件，须逐项确认无符号链接或异常跳过，并对照远端文件列表复核。
4. **`NO_STOCK`（退出码 6）**：
   - `stock` 返回的是弹性部署库存，与 Pro 实例实际余量不严格一致；
   - **标准处理顺序**：
     1. 若传了 `--region`，先去掉 `--region` 同规格重试一次（不增加费用）；
     2. 查 `ls --json` 看是否有显存足够的已关机实例可直接 `start` 复用；
     3. 向用户说明当前无余量并给出选项：① 结合 `gpus --json` 选 2–3 个相近显存备选（严禁擅自升级更贵规格）；② 复用已有实例；③ 使用 `retry-create` 有上限轮询（默认 `15s` 间隔、`10m` 上限，硬限 `10s–30m`，支持 `--gpu` 或 `--gpu-candidates`）；④ 暂缓；
     4. 注意非幂等与超时保护：`retry-create` 只对精确 `NO_STOCK`（退出码 6）重试，遇 `TIMEOUT`/`NETWORK`/`API_ERROR` 等立即中止；`--max-wait` 仅约束发起新尝试（单次在途 HTTP 建卡请求可能略超上限），且 Agent 前台工具超时可能触发 `SIGKILL` 跳过清理，建议后台运行或缩短 `--max-wait`；任何异常、超时或中断退出后**必须先运行 `ls --json`** 核查有无残留新实例。
5. **`AUTH_INVALID`（退出码 3）**：
   - 可能是 Token 过期、重置，或 AutoDL 账号尚未完成实名认证（官方开放 API 要求先实名）；
   - 提示用户检查实名状态并在本地终端重新运行 `auth set`。
6. **系统盘满（30 GB 限制）**：
   - AutoDL 系统盘 `/root` 固定 30 GB，模型权重、数据集和缓存（`HF_HOME`、`PIP_CACHE_DIR`）应放 `/root/autodl-tmp/`；
   - 可在 `exec` / `run` / `deploy` 中传入 `--env=HF_HOME=/root/autodl-tmp/hf-cache`。
7. **保存镜像（`image save`）不含数据盘**：
   - `image save` 只打包系统盘 `/root`（适合保存 conda 环境），不会包含 `/root/autodl-tmp/` 下的代码与数据。
8. **非交互命令找不到 `python`/`conda`**：
   - `exec` 默认通过 `bash -lc` 登录 shell 执行，已自动加载 `/root/miniconda3/bin`；如使用自定义虚拟环境，先 `source <venv>/bin/activate` 或指定完整路径。
