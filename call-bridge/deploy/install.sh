#!/bin/bash
# deploy.sh runs it on the server, as root, in a directory with these deploy files. A caddy binary there takes the place of the one in use. Safe to run again.
# callbridge-share.service is only there with SHARE=on. Without it, all that belongs to sharing mobile data is taken away again.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
PUBLIC_IP=$(curl -s -m 3 http://100.100.100.200/latest/meta-data/eipv4) || true
PRIVATE_IP=$(ip -4 -o addr show eth0 | awk '{print $4}' | cut -d/ -f1) || true
[[ $PUBLIC_IP =~ ^[0-9.]+$ && $PRIVATE_IP =~ ^[0-9.]+$ ]] || { echo "读不到这台服务器的公网 IP（阿里云元数据）或内网 IP（网卡 eth0）" >&2; exit 1; }
id caddy &>/dev/null || useradd --system --home-dir /var/lib/caddy --shell /sbin/nologin caddy
id callbridge &>/dev/null || useradd --system --home-dir /opt/callbridge --shell /sbin/nologin callbridge
install -d -m 755 /etc/caddy /opt/callbridge
install -d -m 750 -g callbridge /etc/callbridge
S=/etc/callbridge/secrets
[ -f $S ] || printf 'TURN_SECRET=%s\n' "$(openssl rand -hex 32)" > $S
. $S
fill() { sed -e "s/@PUBLIC_IP@/$PUBLIC_IP/g" -e "s/@PRIVATE_IP@/$PRIVATE_IP/g" -e "s/@TURN_SECRET@/$TURN_SECRET/g" "$1"; }
# Caddy and coturn are restarted at the end if this has changed, else a mistake would only show at the next reboot. Not without need:
# it cuts everybody off.
CADDY=(/usr/local/bin/caddy /etc/caddy/Caddyfile /etc/systemd/system/caddy.service /etc/systemd/system/caddy.service.d/callbridge-share.conf)
COTURN=(/etc/coturn/turnserver.conf /etc/systemd/system/coturn.service.d/callbridge.conf)
sums() { sha256sum "$@" 2>/dev/null || true; }
caddy=$(sums "${CADDY[@]}")
coturn=$(sums "${COTURN[@]}")
# A mistake in the Caddyfile ends this here, before anything has changed.
fill Caddyfile > Caddyfile.filled
# With sharing, /share goes to the relay and everything else where it went before.
[ ! -f callbridge-share.service ] || sed -i 's|^	\(reverse_proxy .*\)|	@share path /share /share/*\
	handle @share {\
		reverse_proxy unix//run/callbridge-share/http.sock {\
			stream_close_delay 10m\
		}\
	}\
	handle {\
		\1\
	}|' Caddyfile.filled
NEW=/usr/local/bin/caddy
[ ! -f caddy ] || { NEW=./caddy; chmod +x caddy; }
$NEW validate --adapter caddyfile --config Caddyfile.filled 2>&1 | tail -n 1
[ -f /etc/coturn/turnserver.conf.orig ] || cp -p /etc/coturn/turnserver.conf /etc/coturn/turnserver.conf.orig
fill turnserver.conf > /etc/coturn/turnserver.conf
chown root:coturn /etc/coturn/turnserver.conf; chmod 640 /etc/coturn/turnserver.conf
install -D -m 644 coturn-override.conf /etc/systemd/system/coturn.service.d/callbridge.conf
[ ! -f caddy ] || install -m 755 caddy /usr/local/bin/caddy
install -m 644 Caddyfile.filled /etc/caddy/Caddyfile
install -m 644 caddy.service callbridge.service /etc/systemd/system/
if [ -f hashes ]; then # PHONE_TOKEN_HASH, made on the owner's computer. bark.p8: see README
  { echo PORT=8080; echo HOST=127.0.0.1; echo "PUBLIC_ORIGIN=https://$PUBLIC_IP"; echo "TURN_HOST=$PUBLIC_IP"; cat $S hashes; [ ! -f bark.p8 ] || echo "BARK_KEY=$(grep -v -e ----- bark.p8 | tr -d '\r\n')"; } > /etc/callbridge/callbridge.env
  chown root:callbridge /etc/callbridge/callbridge.env; chmod 640 /etc/callbridge/callbridge.env
  [ ! -f callbridge-share.service ] || echo SHARE_SOCKET=/run/callbridge-share/control.sock >> /etc/callbridge/callbridge.env
fi
U=/etc/systemd/system
if [ -f callbridge-share.service ]; then
  id callbridge-share &>/dev/null || useradd --system --home-dir /opt/callbridge --shell /sbin/nologin callbridge-share
  install -m 644 callbridge-share.service $U/
  systemctl -q enable callbridge-share # deploy.sh starts it, when the new release is in its place
  for u in caddy callbridge; do # there is no caddy.service if another program has the port, see INSTALL.md
    [ ! -f $U/$u.service ] || install -D -m 644 callbridge-share.conf $U/$u.service.d/callbridge-share.conf
  done
elif [ -f $U/callbridge-share.service ]; then
  systemctl -q disable --now callbridge-share
  rm -f $U/{caddy,callbridge}.service.d/callbridge-share.conf $U/callbridge-share.service
  rmdir $U/{caddy,callbridge}.service.d 2>/dev/null || true
fi
systemctl daemon-reload
[ "$(sums "${CADDY[@]}")" = "$caddy" ] || systemctl try-restart caddy
[ "$(sums "${COTURN[@]}")" = "$coturn" ] || systemctl try-restart coturn
echo "public=$PUBLIC_IP private=$PRIVATE_IP"
