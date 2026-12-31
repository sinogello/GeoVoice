#!/bin/bash
# Run on the owner's computer, see INSTALL.md. For the first installation and for every update.
# Each run uploads a new release next to the old ones and switches a link, so going back is, in /opt/callbridge on the server:
# ln -sfn releases/<older> server && systemctl restart callbridge
# It shows the last lines of the log: if the server does not start, they say why.
set -euo pipefail
cd "$(dirname "$0")/.."
[ ! -f private/settings ] || . private/settings
HOST=${CB_HOST:?要写在 call-bridge/private/settings 里，格式见 call-bridge/settings.example}
IP=${CB_PUBLIC_IP:?要写在 call-bridge/private/settings 里，格式见 call-bridge/settings.example}
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 "$HOST")
umask 077
mkdir -p private
# They go up with the rest, the server installs nothing itself. npm writes the file looked at here last.
[ server/node_modules/.package-lock.json -nt server/package-lock.json ] || npm --prefix server ci --no-audit --no-fund

# Only call programs from before version 3.0 of the app use this token, but the server wants it to be there. Other lines in the file stay as they are.
if [ ! -s private/phone-token ]; then
  [ ! -f private/hashes ] || { grep -v '^PHONE_TOKEN_HASH=' private/hashes > private/hashes.new || true; mv private/hashes.new private/hashes; }
  openssl rand -hex 32 | tr -d '\n' > private/phone-token
fi
if ! grep -qs '^PHONE_TOKEN_HASH=' private/hashes; then
  p=$(node server/hash.js < private/phone-token)
  printf 'PHONE_TOKEN_HASH=%s\n' "$p" >> private/hashes
fi

KEY=private/bark.p8
[ -s $KEY ] || { KEY=; echo "没有 private/bark.p8，iPhone 上不会有通知，见 README 的「Bark 的密钥」"; }
# With a wrong one the server would not start at all.
[ -z "$KEY" ] || openssl pkey -in $KEY -noout 2>/dev/null || { echo "$KEY 不是 Bark 的密钥，可能没有下载完整，见 README 的「Bark 的密钥」" >&2; exit 1; }

"${SSH[@]}" 'install -d -m 700 /root/callbridge-deploy; rm -f /root/callbridge-deploy/bark.p8'
scp -q -o BatchMode=yes deploy/{turnserver.conf,coturn-override.conf,Caddyfile,caddy.service,callbridge.service,install.sh} private/hashes $KEY "$HOST:/root/callbridge-deploy/"

R=$(date +%Y%m%d-%H%M%S)
COPYFILE_DISABLE=1 tar --no-xattrs --exclude='server/test' -czf - server | "${SSH[@]}" "set -e
D=/opt/callbridge/releases/$R
install -d -m 755 /opt/callbridge /opt/callbridge/releases \$D
tar -xzf - -C \$D --strip-components=1 --no-same-owner
chmod -R u=rwX,go=rX \$D
bash /root/callbridge-deploy/install.sh
ln -sfn releases/$R /opt/callbridge/server
systemctl enable callbridge 2>/dev/null
systemctl restart callbridge
sleep 1
journalctl -u callbridge -n 5 -o cat
systemctl is-active callbridge"

for i in 1 2 3 4 5; do
  if answer=$(curl -fsS -m 8 "https://$IP/healthz" 2>&1); then echo "$answer"; bash deploy/ticket.sh --first; exit; fi
  sleep 1
done
echo "程序已经装到服务器上，但网页打不开：${answer}。第一次部署时这是正常的：还要启动 coturn 和 Caddy，再用 deploy/ticket.sh 得到第一个登录码，见 INSTALL.md" >&2
exit 1
