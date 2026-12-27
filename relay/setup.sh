#!/usr/bin/env bash
# One-step setup of the Bid Assistant relay on a Linux VPS.
#   sudo bash setup.sh        relay 1: port 8787, service bid-relay,  token.txt
#   sudo bash setup.sh 2      relay 2: port 8788, service bid-relay2, token2.txt   (same as setup2.sh)
#   sudo bash setup.sh 3      relay 3: port 8789, …
# Installs Node.js if missing, runs the relay as a service (auto-start on boot),
# opens the port, and prints the PAIRING CODE to paste into B1/B3 and B2.
# Relays with different numbers run side by side and don't touch each other.
set -e
N="${1:-${INSTANCE:-1}}"
case "$N" in ''|*[!0-9]*|0) echo "Usage: sudo bash setup.sh [relay number 1, 2, 3, …]"; exit 1;; esac
if [ "$N" = "1" ]; then SERVICE=bid-relay; TOKEN_FILE=token.txt; else SERVICE="bid-relay$N"; TOKEN_FILE="token$N.txt"; fi
PORT="${PORT:-$((8786 + N))}"
DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_USER="${SUDO_USER:-$(whoami)}"

if [ "$(id -u)" != "0" ]; then echo "Please run with sudo:  sudo bash $0"; exit 1; fi

if ! command -v node >/dev/null 2>&1; then
  echo "Installing Node.js…"
  if command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y -qq nodejs
  elif command -v dnf >/dev/null; then dnf install -y -q nodejs
  elif command -v yum >/dev/null; then yum install -y -q nodejs
  else echo "Install Node.js manually, then run this again."; exit 1; fi
fi

# secret token for this relay (kept across re-runs)
if [ ! -s "$DIR/$TOKEN_FILE" ]; then
  head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$DIR/$TOKEN_FILE"
fi
chown "$RUN_USER" "$DIR/$TOKEN_FILE"; chmod 600 "$DIR/$TOKEN_FILE"
TOKEN="$(cat "$DIR/$TOKEN_FILE")"

# the port must be free (another program, or a relay you started by hand)
port_busy() {
  if command -v ss >/dev/null; then ss -ltn | awk '{print $4}' | grep -qE "[:.]$PORT\$"
  else (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; fi
}
if ! systemctl is-active --quiet "$SERVICE" && port_busy; then
  echo "✗ Port $PORT is already in use. Stop whatever runs there (e.g. a relay started by hand: Ctrl+C in its terminal),"
  echo "  or choose another port:  sudo PORT=8790 bash $0 $N"
  exit 1
fi

cat > "/etc/systemd/system/$SERVICE.service" <<UNIT
[Unit]
Description=Bid Assistant relay $N
After=network.target

[Service]
WorkingDirectory=$DIR
ExecStart=$(command -v node) $DIR/server.js
Environment=PORT=$PORT
Environment=TOKEN_FILE=$TOKEN_FILE
Restart=always
User=$RUN_USER

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now "$SERVICE" >/dev/null 2>&1
systemctl restart "$SERVICE"

if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow "$PORT/tcp" >/dev/null; fi
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  firewall-cmd --add-port="$PORT/tcp" --permanent >/dev/null && firewall-cmd --reload >/dev/null
fi

IP="$(curl -s --max-time 5 https://api.ipify.org || true)"
[ -z "$IP" ] && IP="$(hostname -I | awk '{print $1}')"

sleep 1
if systemctl is-active --quiet "$SERVICE"; then
  echo
  echo "✓ Relay $N is running on port $PORT (service $SERVICE, starts automatically on reboot)."
  echo
  echo "  PAIRING CODE:   $IP:$PORT/$TOKEN"
  echo
  echo "Paste this code into the B1/B3 popup (here on the VPS) and the B2 popup (your PC) of this setup."
  echo "If your VPS provider has its own firewall / security group, allow TCP port $PORT there."
else
  echo "✗ Relay $N did not start. See: journalctl -u $SERVICE -n 30"; exit 1
fi
