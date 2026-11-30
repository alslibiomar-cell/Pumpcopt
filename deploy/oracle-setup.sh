#!/usr/bin/env bash
# One-time setup on a fresh Ubuntu VM (Oracle Cloud Always Free / Google Cloud e2-micro).
# Usage (inside the VM):  bash <(curl -fsSL https://raw.githubusercontent.com/<user>/pumpcopy/main/deploy/oracle-setup.sh) https://github.com/<user>/pumpcopy.git
set -euo pipefail
REPO="${1:?usage: oracle-setup.sh <git repo url>}"
APP=/opt/pumpcopy

echo "== Installing Node 22, git, Caddy =="
sudo apt-get update -y
sudo apt-get install -y curl git ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
sudo apt-get update -y && sudo apt-get install -y caddy

echo "== Fetching the app =="
sudo rm -rf "$APP" && sudo git clone "$REPO" "$APP" && sudo chown -R "$USER" "$APP"
cd "$APP" && npm ci --omit=dev

echo "== Configuration =="
read -rp "Helius API key: " HELIUS
read -rp "Your Phantom PUBLIC address (for withdrawals): " OWNER
PASS=$(openssl rand -hex 24); TOKEN=$(openssl rand -hex 24)
cat > .env <<CFG
MODE=simulation
RPC_URL=https://mainnet.helius-rpc.com/?api-key=$HELIUS
WS_URL=wss://mainnet.helius-rpc.com/?api-key=$HELIUS
BOT_WALLET_PASSPHRASE=$PASS
OWNER_WALLET=$OWNER
API_TOKEN=$TOKEN
PORT=8787
DATA_DIR=$APP/data
CFG
chmod 600 .env

sudo tee /etc/systemd/system/pumpcopy.service >/dev/null <<SVC
[Unit]
Description=PumpCopy
After=network-online.target
[Service]
User=$USER
WorkingDirectory=$APP
ExecStart=/usr/bin/node --env-file=$APP/.env --experimental-strip-types src/main.ts
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
SVC
sudo systemctl daemon-reload && sudo systemctl enable --now pumpcopy

echo "== HTTPS =="
IP=$(curl -fsS https://api.ipify.org)
HOST="$(echo "$IP" | tr . -).sslip.io"
echo "$HOST {
  reverse_proxy localhost:8787
}" | sudo tee /etc/caddy/Caddyfile >/dev/null
# Oracle Ubuntu images block 80/443 in iptables by default
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT || true
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT || true
sudo sh -c 'command -v netfilter-persistent >/dev/null && netfilter-persistent save' || true
sudo systemctl restart caddy

cat <<DONE

==========================================================
 DONE. Save these somewhere safe (Notes app):

 App link:   https://$HOST
 API_TOKEN:  $TOKEN
 Wallet passphrase: $PASS

 Open the app link in Safari, enter the API_TOKEN in Settings,
 then Share -> Add to Home Screen.
 Logs: journalctl -u pumpcopy -f
 Update: cd $APP && git pull && sudo systemctl restart pumpcopy
==========================================================
DONE
