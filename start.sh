#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

CLI_PORT=""
CLI_HOST=""
CLI_WORKSPACE=""
CLI_API_KEY=""
TARGET_NODE="${NODE_VERSION:-24}"
TARGET_NODE_EXPLICIT=0
MODE="dev"
FORCE_INSTALL=0
FORCE_BUILD=0

print_help() {
  cat <<'EOF'
Pi Web 本地启动脚本

用法:
  ./start.sh [选项]

选项:
  -p, --port <端口>        指定 HTTP 服务端口 (优先级高于 .env 中的 PORT，默认: 3000)
  -H, --host <地址>        指定监听地址 (优先级高于 .env 中的 HOST，默认: 0.0.0.0)
  -w, --workspace <路径>   指定要管理的本地项目目录 (优先级高于 .env 中的 PI_WORKSPACE)
  -k, --api-key <密钥>     直接传入 GEMINI_API_KEY (不传则读取 .env 或当前环境变量)
  -n, --node <版本|路径>   指定或自动切换 Node.js 主版本或 bin 路径 (默认优先切换至 24)
      --prod               以生产模式启动 (自动检查或构建 dist/)
      --build              配合 --prod 强制重新执行一次前端构建
      --install            启动前执行一次 npm install
  -h, --help               显示此帮助信息并退出

示例:
  ./start.sh
  ./start.sh -p 8566
  ./start.sh -n 24 -p 8566
  ./start.sh -p 4000 -H 127.0.0.1 -w ~/code/my-project
  ./start.sh --prod -p 3000
  ./start.sh -k "AIza..." -p 3000
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      print_help
      exit 0
      ;;
    -p|--port)
      [[ $# -lt 2 ]] && { echo "错误: $1 缺少端口参数" >&2; exit 1; }
      CLI_PORT="$2"
      shift 2
      ;;
    --port=*)
      CLI_PORT="${1#*=}"
      shift
      ;;
    -H|--host)
      [[ $# -lt 2 ]] && { echo "错误: $1 缺少地址参数" >&2; exit 1; }
      CLI_HOST="$2"
      shift 2
      ;;
    --host=*)
      CLI_HOST="${1#*=}"
      shift
      ;;
    -w|--workspace)
      [[ $# -lt 2 ]] && { echo "错误: $1 缺少目录参数" >&2; exit 1; }
      CLI_WORKSPACE="$2"
      shift 2
      ;;
    --workspace=*)
      CLI_WORKSPACE="${1#*=}"
      shift
      ;;
    -k|--api-key)
      [[ $# -lt 2 ]] && { echo "错误: $1 缺少 API Key 参数" >&2; exit 1; }
      CLI_API_KEY="$2"
      shift 2
      ;;
    --api-key=*)
      CLI_API_KEY="${1#*=}"
      shift
      ;;
    -n|--node)
      [[ $# -lt 2 ]] && { echo "错误: $1 缺少 Node 版本或路径参数" >&2; exit 1; }
      TARGET_NODE="$2"
      TARGET_NODE_EXPLICIT=1
      shift 2
      ;;
    --node=*)
      TARGET_NODE="${1#*=}"
      TARGET_NODE_EXPLICIT=1
      shift
      ;;
    --prod)
      MODE="prod"
      shift
      ;;
    --build)
      FORCE_BUILD=1
      shift
      ;;
    --install)
      FORCE_INSTALL=1
      shift
      ;;
    *)
      echo "未知选项: $1" >&2
      echo "运行 ./start.sh --help 查看可用选项。" >&2
      exit 1
      ;;
  esac
done

# 仅在命令行传了 -p 时校验端口格式
if [[ -n "$CLI_PORT" ]]; then
  if ! [[ "$CLI_PORT" =~ ^[0-9]+$ ]] || (( CLI_PORT < 1 || CLI_PORT > 65535 )); then
    echo "错误: 无效端口号 '$CLI_PORT'，请输入 1 到 65535 之间的整数。" >&2
    exit 1
  fi
fi

get_node_major() {
  if command -v node >/dev/null 2>&1; then
    node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo "0"
  else
    echo "0"
  fi
}

try_prepend_node_dir() {
  local dir="$1"
  if [[ -x "$dir/node" ]]; then
    export PATH="$dir:$PATH"
    hash -r 2>/dev/null || true
    return 0
  fi
  return 1
}

