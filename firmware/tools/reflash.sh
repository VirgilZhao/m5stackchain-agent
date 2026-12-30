#!/bin/zsh
# 烧录固件并让 bridge 重新连上。
#   reflash.sh            编译、烧录
#   reflash.sh --no-flash 只重启
#   reflash.sh --debug    烧录后用「调试代理 + 手工 bridge」运行（可以用 proxy.py 截屏；会先卸掉开机自启的后台服务）
# 装了开机自启（launchd）时：烧录期间先卸掉服务让出串口，烧完再装回去。
cd "$(dirname "$0")/.."
CLI=../bridge/dist/src/cli.js
PLIST=~/Library/LaunchAgents/com.stackchan.agent.bridge.plist
HAD_SERVICE=0; [[ -f $PLIST ]] && HAD_SERVICE=1
DEBUG=0; FLASH=1
for a in "$@"; do [[ $a == --debug ]] && DEBUG=1; [[ $a == --no-flash ]] && FLASH=0; done
[[ $HAD_SERVICE == 1 ]] && node $CLI service uninstall >/dev/null 2>&1
pkill -f "tools/proxy.py run" 2>/dev/null; pkill -9 -f "dist/src/cli.js start" 2>/dev/null; sleep 1
if [[ $FLASH == 1 ]]; then
  pio run -t upload --upload-port ${STACKCHAN_PORT:-/dev/cu.usbmodem2101} 2>&1 | grep -E "error|SUCCESS|FAILED" || exit 1
  sleep 3
fi
if [[ $DEBUG == 1 || $HAD_SERVICE == 0 ]]; then
  mkdir -p ~/.stackchan-agent/proxy
  nohup python3 tools/proxy.py run > ~/.stackchan-agent/proxy/proxy.out 2>&1 &
  sleep 1.5
  (cd ../bridge && nohup node dist/src/cli.js start --serial "$(cat ~/.stackchan-agent/proxy/pty)" > ~/.stackchan-agent/proxy/bridge.out 2>&1 &)
  [[ $HAD_SERVICE == 1 ]] && echo "已卸掉开机自启的后台服务（调试模式）。恢复：node bridge/dist/src/cli.js service install"
else
  node $CLI service install >/dev/null 2>&1
fi
sleep 6
node $CLI status | sed -n 3,5p
