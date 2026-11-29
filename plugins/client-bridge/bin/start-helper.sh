#!/bin/sh
# 通过 `curl -fsSL <raw-url> | sh -s status` 执行；保存到本地后也可以 `./start-helper.sh status`。
# 只负责下载 helper、寻找 Paseo 或 Node、把动作交给 client-helper.cjs；
# start/status/stop/restart 的逻辑都在 helper 里，这个脚本不解析 ready、不调用 health、不结束进程。
set -eu

HELPER_URL="https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/client-helper.cjs"
helper_action=${1:-start}

if [ -n "${PASEO_HOME:-}" ]; then
  paseo_home=$PASEO_HOME
else
  paseo_home=$HOME/.paseo
fi
case "$paseo_home" in
  "~") paseo_home=$HOME ;;
  "~/"*) paseo_home=$HOME/${paseo_home#\~/} ;;
esac
helper_dir=$paseo_home/client-helper
helper_path=$helper_dir/client-helper.cjs

if ! mkdir -p "$helper_dir"; then
  echo "创建目录失败：$helper_dir" >&2
  exit 1
fi
chmod 700 "$helper_dir" 2>/dev/null || true

tmp_path=$helper_path.$$.tmp
download_helper() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "$tmp_path" "$HELPER_URL"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$tmp_path" "$HELPER_URL"
  else
    echo "缺少 curl 或 wget，无法下载 client-helper.cjs" >&2
    return 1
  fi
}

if ! download_helper; then
  rm -f "$tmp_path"
  if [ -f "$helper_path" ]; then
    echo "下载 client-helper.cjs 失败，继续使用本地副本：$helper_path" >&2
  else
    echo "下载 client-helper.cjs 失败：$HELPER_URL" >&2
    exit 1
  fi
else
  if ! mv -f "$tmp_path" "$helper_path"; then
    rm -f "$tmp_path"
    echo "写入 client-helper.cjs 失败：$helper_path" >&2
    exit 1
  fi
  chmod 600 "$helper_path" 2>/dev/null || true
fi

# 优先用 node：paseo 可能是 CLI 的 shell shim，不是能执行任意 JS 的 Electron 运行时。
node_bin=""
if command -v node >/dev/null 2>&1; then
  node_bin=$(command -v node)
fi

paseo_bin=""
if [ -z "$node_bin" ]; then
  for candidate in \
    "/Applications/Paseo.app/Contents/MacOS/Paseo" \
    "$HOME/Applications/Paseo.app/Contents/MacOS/Paseo"
  do
    if [ -x "$candidate" ]; then
      paseo_bin=$candidate
      break
    fi
  done
  if [ -z "$paseo_bin" ]; then
    for candidate in /usr/bin/paseo /usr/local/bin/paseo /opt/Paseo/paseo /opt/Paseo/Paseo; do
      if [ -x "$candidate" ]; then
        paseo_bin=$candidate
        break
      fi
    done
  fi
  if [ -z "$paseo_bin" ] && command -v paseo >/dev/null 2>&1; then
    paseo_bin=$(command -v paseo)
  fi
fi

echo "helper：$helper_path"
echo "动作：$helper_action"
if [ -n "$node_bin" ]; then
  echo "Node：$node_bin"
  exec "$node_bin" "$helper_path" "$helper_action"
fi

if [ -n "$paseo_bin" ]; then
  echo "Paseo：$paseo_bin"
  export ELECTRON_RUN_AS_NODE=1
  exec "$paseo_bin" "$helper_path" "$helper_action"
fi

echo "找不到 node，也没有可用的 Paseo 可执行文件。请先安装 Node 或 Paseo，或把 Paseo 加入 PATH。" >&2
exit 1
