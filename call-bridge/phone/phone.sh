#!/bin/bash
# 用数据线管理手机里的拨号程序。平时用不到：在「通信中转」里开启了「打电话」，App 就会自己启动它。
#
#   ./phone.sh start       启动。已经在运行的会重新启动，有电话时不动它
#              stop        停止，正在进行的通话会被挂断。「打电话」还开着的话，过一会儿 App 又会把它启动
#              status      是否在运行
#              log [-f]    最近的日志，-f 持续显示（一次只能看一台手机）
#
# 手机上要装好 3.1 以上的「通信中转」，打开 USB 调试，再接到电脑上。
#
# CB_SERIAL   手机的 adb 序列号，写在 ../private/settings 里（格式见 ../settings.example），或者写在命令前面。
#             写了几台（用空格隔开），命令就一台一台地执行；没连上的跳过，最后返回 1
# CB_PACKAGE  App 的包名，默认是 sinogello.geovoice。debug 包是 sinogello.geovoice.debug
#
# 通话时不要关 USB 调试：拨号程序和看护它的程序会一起被系统结束，电话就没人挂了。
# 万一发生，请在手机上挂断；重新启动时也会先把留下的通话挂掉、把声音还原。
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
private=${here%/*}/private
[ ! -f "$private/settings" ] || . "$private/settings"
app=${CB_PACKAGE:-sinogello.geovoice}
adb=$(command -v adb || echo "$HOME/Library/Android/sdk/platform-tools/adb")
dir=/data/local/tmp/callbridge

die() { echo "$*" >&2; exit 1; }
phone() { "$adb" -s "$CB_SERIAL" shell -T "$1" </dev/null; }

# Has calls.sh do <verb>. The line is the one of Link.command, which the app uses. PhoneShTest compares them.
calls() { # <verb>
  [ -n "$(phone "pm path $app")" ] || die "手机里没有装「通信中转」（${app}）"
  phone "mkdir -p $dir && chmod 700 $dir && unzip -p \"\$(pm path $app | sed -n '1s/^package://p')\" assets/calls.sh >$dir/calls.\$\$ </dev/null && mv -f $dir/calls.\$\$ $dir/calls.sh && sh $dir/calls.sh $1 $app" ||
    die "没有成功。「通信中转」太旧的话，先更新到 3.1 以上"
}

start() {
  local said
  said=$(calls start)
  case ${said##*$'\n'} in
    started) ;;
    busy) die "手机正在通话，等电话结束再启动" ;;
    *) die "没有启动：${said##*$'\n'}" ;;
  esac
  case $said in *"was "*)
    echo "为拨号程序打开了手机的「USB 调试」或「停用 adb 授权超时功能」。在 App 里关闭「打电话」，就会恢复原样" ;;
  esac
  case $said in *denied*)
    echo "手机不让改有些设置，所以手机重启后，App 不能自己启动拨号程序。小米手机要先在「开发者选项」里打开「USB 调试（安全设置）」，再运行一次 start" ;;
  esac
  sleep 5
  status
}

stop() {
  local said
  said=$(calls stop)
  [ "$said" = stopped ] || die "一直没有收尾完，请到手机上确认通话已经挂断"
  echo "已停止"
}

status() { calls status; }

log() {
  case ${1:-} in
    -f) phone "tail -n 30 -f $dir/log.txt" ;;
    '') phone "tail -n 100 $dir/log.txt" ;;
    *) usage ;;
  esac
}

usage() { die "用法：$0 start|stop|status|log [-f]"; }

case ${1:-} in start|stop|status|log) ;; *) usage ;; esac
serials=(${CB_SERIAL:-})
[ ${#serials[@]} -gt 0 ] || die "不知道是哪台手机：把 adb devices 里的序列号写进 call-bridge/private/settings，格式见 call-bridge/settings.example"

if [ "$1 ${2:-}" = "log -f" ] && [ ${#serials[@]} -gt 1 ]; then
  die "这个命令一次只能用在一台手机上，请写明是哪台，例如：CB_SERIAL=${serials[0]} $0 $*"
fi

failed=0
for CB_SERIAL in "${serials[@]}"; do
  if [ ${#serials[@]} -gt 1 ]; then
    name=$(phone "settings get global device_name" 2>/dev/null) || name=
    # The braces are needed: the bash of macOS takes part of the character behind a bare $CB_SERIAL for the name.
    case $name in ''|null) echo "== $CB_SERIAL ==" ;; *) echo "== ${name}（${CB_SERIAL}）==" ;; esac
  fi
  # Not `( ... ) || failed=1`: in there set -e would do nothing.
  set +e
  (
    set -e
    why=$("$adb" -s "$CB_SERIAL" get-state 2>&1) || die "手机没有连上：$why"
    "$@"
  )
  [ $? = 0 ] || failed=1
  set -e
done
exit $failed
