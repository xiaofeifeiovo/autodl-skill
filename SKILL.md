---
name: autodl
description: >-
  当用户需要管理 AutoDL 云 GPU 实例、查询余额或 GPU 库存、租卡运行训练/推理任务、
  远程执行命令、部署代码仓库或与实例互传文件时使用。通过内置安全薄封装 CLI
  （scripts/autodl-safe.mjs）调用官方开放 API，使用 macOS Keychain / 0600 隔离凭证，
  无需配置 MCP Server，兼容 AGY、Codex 与 Claude Code。
---

# AutoDL GPU 管理 Skill（安全 CLI 版）

本 Skill 通过代码层安全薄封装 [`scripts/autodl-safe.mjs`](./scripts/autodl-safe.mjs) 管理 AutoDL GPU 实例，不依赖 MCP，所有操作均为透明、可审计、可 `--json` 解析的命令行调用。

记 `CLI="node <SKILL_ROOT>/scripts/autodl-safe.mjs"`（`<SKILL_ROOT>` 为本 `SKILL.md` 所在目录）。

## 安全与成本铁律（必须遵守）

1. **严禁接触或索要明文 Token**：禁止读取 `~/.config/autodl-safe/`、`~/.config/autodl-cli/`、Keychain 或让用户在聊天中粘贴 Token。若 `doctor` 提示未配置凭证，直接告知用户在其本地终端运行：
   ```bash
   node <SKILL_ROOT>/scripts/autodl-safe.mjs auth set
   ```
2. **只调用 `autodl-safe.mjs` 且始终加 `--json`**：禁止绕过封装直接调用原始 `autodl`，禁止尝试修改 `~/.config/autodl-safe/policy.json`。`--json` 模式下 stdout 为纯 JSON（`{"ok": true, "data": ...}` 或 `{"ok": false, "error": ...}`）。
3. **AutoDL 按开机时长计费（与 GPU 利用率无关）**：
   - 一次性任务优先用 `run`（跑完或中断自动关机）；
   - 手动 `create` / `start` 必须带合理 `--ttl`（默认 `2h`，上限由策略控制，默认 `4h`）；
   - **任务结束或报错放弃后，立刻执行 `stop <id>` 并验证 `stopped: true`**。
4. **不做不可逆销毁**：永久释放实例（`rm`/`release`）和远程递归删除（`files rm`）已由代码护栏禁止；关机即停止计费且保留数据。
5. **开机与传文件约束**：
   - 不要在 `exec`/`push`/`pull`/`files` 上加 `--start`（已拦截，因为不带 TTL）；需开机请先执行 `start <id> --ttl 2h --wait`；
   - 下载远端目录时优先用 `queue add <id> <remote> <local> --download --wait`（带严格文件名安全校验），优于 `pull`；
   - 代码与大文件统一放数据盘 `/root/autodl-tmp/`（系统盘 `/root` 仅 30 GB）。

## 标准执行步骤

### 第 0 步：环境与状态预检（开卡前必做）

```bash
# 1. 检查 Node、上游 CLI、凭证与当前护栏上限
node <SKILL_ROOT>/scripts/autodl-safe.mjs doctor --json

# 2. 查看已有实例（优先复用已存在实例，避免重复开卡）与账号余额
node <SKILL_ROOT>/scripts/autodl-safe.mjs ls --json
node <SKILL_ROOT>/scripts/autodl-safe.mjs account --json
```

若 `doctor` 返回 `ready: false`：
- 上游 CLI 缺失 → 提示用户在 `<SKILL_ROOT>` 运行 `npm install`；
- 凭证未配置 → 提示用户在终端自行运行 `auth set`（切勿让用户把 Token 发到对话中）。

### 第 1 步：按场景选择命令

| 场景 | 推荐命令（统一加 `--json`） |
|---|---|
| 查看余额 / 实例列表 / 详情 | `account` / `ls` / `info <id>` |
| 查看 GPU 规格 / 地区 / 库存 | `gpus` / `regions` / `stock [--gpu 4090]` |
| **一次性跑任务（最推荐）** | `run "<cmd>" --gpu 4090 --sync ./src --pull /root/autodl-tmp/autodl-cli/out --pull-to ./out --ttl 2h` |
| 长期调试：建卡 → 执行 → 关机 | `create --gpu 4090 --ttl 2h --wait` → `push` / `exec` → `stop <id>` |
| 复用已有已关机实例 | `start <id> --ttl 2h --wait` → `exec <id> "<cmd>"` → `stop <id>` |
| 部署公开 Git 仓库 | `deploy owner/repo --gpu 4090 --start "<cmd>" --ttl 2h` |
| 续传/安全目录传输 | `queue add <id> <src> <dst> [--download] [--sync] --wait` |
| 清理本地台账中超时实例 | `guard sweep` |

### 第 2 步：收尾验证

在向用户汇报任务完成前，确认：
- 如使用了 `run` / `deploy`，检查返回 JSON 中 `data.cleanup.stopped === true` 且 `data.cleanup.error === null`；
- 如使用了 `create` / `start`，除非用户明确要求保持运行，否则必须执行 `stop <id> --json` 并确认 `data.stopped === true`；
- 汇报实例 ID、执行退出码、耗时、产物保存路径以及当前关机状态。

## 渐进式参考文档

按需阅读以下文档，不要一次性全部加载：

- 命令参数、GPU/地区目录、退出码与护栏清单：[references/commands.md](./references/commands.md)
- 端到端实操模板与 AutoDL 平台常见坑位：[references/workflows.md](./references/workflows.md)
