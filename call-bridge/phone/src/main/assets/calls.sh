#!/system/bin/sh
# Keeps the call program running. It runs on the phone, as the shell user: started by the app through the phone's own wireless debugging,
# or by phone.sh over a cable.
#
#   sh calls.sh start|again|asks|stop|status|loop <application id>
#
# `start` ends with one of these lines: `started`; `busy` if there is a call, and then it has done nothing; or why it cannot, in words for
# the owner. Before that it says
#   was <setting> <value>   for each of the phone's settings that it is about to change, or has changed an earlier time
#   denied <what>           for what the phone does not let the shell do: a setting, that is then as it was, or `grant`
#   asks                    if the phone will ask its owner again when wireless debugging is switched on in this Wi-Fi the next time
# `again` is for a program that has run before. It does the same, but if somebody has switched USB debugging off since, it only says `off`.
# `asks` only says the last of these, or `trusted`.
# `stop` ends with `stopped`, or with `busy` if there is still a call that could not be ended.
# When the program is not wanted any more, the settings are put back as they were. That is also what happens when the app is removed.
app=$2
short=${3:-0} # for `loop`: how many times in a row the program has not lasted a minute
dir=/data/local/tmp/callbridge
umask 077
cd "$dir" || exit 1
# The app gives this shell a terminal. When the shell ends or the connection breaks, all that is in it is hung up, also a loop that has
# only just been started and has no session of its own yet.
trap '' HUP

# The brackets keep pgrep and pkill from finding the shell that runs them.
loop='callbridge/[c]alls.sh loop'
old='callbridge/[r]un.sh' # of the daemon before 3.0, which had to be started from a computer
program='dev.callbridge.[D]aemon'
guard='dev.callbridge.[G]uard'

alive() { pgrep -f "$1" >/dev/null; }

gone() { # <pattern> <seconds>
  left=$2
  while alive "$1"; do
    [ "$left" -gt 0 ] || return 1
    left=$((left - 1))
    sleep 1
  done
}

apk() { pm path "$app" </dev/null 2>/dev/null | sed -n '1s/^package://p'; }

# Not if `pm` finds nothing at all, because the system is just starting anew. In this order: it may come back between the two.
removed() { [ -n "$(pm path android </dev/null 2>/dev/null)" ] && [ -z "$(apk)" ]; }

value() { settings get global "$1" </dev/null; }

# What there was is kept in a file, for `restore`. It is said each time, and before the change: on some phones adbd starts again when USB
# debugging goes on, and that ends everything that was started over adb, this script too.
change() { # <setting> <value>
  now=$(value "$1")
  [ "$now" = "$2" ] || echo "$now" >"was.$1"
  [ ! -f "was.$1" ] || echo "was $1 $(cat "was.$1")"
  if [ "$now" != "$2" ]; then
    settings put global "$1" "$2" </dev/null >/dev/null 2>&1 && sleep 2
    if [ "$(value "$1")" != "$2" ]; then
      rm -f "was.$1"
      echo "denied $1"
    fi
  fi
}

put_back() { # <setting> <value from before, or nothing if it has not been changed>
  case $2 in
    '') ;;
    null) settings delete global "$1" ;;
    *) settings put global "$1" "$2" ;;
  esac </dev/null >/dev/null 2>&1
}

restore() {
  # If there was a call, it is still being hung up. Without any debugging Android would end that too, and the call would stay on. While
  # somebody has a second call at the phone that has to wait, but the guard gives up after 3 hours.
  gone "$guard" 11000 || return
  trap '' TERM # else nobody would know any more what there was
  timeout=$(cat was.adb_allowed_connection_time 2>/dev/null)
  usb=$(cat was.adb_enabled 2>/dev/null)
  if removed; then cd / && rm -rf "$dir"; else rm -f was.*; fi
  put_back adb_allowed_connection_time "$timeout"
  put_back adb_enabled "$usb" # last, because that may be the end of this script
}

# So that the app can switch wireless debugging on after a restart of the phone.
grant() { pm grant "$app" android.permission.WRITE_SECURE_SETTINGS </dev/null >/dev/null 2>&1; }

