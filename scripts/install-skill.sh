#!/usr/bin/env bash
set -euo pipefail

SKILL_NAME="autodl"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

INSTALL_AGY=0
INSTALL_CODEX=0
INSTALL_CLAUDE=0
RUN_NPM=0
FORCE=0

usage() {
  cat <<EOF
用法: $(basename "$0") [--agy] [--codex] [--claude] [--all] [--install-deps] [--force]

将本 Skill 仓库软链安装到对应 Agent 的全局 Skills 目录：
  --agy           安装到 ~/.gemini/config/skills/${SKILL_NAME}
  --codex         安装到 ~/.codex/skills/${SKILL_NAME}
  --claude        安装到 ~/.claude/skills/${SKILL_NAME}
  --all           同时安装到 AGY、Codex 和 Claude Code
  --install-deps  安装前执行 npm ci（按 lockfile 精确安装 @minato-aqukin/autodl-cli@0.3.1）
  --force         若目标已存在指向其他路径的软链，允许强制替换
  -h, --help      显示帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --agy) INSTALL_AGY=1 ;;
    --codex) INSTALL_CODEX=1 ;;
    --claude) INSTALL_CLAUDE=1 ;;
    --all) INSTALL_AGY=1; INSTALL_CODEX=1; INSTALL_CLAUDE=1 ;;
    --install-deps) RUN_NPM=1 ;;
    --force) FORCE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [[ "$INSTALL_AGY" -eq 0 && "$INSTALL_CODEX" -eq 0 && "$INSTALL_CLAUDE" -eq 0 ]]; then
  INSTALL_AGY=1
  INSTALL_CODEX=1
fi

if [[ "$RUN_NPM" -eq 1 ]]; then
  echo "正在按 package-lock.json 精确安装依赖 (npm ci)..."
  (cd "$REPO_ROOT" && npm ci)
fi

link_target() {
  local dir="$1"
  local label="$2"
  local dest="${dir}/${SKILL_NAME}"
  mkdir -p "$dir"
  if [[ -L "$dest" ]]; then
    local current_target
    current_target="$(readlink "$dest")"
    local resolved_current=""
    if [[ -d "$dest" ]]; then
      resolved_current="$(cd "$dest" && pwd -P)"
    fi
    local resolved_repo
    resolved_repo="$(cd "$REPO_ROOT" && pwd -P)"
    if [[ "$current_target" == "$REPO_ROOT" || "$resolved_current" == "$resolved_repo" ]]; then
      rm "$dest"
    elif [[ "$FORCE" -eq 1 ]]; then
      echo "⚠ 强制替换 ${label} 原软链：${dest} (${current_target} -> ${REPO_ROOT})"
      rm "$dest"
    else
      echo "⚠ 跳过 ${label}：${dest} 已指向其他仓库 (${current_target})，如需替换请显式加 --force。" >&2
      return 0
    fi
  elif [[ -e "$dest" ]]; then
    echo "⚠ 跳过 ${label}：${dest} 已存在且不是软链，请先手动备份或移除。" >&2
    return 0
  fi
  ln -s "$REPO_ROOT" "$dest"
  echo "✔ 已链接 ${label}: ${dest} -> ${REPO_ROOT}"
}

[[ "$INSTALL_AGY" -eq 1 ]] && link_target "${HOME}/.gemini/config/skills" "AGY (Antigravity)"
[[ "$INSTALL_CODEX" -eq 1 ]] && link_target "${HOME}/.codex/skills" "Codex"
[[ "$INSTALL_CLAUDE" -eq 1 ]] && link_target "${HOME}/.claude/skills" "Claude Code"

echo ""
echo "下一步："
echo "  1. 在本机终端配置 Token（存入 Keychain，不要交给 Agent）："
echo "     node \"${REPO_ROOT}/scripts/autodl-safe.mjs\" auth set"
echo "  2. 自检："
echo "     node \"${REPO_ROOT}/scripts/autodl-safe.mjs\" doctor"
