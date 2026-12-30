---
name: autodl
description: >-
  当用户需要管理 AutoDL 云 GPU 实例、查询余额或 GPU 库存、租卡运行训练/推理任务、
  远程执行命令、部署代码仓库或与实例互传文件时使用。通过内置安全薄封装 CLI
  （scripts/autodl-safe.mjs）调用官方开放 API，使用 macOS Keychain / 0600 隔离文件保存凭证，
  无需配置 MCP Server，兼容 AGY、Codex 与 Claude Code。
---

# AutoDL GPU 管理 Skill（安全 CLI 版）

本 Skill 通过代码层安全薄封装 [`scripts/autodl-safe.mjs`](./scripts/autodl-safe.mjs) 管理 AutoDL GPU 实例，不依赖 MCP，所有操作均为透明、可审计、可 `--json` 解析的命令行调用。

> **Shell 调用约定（兼容 zsh / bash）**：下文命令中的 `<SKILL_ROOT>` 请替换为本 `SKILL.md` 所在目录的**带引号绝对路径**，每次直接执行 `node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ...`（**不要**定义 `CLI="node ..."` 后用 `$CLI`，zsh 默认不做变量分词会报错）。

## 安全与成本铁律（必须遵守）

1. **严禁接触或索要明文 Token**：禁止读取 `~/.config/autodl-safe/`、`~/.config/autodl-cli/`、Keychain 或让用户在聊天中粘贴 Token。若 `doctor` 提示未配置凭证，直接告知用户在其本地终端运行：
   ```bash
   node "<SKILL_ROOT>/scripts/autodl-safe.mjs" auth set
   ```
   > **安全边界说明**：`autodl-safe` 在同用户共享 Shell 环境下提供的是防误操作、防超支、防误删、防 Token 泄露进仓库/对话/argv 的代码层护栏，并非 OS/VM 级强制沙箱；Agent 仍必须严格遵守本规则，不得绕过封装。
2. **只调用 `autodl-safe.mjs`，除 `<cmd> --help` 外始终加 `--json`**：禁止绕过封装直接调用原始 `autodl` 或 `/usr/bin/security`，禁止尝试修改 `~/.config/autodl-safe/policy.json`。`--json` 模式下 stdout 为纯 JSON（`{"ok": true, "data": ...}` 或 `{"ok": false, "error": ...}`）；查看子命令帮助时仅传 `<cmd> --help`（不混用 `--json`）。
   - 注意：`exec`、`run`、`deploy` 会**透传远端进程退出码**（例如退出码 `5` 可能来自远端命令，而非 `GUARD_BLOCKED` / `INSUFFICIENT_BALANCE`），务必以 stdout JSON 中的 `ok`、`error.code` 与 `data.exitCode` 为准。
3. **计费前必须获用户明确确认（硬规则）**：
   - 在执行**任何会启动或维持计费的命令（`create`、`retry-create`、`start`、`run`、`deploy`）之前**，除非用户在本轮对话中已经明确指定了全部关键参数并直接授权开机，否则**必须先向用户列出并获得明确同意**：
     - 操作类型（新建实例 / 自动轮询抢卡 vs 开启已有实例）
     - GPU 规格与卡数（`--gpu` / `--gpu-candidates` / `--num`）
     - TTL 自动关机时长（`--ttl`）与结束后动作（`poweroff` / `keep` / `--detach`）
     - 当前账户余额（来自 `account --json`）与大致计费意识
   - 以下变更**必须重新征得用户确认**：改用不同/更贵的 GPU 规格重试、开启 `retry-create` 自动轮询或更改候选列表、使用 `guard ttl` 延长运行时长、使用 `deploy --detach`、或使用 `--on-finish keep` 保持运行。
   - 获得确认后，在 `create`、`retry-create`、`start`、`run`、`deploy` 上显式附加 `--confirm-billing`（代码层强制检查该确认开关）。
