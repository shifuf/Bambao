#!/system/bin/sh
# Executed from the APK's native library directory through a command-name symlink.
if [ ! -x "$BAMBAO_ROOTFS/opt/node/bin/node" ]; then
  echo "尚未安装智能体的 Linux 运行环境，请在应用中安装 Node.js 后重试" >&2
  exit 127
fi

if [ "$1" = "--npm" ]; then
  shift
  set -- /opt/node/bin/node /opt/node/lib/node_modules/npm/bin/npm-cli.js "$@"
else
  set -- "/opt/agents/bin/${0##*/}" "$@"
fi

# Preserve account, relay, MCP and proxy variables. Host linker and shell paths belong to Android.
set -- /usr/bin/env -u LD_LIBRARY_PATH -u LD_PRELOAD -u npm_config_script_shell -u PREFIX \
  -u GIT_EXEC_PATH -u GIT_TEMPLATE_DIR -u OPENSSL_CONF \
  PATH=/opt/agents/bin:/opt/node/bin:/opt/python/bin:/opt/go/bin:/opt/rust/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo GOROOT=/opt/go GOPATH=/root/go GOTOOLCHAIN=local \
  SHELL=/bin/bash TMPDIR=/tmp SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt "$@"
if [ -n "$BAMBAO_CACERT" ]; then
  set -- -b "$BAMBAO_CACERT:/etc/ssl/certs/ca-certificates.crt" "$@"
fi
if [ -d /storage/emulated/0 ]; then
  set -- -b /storage/emulated/0 "$@"
fi
if [ "$PWD" != "/" ] && [ -d "$PWD" ]; then
  set -- -b "$PWD:$PWD" "$@"
fi
# Android exposes app storage through both /data/user/0 and /data/data.
# Bind explicit guest paths so source canonicalization keeps both aliases usable.
data_real=$(readlink -f "$BAMBAO_ANDROID_DATA")
if [ -n "$data_real" ] && [ "$data_real" != "$BAMBAO_ANDROID_DATA" ]; then
  set -- -b "$data_real:$data_real" "$@"
fi
exec "$BAMBAO_PROOT" --link2symlink -i 1000:1000 -r "$BAMBAO_ROOTFS" \
  -b /dev -b /proc -b /sys -b "$BAMBAO_ANDROID_DATA:$BAMBAO_ANDROID_DATA" -w "$PWD" "$@"