# Whether the owner has allowed wireless debugging in this Wi-Fi only for once. No, if that is not to be found out. Android says it itself from
# 17 on, while wireless debugging is on. Before that there is the list of what has been allowed for good, by the address of the access point.
asks() {
  said=$(dumpsys adb </dev/null 2>/dev/null | tr -d '\000') # the list may be in Android's binary form
  case $said in
    *enabled=false*is_trusted_network=false*|*is_trusted_network=true*) return 1 ;;
    *is_trusted_network=false*) return 0 ;;
    *keystore*) ;;
    *) return 1 ;;
  esac
  here=$(cmd wifi status </dev/null 2>/dev/null | sed -n 's/.*BSSID: \([0-9a-f:]*\).*/\1/p' | head -n 1)
  [ -n "$here" ] || return 1
  case $said in *"$here"*) return 1 ;; esac
}

# Not called like the verbs: some shells take `stop` for something else.
begin() {
  if alive "$guard"; then echo busy; return; fi
  finish
  # What was cut short, and what the daemon before 3.0 had, a token among it.
  rm -f calls.[0-9]* callbridge.apk config.json phone-id run.sh
  # Android ends everything that was started over adb as soon as neither kind of debugging is on, and the wireless one goes off with the Wi-Fi.
  # In the middle of a call nobody could hang up any more.
  change adb_enabled 1
  if [ "$(value adb_enabled)" != 1 ]; then echo '手机不让 App 打开「USB 调试」，请先在「开发者选项」里打开它'; return; fi
  # Else the phone forgets the app after 7 days, whatever it does in the meantime.
  change adb_allowed_connection_time 0
  grant || echo 'denied grant'
  if asks; then echo asks; fi
  # The app shows the last line to the owner if the program does not come.
  echo "$(date '+%m-%d %H:%M:%S') 启动命令已经发出，拨号程序还没有回应" >>log.txt
  setsid sh "$dir/calls.sh" loop "$app" </dev/null >/dev/null 2>&1 &
  echo started
}

finish() {
  for one in "$loop" "$old" "$program"; do
    pkill -l TERM -f "$one" # not `-TERM`: that would be a second pattern
  done
  for one in "$loop" "$old" "$program"; do
    gone "$one" 5 || pkill -l KILL -f "$one"
  done
  gone "$guard" 45 # hangs up, and gives the phone its sound back
}

report() {
  if alive "$program"; then echo '正在运行'
  elif alive "$loop"; then echo '刚刚退出，几秒后自动重启'
  else echo '没有运行'; fi
  if alive "$guard"; then echo '有一通电话正在进行'; fi
  [ ! -f log.txt ] || tail -n 5 log.txt
}

keep() {
  trap 'trap "" TERM; kill -TERM $!; wait; exit 0' TERM
  [ "$(wc -c <log.txt 2>/dev/null || echo 0)" -gt 1000000 ] && mv -f log.txt log.old.txt
  grant # some phones take it away when the app is updated
  began=$(date +%s)
  CLASSPATH=$(apk) app_process / dev.callbridge.Daemon "$app" >>log.txt 2>&1 </dev/null &
  wait $!
  code=$?
  if [ $(($(date +%s) - began)) -lt 60 ]; then short=$((short + 1)); else short=0; fi
  case $code in
    0) restore; exit ;; # it is not wanted any more: calls have been switched off, or the app has been removed
    2|3|5) exit ;; # it cannot be started like this, runs already, or the owner has stopped the app
    4) pause=0 ;;  # it wants to be started again: the app has been updated, or belongs to another server
    # Less and less often if it cannot stay: there are phones on which it does not get through to the app.
    *) pause=$((short > 20 ? 600 : short > 10 ? 60 : 5)) ;;
  esac
  for try in 1 2 3 4 5 6; do # in the middle of an update there is no app for a moment
    sleep "$pause" &
    wait $!
    # This script too is the one of the new version from now on.
    unzip -p "$(apk)" assets/calls.sh >calls.$$ </dev/null 2>/dev/null && mv -f calls.$$ calls.sh && exec sh "$dir/calls.sh" loop "$app" "$short"
    pause=10
  done
  if removed; then restore; exit; fi
  exec sh "$dir/calls.sh" loop "$app" "$short" # the system is still not back, or the storage is full
}

case $1 in
  start) begin ;;
  again) if [ "$(value adb_enabled)" = 1 ]; then begin; else echo off; fi ;;
  asks) if asks; then echo asks; else echo trusted; fi ;;
  stop) if finish; then echo stopped; else echo busy; fi ;;
  status) report ;;
  loop) keep ;;
  *) echo "calls.sh start|again|asks|stop|status|loop <application id>" >&2; exit 2 ;;
esac