4. **实例生命周期、状态核验与成本原则（AutoDL 按开机时长计费，与是否使用 GPU 无关）**：
   - **按需开机，闲置即关机（不空转）**：
     - 正在执行计算、安装环境、上传/下载数据，或用户明确要求保持开机时，保持运行并始终带合理 `--ttl` 兜底（默认 `2h`，上限默认 `4h`）。
     - **检查 `inInstanceTimer`**：`start` 与 `guard ttl` 即使成功退出，也可能返回 `inInstanceTimer: false`（表示仅写入本机台账、实例内定时关机未生效）；若 `inInstanceTimer` 为 `false`，离开或无人值守前必须重试 `guard ttl <id> <dur> --json` 或先 `stop <id> --json`。
     - **绝不盲信单次返回里的 `stopped: true` 或 `cleanup.stopped === true`**：上游 `stop` 在状态查询失败时仍可能以退出码 `0` 返回 `stopped: true, status: "unknown"`，`run`/`deploy` 的 `cleanup.stopped` 亦未验证是否进入 `shutdown`。每次 `stop`、`run`、`deploy` 后，**必须执行 `ls --json` 验证该实例的 `status` 严格等于 `"shutdown"`**（若为 `"shutting_down"`，短暂轮询 `ls --json` 直至 `"shutdown"`）。
     - **异常与宿主超时兜底**：任何计费命令报错、超时或被中断（抛出异常时 JSON 不含 `data.cleanup` 且可能不含实例 ID；尤其是宿主机/工具超时发出的 `SIGKILL` 无法被 wrapper 捕获，可能遗留后台 `run` 进程或仍在运行的实例），**重试前必须先执行 `ls --json`** 排查是否有已创建/仍在运行的实例，如有则执行 `stop <id> --json` 直至 `ls --json` 确认为 `"shutdown"`。
   - **保留复用 vs 释放销毁**：
     - **后续还会复用**该实例环境或数据盘：只执行 `stop <id>` 并通过 `ls --json` 确认 `"shutdown"` 即可（停止计费、保留磁盘；AutoDL 连续关机超 15 天会被平台回收）。
     - **数据已全部下载完毕，且确认之后不再打开该实例**：按以下四步**安全释放实例**：
       1. 用 `queue ls --json` 核验下载任务的 `result.skipped`（`queue` 会跳过符号链接但仍报告 `completed`，且 `queue add --wait` 输出不含 `result.skipped`，`--checksum` 仅覆盖实际传输的文件）：**全新非 `--sync` 下载应为 `[]`**；若使用 `--sync` 或续传，`result.skipped` 也会包含本地未变更文件，须逐项确认其中没有异常/符号链接被跳过；
       2. 对照远端目录列表（`files ls` 或 `exec <id> "find ..."`）逐项核验本地已下载文件存在且非空（注意：`queue add <id> /root/autodl-tmp/project/outputs ./outputs --download` 会保留基名并落盘到 `./outputs/outputs`；若想落盘到 `./outputs`，本地目标传 `.`；若重复下载到已有同名文件，队列会以退出码 `1` 停在 `conflict` 状态，用 `queue resolve <jobId> overwrite|skip|keep-both [--all] --json` 处理）；
       3. 确认之后不再复用该实例（若用户本轮未事先明确授权「下载完就释放」，执行释放前须先向用户确认一次）；
       4. 先执行 `stop <id> --json` 并**等待 `ls --json` 确认 `status` 严格变为 `"shutdown"`**（代码层禁止 `rm --force`），随后再执行有条件释放：`rm <id> --confirm-downloaded --confirm-no-reuse --yes --json`。
5. **安全传文件与开机约束**：
   - **`pull` 与 `run --pull` / `--pull-to` 已被代码护栏禁用**（上游实现缺少 SFTP 文件名路径穿越校验）。下载远端文件/目录**一律使用** `queue add <id> <remote> <local> --download --checksum --wait --json`；下载目标必须位于当前项目工作目录内（禁止指向主目录、`/`、敏感路径、`~/.*` 或 `<SKILL_ROOT>`；为兼容 T3 Code / Codex 工作区，仅放行 `~/.t3/worktrees/*`、`~/.t3/scratch/*` 与 `~/.codex/worktrees/*` 内的具体项目目录）。
   - 不要在 `exec`/`push`/`files` 上加 `--start`（已拦截，因不带 TTL）；需开机请先征得用户确认后执行 `start <id> --ttl 2h --wait --confirm-billing --json`。
   - 远程递归删除（`files rm`）已由代码护栏禁止。
   - 代码与大文件统一放数据盘 `/root/autodl-tmp/`（系统盘 `/root` 仅 30 GB）。
6. **云端无余量（`NO_STOCK`，退出码 6）处理流程**：
   1. 若刚才传了 `--region`，先去掉 `--region` 同规格重试一次（不增加费用，禁止无限重试）；
   2. 查 `ls --json` 看是否有显存足够的已关机实例可复用；
   3. 向用户汇报无余量，给出明确选项：**① 换备选卡**（结合 `gpus --json` 给 2–3 个相近显存备选，严禁擅自升级更贵规格）；**② 复用已有实例**；**③ 开启有上限自动轮询重试（`retry-create`，默认间隔 `15s`、总上限 `10m`）**；**④ 暂缓**；
   4. 仅当用户明确选择自动重试或本轮已事先授权备选列表时，调用 `retry-create`（支持 `--gpu <spec>` 或 `--gpu-candidates <a,b,c>`，须带 `--confirm-billing`）；**注意宿主超时限制**：默认 `--max-wait 10m` 叠加 `--wait`（最长 `10m`）会超过多数 Agent 前台命令超时（常见 2m 默认 / 10m 上限，超时 `SIGKILL` 无法触发清理），执行前须使用客户端的**后台命令模式**，或缩短 `--max-wait`（如 `90s`–`5m`）并/或去掉 `--wait` 改为后续自行轮询 `ls --json`；若 `retry-create` 因非 `NO_STOCK` 错误、超时或中断退出，**立即运行 `ls --json`** 核查有无残留实例。

