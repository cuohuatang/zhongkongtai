#!/usr/bin/env bash
# DSH（DeepSeek Harness）底座一键部署脚本 —— 在中控机上运行
#
# 做三件事：
#   1. 安装官方 Python SDK（deepseek-harness-sdk，自带匹配的原生运行时，无需系统 Node）
#   2. 初始化隔离的 DSH home / workspace，并把路径写进 .env
#   3. 可选：安装 CrossDesk MCP 插件（操作远端电脑桌面）与 Computer Use 权限引导
#
# 用法：
#   bash scripts/setup_dsh.sh            # 安装 SDK + 初始化目录
#   bash scripts/setup_dsh.sh --with-crossdesk   # 再多装 CrossDesk MCP 插件
#
# 安全：不会读取、打印或写入任何 API key；key 请自行填入 .env 的 DEEPSEEK_API_KEY。
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
ENV_FILE="$ROOT/.env"
VENV="$ROOT/.venv"
WITH_CROSSDESK="${1:-}"

echo "==> 项目目录：$ROOT"

# ---------- 0. Python 版本检查（SDK 需要 >= 3.10）----------
PY_BIN="${PYTHON:-python3}"
if ! command -v "$PY_BIN" >/dev/null 2>&1; then
  echo "✗ 找不到 python3，请先安装 Python 3.10+"; exit 1
fi
PY_VER="$("$PY_BIN" -c 'import sys;print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
echo "==> Python 版本：$PY_VER"
if "$PY_BIN" -c 'import sys;sys.exit(0 if sys.version_info>=(3,10) else 1)'; then :; else
  echo "✗ DSH SDK 要求 Python 3.10+，当前 $PY_VER"; exit 1
fi

# ---------- 1. 准备虚拟环境与 SDK ----------
if [ ! -d "$VENV" ]; then
  echo "==> 创建虚拟环境 .venv"
  "$PY_BIN" -m venv "$VENV"
fi
PIP="$VENV/bin/pip"
PY="$VENV/bin/python"

echo "==> 安装/升级中控台依赖"
"$PIP" install -q --upgrade pip
"$PIP" install -q -r "$ROOT/requirements.txt"

echo "==> 安装 DSH 官方 Python SDK（含原生运行时）"
if "$PY" -c 'import deepseek_harness' 2>/dev/null; then
  echo "==> deepseek-harness-sdk 已安装，检查升级"
  "$PIP" install -q --upgrade deepseek-harness-sdk
else
  "$PIP" install -q deepseek-harness-sdk
fi
"$PY" -c 'import deepseek_harness; print("==> SDK 导入成功")'

# ---------- 2. 初始化隔离目录 ----------
DSH_HOME_DIR="$ROOT/data/dsh-home"
DSH_WS_DIR="$ROOT/data/dsh-workspace"
mkdir -p "$DSH_HOME_DIR" "$DSH_WS_DIR"
echo "==> DSH home：$DSH_HOME_DIR"
echo "==> Agent 工作区：$DSH_WS_DIR（建议只放可丢弃的临时文件）"

# 初始化 sdk profile（dsh 命令由 SDK 的 runtime wheel 提供）
export DSH_HOME="$DSH_HOME_DIR"
if "$VENV/bin/dsh" --profile sdk --dump-default-config >/dev/null 2>&1; then
  echo "==> sdk profile 初始化完成"
else
  echo "⚠ sdk profile 初始化失败（不影响中控台，via=dsh 会提示未就绪）"
fi

# ---------- 3. 写回 .env（不覆盖用户已有值）----------
if [ ! -f "$ENV_FILE" ]; then
  cp "$ROOT/.env.example" "$ENV_FILE"
  echo "==> 已从 .env.example 创建 .env"
fi
upsert_env() {
  local key="$1" val="$2" file="$3"
  if grep -q "^${key}=" "$file"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$file"
  else
    echo "${key}=${val}" >> "$file"
  fi
}
upsert_env "DSH_ENABLED" "true" "$ENV_FILE"
upsert_env "DSH_HOME" "$DSH_HOME_DIR" "$ENV_FILE"
upsert_env "DSH_WORKSPACE" "$DSH_WS_DIR" "$ENV_FILE"
echo "==> .env 已写入 DSH_ENABLED / DSH_HOME / DSH_WORKSPACE"

if grep -q '^DEEPSEEK_API_KEY=[[:space:]]*$' "$ENV_FILE" || ! grep -q '^DEEPSEEK_API_KEY=' "$ENV_FILE"; then
  echo "==> 请在 .env 填写 DEEPSEEK_API_KEY=你的key（脚本不会代填）"
fi

# ---------- 4. 可选：CrossDesk MCP 插件 ----------
if [ "$WITH_CROSSDESK" = "--with-crossdesk" ]; then
  echo "==> 安装 CrossDesk MCP 插件包到 sdk profile"
  echo "    请先把 crossdesk-mcp-<平台>.tgz 放到 $ROOT/dsh/ 目录，然后运行："
  echo "    DSH_HOME=$DSH_HOME_DIR $VENV/bin/dsh plugin --profile sdk add file:$ROOT/dsh/<插件包>.tgz"
  echo "    详见 dsh/README.md（密码只在本地面板输入，不要进命令行/聊天）"
fi

# ---------- 5. 自检 ----------
echo "==> 自检 DSH 就绪状态："
"$PY" - <<'PY'
import os, sys
sys.path.insert(0, os.getcwd())
try:
    from server import dsh
    info = dsh.probe()
    for k in ("status", "sdk_installed", "api_key_configured", "enabled", "model", "hint"):
        print(f"    {k}: {info.get(k)}")
except Exception as exc:
    print("    自检失败：", exc)
PY

echo ""
echo "✅ 部署完成。下一步："
echo "   1) 在 .env 填 DEEPSEEK_API_KEY"
echo "   2) bash scripts/run.sh 启动中控台"
echo "   3) 打开网页 → 数据看板 / 任务流，选择「DSH 智能体」下发任务"
echo "   4) 需要操作远端电脑桌面时，安装 CrossDesk MCP（见 dsh/README.md）"