switch_node_version() {
  local wanted="$1"

  # 如果传入的是具体路径（bin 目录或 node 可执行文件）
  if [[ "$wanted" == */* ]]; then
    local bin_dir="$wanted"
    if [[ -f "$wanted" && -x "$wanted" ]]; then
      bin_dir="$(dirname "$wanted")"
    fi
    if try_prepend_node_dir "$bin_dir"; then
      return 0
    fi
    echo "错误: 指定的 Node 路径无效或不可执行: $wanted" >&2
    exit 1
  fi

  local current_major
  current_major="$(get_node_major)"
  if [[ "$current_major" == "$wanted" ]]; then
    return 0
  fi

  # 1. 尝试 nvm（暂时关闭 -u/-e 防止 nvm.sh 内部脚本触发 nounset）
  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [[ -s "$nvm_dir/nvm.sh" ]]; then
    set +eu
    # shellcheck disable=SC1090
    source "$nvm_dir/nvm.sh" >/dev/null 2>&1
    nvm use "$wanted" >/dev/null 2>&1 || true
    set -eu
    if [[ "$(get_node_major)" == "$wanted" ]]; then
      return 0
    fi
  fi

  # 2. 尝试 fnm
  if command -v fnm >/dev/null 2>&1; then
    set +eu
    eval "$(fnm env --shell bash 2>/dev/null)" || true
    fnm use "$wanted" >/dev/null 2>&1 || true
    set -eu
    if [[ "$(get_node_major)" == "$wanted" ]]; then
      return 0
    fi
  fi

  # 3. 尝试 mise
  if command -v mise >/dev/null 2>&1; then
    local mise_bin
    mise_bin="$(mise where "node@$wanted" 2>/dev/null || true)"
    if [[ -n "$mise_bin" ]] && try_prepend_node_dir "$mise_bin/bin"; then
      if [[ "$(get_node_major)" == "$wanted" ]]; then
        return 0
      fi
    fi
  fi

  # 4. 直接扫描常见版本管理器与系统目录中的 Node 目标版本
  local candidates=()
  local pattern
  for pattern in \
    "$HOME/.nvm/versions/node/v${wanted}".*/bin \
    "$HOME/.local/share/fnm/node-versions/v${wanted}".*/installation/bin \
    "$HOME/.fnm/node-versions/v${wanted}".*/installation/bin \
    "/usr/local/n/versions/node/${wanted}".*/bin \
    "${N_PREFIX:-/usr/local}/n/versions/node/${wanted}".*/bin \
    "$HOME/.local/share/mise/installs/node/${wanted}".*/bin \
    "$HOME/.asdf/installs/nodejs/${wanted}".*/bin \
    "$HOME/.volta/tools/image/node/${wanted}".*/bin \
    "$HOME/.local/node-v${wanted}".*/bin \
    "$HOME/node-v${wanted}".*/bin \
    "/opt/node-v${wanted}".*/bin \
    "/usr/local/node-v${wanted}".*/bin \
    "/opt/homebrew/opt/node@${wanted}/bin" \
    "/usr/local/opt/node@${wanted}/bin" \
    "/usr/local/lib/nodejs/node-v${wanted}".*/bin; do
    if [[ -d "$pattern" && -x "$pattern/node" ]]; then
      candidates+=("$pattern")
    fi
  done

  if (( ${#candidates[@]} > 0 )); then
    local best_dir
    best_dir="$(printf '%s\n' "${candidates[@]}" | sort -V | tail -n 1)"
    if try_prepend_node_dir "$best_dir"; then
      return 0
    fi
  fi

  return 1
}

# 自动尝试切换到目标 Node.js 版本（默认 24）
if ! switch_node_version "$TARGET_NODE"; then
  if [[ "$TARGET_NODE_EXPLICIT" -eq 1 ]]; then
    echo "错误: 未在本机找到 Node.js v${TARGET_NODE}，请用 -n /path/to/node24/bin 指定路径。" >&2
    exit 1
  fi
fi

# 检查 Node.js 可用性
if ! command -v node >/dev/null 2>&1; then
  echo "错误: 未检测到 Node.js，请先安装 Node.js 22+ / 24+。" >&2
  exit 1
fi

NODE_VER_STR="$(node -v)"
NODE_MAJOR="$(get_node_major)"
echo "使用 Node.js: ${NODE_VER_STR} ($(command -v node))"

if (( NODE_MAJOR < 22 )); then
  echo "警告: 当前仍在使用 Node.js ${NODE_VER_STR}（未自动找到 Node ${TARGET_NODE}）。Vite 8 建议 Node >= 22，如启动报错请用 ./start.sh -n /你的node24目录/bin" >&2
fi

# 安装依赖
if [[ "$FORCE_INSTALL" -eq 1 || ! -d "node_modules" ]]; then
  echo "正在安装项目依赖..."
  npm install
fi

# 检查 API Key 提示（命令行 > 环境变量 > .env）
if [[ -n "$CLI_API_KEY" ]]; then
  export GEMINI_API_KEY="$CLI_API_KEY"
elif [[ -n "${GEMINI_API_KEY:-}" ]]; then
  if [[ "$GEMINI_API_KEY" == "MY_GEMINI_API_KEY" ]]; then
    echo "提示: 当前 GEMINI_API_KEY 仍是占位值 MY_GEMINI_API_KEY，使用内置 Gemini 引擎前请替换为真实密钥。"
  fi
elif [[ -f ".env" ]]; then
  if grep -qE '^GEMINI_API_KEY="?MY_GEMINI_API_KEY"?' .env; then
    echo "提示: .env 中的 GEMINI_API_KEY 仍是示例占位值 MY_GEMINI_API_KEY，使用内置 Gemini 引擎前请修改为真实密钥。"
  elif ! grep -qE '^GEMINI_API_KEY=.+' .env; then
    echo "提示: .env 中未检测到有效的 GEMINI_API_KEY，使用内置 Gemini 引擎时可能会报错。"
  fi
else
  echo "提示: 未检测到 GEMINI_API_KEY。可复制 .env.example 为 .env 并填入密钥，或使用 -k 参数传入。"
fi

# 仅在命令行明确指定时追加参数，否则由 server.ts 自动读取 .env 中的 PORT / HOST / PI_WORKSPACE
SERVER_ARGS=()
if [[ -n "$CLI_PORT" ]]; then
  SERVER_ARGS+=(--port "$CLI_PORT")
fi
if [[ -n "$CLI_HOST" ]]; then
  SERVER_ARGS+=(--host "$CLI_HOST")
fi
if [[ -n "$CLI_WORKSPACE" ]]; then
  SERVER_ARGS+=(--workspace "$CLI_WORKSPACE")
fi

if [[ "$MODE" == "prod" ]]; then
  if [[ "$FORCE_BUILD" -eq 1 || ! -d "dist" ]]; then
    echo "正在构建前端生产产物..."
    npm run build
  fi
  export NODE_ENV=production
  exec npx tsx server.ts "${SERVER_ARGS[@]}" --prod
else
  exec npx tsx server.ts "${SERVER_ARGS[@]}"
fi