## 标准执行步骤

### 第 0 步：环境与状态预检（开卡前必做）

```bash
# 1. 检查 Node、锁定上游 CLI (0.3.1)、凭证与当前护栏上限
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" doctor --json

# 2. 查看已有实例（优先复用已存在实例，避免重复开卡）与账号余额
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ls --json
node "<SKILL_ROOT>/scripts/autodl-safe.mjs" account --json
```

若 `doctor` 返回 `ready: false`：
- 上游 CLI 缺失或版本不符 → 提示用户在 `<SKILL_ROOT>` 运行 `npm ci`；
- 凭证未配置 → 提示用户在终端自行运行 `auth set`（切勿让用户把 Token 发到对话中）。

### 第 1 步：按场景选择命令

所有命令均通过 `node "<SKILL_ROOT>/scripts/autodl-safe.mjs" ... --json` 执行（计费命令须先获用户确认并加 `--confirm-billing`）：

| 场景 | 推荐命令（统一加 `--json`） |
|---|---|
| 查看余额 / 实例列表 / 详情 | `account` / `ls` / `info <id>` |
| 查看 GPU 规格 / 地区 / 库存 | `gpus` / `regions` / `stock [--gpu 4090]` |
| **纯计算一次性任务（无需回传文件）** | `run "<cmd>" --gpu 4090 --sync ./src --ttl 2h --confirm-billing`（默认 `--on-finish poweroff`） |
| **需回传产物的任务（安全下载）** | `run "<cmd>" --gpu 4090 --sync ./src --on-finish keep --ttl 2h --confirm-billing` → `queue add <id> <remote> ./outputs --download --checksum --wait` → `queue ls` 核验 `skipped: []` → `stop <id>` → `ls` 核验 `shutdown` |
| 长期调试：建卡 → 执行 → 关机 | `create --gpu 4090 --ttl 2h --wait --confirm-billing` → `push` / `exec` → `stop <id>` → `ls` 核验 `shutdown` |
| 云端无余量：有上限轮询抢卡 | `retry-create (--gpu 4090D \| --gpu-candidates 4090D,4090,3090) [--interval 15s] [--max-wait 10m] --ttl 2h [--wait] --confirm-billing`（仅获用户授权后使用；前台超时短时请后台运行或缩短 `--max-wait` / 去掉 `--wait`；异常或中断退出须 `ls` 核查） |
| 复用已有已关机实例 | `start <id> --ttl 2h --wait --confirm-billing`（检查 `inInstanceTimer`）→ `exec <id> "<cmd>"` → `stop <id>` → `ls` 核验 `shutdown` |
| 部署公开 Git 仓库 | `deploy owner/repo --gpu 4090 --start "<cmd>" --ttl 2h --confirm-billing` → `ls` 核验 `shutdown` |
| 续传/安全目录传输 | `queue add <id> <src> <dst> [--download] [--sync] [--checksum] --wait` |
| 释放确认不再复用的已关机实例 | 先核验 `queue ls` + 本地文件 → `stop <id>` → `ls` 确认 `shutdown` → `rm <id> --confirm-downloaded --confirm-no-reuse --yes` |
| 清理本地台账中超时实例 | `guard sweep` |

### 第 2 步：收尾验证

在向用户汇报任务完成前，确认：
- 如使用了经用户批准的 `deploy --detach`（后台常驻服务 intentionally 返回 `cleanup.stopped: false`），或用户明确要求保持开机以继续后续操作：确认实例带有合理 `--ttl` 且 `inInstanceTimer: true`，并明确告知用户当前实例仍在运行计费；
- 否则必须确认实例已停止计费：
  - 先检查 `run`/`deploy` 的 `data.cleanup.error === null` 或执行 `stop <id> --json`；
  - **随后必须执行 `ls --json`，确认该实例 `status === "shutdown"`**（如为 `"shutting_down"`，短暂等待后再次 `ls --json` 直到 `"shutdown"`）；
- 若全部数据已按四步清单下载核验且确认不再复用：在 `ls --json` 确认 `"shutdown"` 后执行 `rm <id> --confirm-downloaded --confirm-no-reuse --yes --json`（如未事先授权，先停机确认 `"shutdown"` 再询问用户是否立即释放）；
- 汇报实例 ID、执行退出码（来自 JSON `data.exitCode`）、耗时、产物保存路径以及 `ls --json` 实测确认的当前实例状态（运行中 / 已关机 `shutdown` / 已释放）。

## 渐进式参考文档

按需阅读以下文档，不要一次性全部加载：

- 命令参数、GPU/地区目录、退出码与护栏清单：[references/commands.md](./references/commands.md)
- 端到端实操模板与 AutoDL 平台常见坑位：[references/workflows.md](./references/workflows.md)

## 来源与致谢

本 Skill 基于开源项目 **[Minato-Aqukin/AutoDL-cli](https://github.com/Minato-Aqukin/AutoDL-cli)**（`v0.3.1`，MIT License）封装与安全加固，特此致谢原作者。
