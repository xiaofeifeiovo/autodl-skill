# AutoDL 常用工作流与排障指南

以下示例中 `CLI="node <SKILL_ROOT>/scripts/autodl-safe.mjs"`。

## 工作流 1：一次性跑完就关机（首选）

适合训练脚本、评测、批量推理等明确起止的任务，异常或中断都会自动触发关机：

```bash
$CLI run "python train.py --epochs 3 --out /root/autodl-tmp/autodl-cli/out" \
  --gpu 4090D \
  --sync ./project \
  --pull /root/autodl-tmp/autodl-cli/out \
  --pull-to ./autodl-output \
  --ttl 2h \
  --timeout 90m \
  --json
```

检查要点：
- `data.exitCode === 0` 表示远端命令成功；
- `data.cleanup.stopped === true && data.cleanup.error === null` 表示实例已确认关机；
- 若 `data.cleanup.error` 非空，立刻补发 `$CLI stop <instanceUuid> --json`。

## 工作流 2：多步骤调试（开卡 → 上传 → 分步执行 → 回传 → 关机）

```bash
# 1. 开卡并等就绪（务必 --wait，不要指定 --region）
$CLI create --gpu 4090 --ttl 2h --name exp-run --wait --json

# 2. 上传项目到数据盘
$CLI push <id> ./project /root/autodl-tmp/project --json

# 3. 远程检查 GPU 与运行命令（--cwd 切到项目目录）
$CLI exec <id> "nvidia-smi" --json
$CLI exec <id> "pip install -r requirements.txt && python eval.py" \
  --cwd /root/autodl-tmp/project --timeout 45m --json

# 4. 安全回传结果目录（优先用 queue add --download --checksum --wait）
$CLI queue add <id> /root/autodl-tmp/project/outputs ./outputs --download --checksum --wait --json

# 5. 无后续操作时立即关机并校验 stopped: true
$CLI stop <id> --json

# 6.（可选）若所有产物已核验完整且确认之后不再复用该实例，等待进入 shutdown 后释放：
$CLI rm <id> --confirm-downloaded --confirm-no-reuse --yes --json
```

## 工作流 3：复用之前已关机的实例（省去重装环境）

已关机的实例磁盘完整保留（注意：AutoDL 连续关机超过 15 天会被平台回收释放）：

```bash
# 1. 确认实例 ID 与状态
$CLI ls --json

# 2. 带 TTL 开机并等就绪
$CLI start <id> --ttl 2h --wait --json

# 3. 同步改动并执行
$CLI push <id> ./project /root/autodl-tmp/project --json
$CLI exec <id> "python train.py" --cwd /root/autodl-tmp/project --json

# 4. 用完关机
$CLI stop <id> --json
```

## 工作流 4：部署公开 Git 仓库

> 注意：`autodl-safe` 默认屏蔽本机 `GITHUB_TOKEN`/`GIT_TOKEN` 与 `--git-token`，因此 `deploy` 默认仅面向公开仓库；私有仓库请先在本地克隆后再通过 `run --sync` 或 `push` 上传。

```bash
# 首次部署（自动探测 environment.yml / requirements.txt / pyproject.toml / package.json，结束后自动关机保留环境）
$CLI deploy owner/repo --gpu 4090D --start "python benchmark.py" --ttl 2h --json

# 后续复用同一台实例（开机 -> git pull -> 重跑 -> 关机）
$CLI deploy owner/repo --instance <id> --start "python benchmark.py" --ttl 2h --json
```

## 工作流 5：数据下载完毕且不再复用 → 安全释放实例

仅在**全部所需数据已下载到本地核验无误**且**确认不再复用该实例（并获用户同意）**时执行：

```bash
# 1. 确认所有产出已下载并校验
$CLI queue add <id> /root/autodl-tmp/project/outputs ./outputs --download --checksum --wait --json

# 2. 先关机（确保停止计费且达到 shutdown 状态；禁止使用 --force）
$CLI stop <id> --json

# 3. 确认状态已变为 shutdown 后再释放（若仍在 shutting_down，稍等几秒用 ls/info 确认后再试）
$CLI rm <id> --confirm-downloaded --confirm-no-reuse --yes --json
```

## 工作流 6：超时实例兜底清理

```bash
# 查看本地台账记录
$CLI guard list --json

# 手动立即清理所有超时仍在计费的实例
$CLI guard sweep --json
```

## AutoDL 平台常见坑位与排障

1. **`NO_STOCK`（退出码 6）**：
   - `stock` 返回的是弹性部署库存，与 Pro 实例实际余量不严格一致；
   - 解决：不要指定 `--region`，或切换同类显存 GPU（例如 `4090D` ↔ `4090` ↔ `3090` ↔ `4080`）。
2. **`AUTH_INVALID`（退出码 3）**：
   - 可能是 Token 过期、重置，或 AutoDL 账号尚未完成实名认证（官方开放 API 要求先实名）；
   - 提示用户检查实名状态并在本地终端重新运行 `auth set`。
3. **系统盘满（30 GB 限制）**：
   - AutoDL 系统盘 `/root` 固定 30 GB，模型权重、数据集和缓存（`HF_HOME`、`PIP_CACHE_DIR`）应放 `/root/autodl-tmp/`；
   - 可在 `exec` 中传入 `--env HF_HOME=/root/autodl-tmp/hf-cache`。
4. **保存镜像（`image save`）不含数据盘**：
   - `image save` 只打包系统盘 `/root`（适合保存 conda 环境），不会包含 `/root/autodl-tmp/` 下的代码与数据。
5. **非交互命令找不到 `python`/`conda`**：
   - `exec` 默认通过 `bash -lc` 登录 shell 执行，已自动加载 `/root/miniconda3/bin`；如使用自定义虚拟环境，先 `source <venv>/bin/activate` 或指定完整路径。
6. **关机返回 `stopped: false`**：
   - 实例刚启动还未完全就绪时，单次 `power_off` 可能未立即生效；等待 10–20 秒后再次执行 `stop <id> --json` 直到 `stopped: true`。
