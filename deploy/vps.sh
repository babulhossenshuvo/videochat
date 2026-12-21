#!/usr/bin/env bash
# Deploy or update VideoChat on an Ubuntu/Debian VPS (nginx + systemd + free SSL).
#
#   sudo bash deploy/vps.sh chat.example.com you@example.com
#
# Safe on a server that already hosts other sites: it uses its own Node.js
# under /opt/videochat, its own service and its own nginx site file.
# Run it again after `git pull` to update; settings and SSL are kept.
set -euo pipefail

DOMAIN="${1:-}"
EMAIL="${2:-}"
PORT="${PORT:-3100}"
NODE_MAJOR=22
BASE=/opt/videochat
ENV_FILE=/etc/videochat.env
SITE=/etc/nginx/sites-available/videochat
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Run with sudo or as root."
[[ "$DOMAIN" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]] ||
  die "Usage: sudo bash deploy/vps.sh chat.example.com you@example.com"
[[ "$PORT" =~ ^[0-9]+$ ]] || die "PORT must be a number."
command -v apt-get >/dev/null || die "Only Ubuntu/Debian is supported."
command -v systemctl >/dev/null || die "systemd is required."

# --- Checks first: nothing is changed until these pass -----------------------
[ ! -d /www/server/panel ] ||
  die "aaPanel found. Its nginx is managed by the panel, so this script stops here."
web="$(ss -ltnpH 'sport = :80 or sport = :443' 2>/dev/null || true)"
if [ -n "$web" ] && grep -qv '"nginx"' <<<"$web"; then
  die "Ports 80/443 are used by something other than nginx: $web"
fi
if [ -n "$web" ] && [ ! -d /etc/nginx/sites-enabled ]; then
  die "nginx runs without /etc/nginx/sites-enabled (custom or Docker install)."
fi
if [ -f "$ENV_FILE" ]; then
  PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE")"
elif [ -n "$(ss -ltnH "sport = :$PORT")" ]; then
  die "Port $PORT is busy. Pick another: sudo PORT=3101 bash deploy/vps.sh $DOMAIN $EMAIL"
fi
if [ -f "$SITE" ]; then
  grep -qF "server_name $DOMAIN;" "$SITE" ||
    die "$SITE is set up for another domain. Remove it first to change domain."
elif grep -rqsE "server_name[^;]*[[:space:]]${DOMAIN//./\\.}[[:space:];]" /etc/nginx/sites-enabled /etc/nginx/conf.d; then
  die "$DOMAIN is already used by another nginx site."
fi

# The domain must point straight here. Behind a proxy (e.g. Cloudflare's orange
# cloud) every visitor shares the proxy's IP, so one ban would hit many people.
if [ -z "${SKIP_DNS_CHECK:-}" ]; then
  dns="$(getent ahostsv4 "$DOMAIN" | awk '{print $1}' | sort -u || true)"
  [ -n "$dns" ] || die "$DOMAIN has no DNS A record yet. Point it to this server first."
  mine="$(hostname -I | tr ' ' '\n')"
  while read -r ip; do
    grep -qxF "$ip" <<<"$mine" ||
      die "$DOMAIN points to $ip, not to this server. On Cloudflare, set the record to 'DNS only' (grey cloud). If this server is behind NAT and the DNS is right, run with SKIP_DNS_CHECK=1."
  done <<<"$dns"
fi

# --- Packages ----------------------------------------------------------------
say "Installing nginx, certbot and tools"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-upgrade nginx certbot python3-certbot-nginx curl xz-utils ca-certificates >/dev/null
nginx -t || die "The existing nginx configuration has errors. Fix them first."

if [ ! -x "$BASE/node/bin/node" ]; then
  say "Installing a private Node.js $NODE_MAJOR (the system Node.js is untouched)"
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) die "Unsupported CPU: $(uname -m)" ;;
  esac
  url="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "$url/SHASUMS256.txt" -o "$tmp/sums"
  line="$(grep -E "node-v[0-9.]+-linux-$arch\.tar\.xz$" "$tmp/sums")"
  file="${line##* }"
  curl -fsSL "$url/$file" -o "$tmp/$file"
  (cd "$tmp" && sha256sum -c --quiet <<<"$line")
  mkdir -p "$BASE/node"
  tar -xJf "$tmp/$file" -C "$BASE/node" --strip-components=1 --no-same-owner
fi

# --- App ---------------------------------------------------------------------
say "Installing the app"
id videochat >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin videochat
mkdir -p "$BASE/app"
rm -rf "$BASE/app/public"
cp -r "$SRC/public" "$SRC/server.js" "$SRC/package.json" "$SRC/package-lock.json" "$BASE/app/"
(cd "$BASE/app" && PATH="$BASE/node/bin:$PATH" npm ci --omit=dev --no-audit --no-fund)
chmod -R u=rwX,go=rX "$BASE/app"

if [ ! -f "$ENV_FILE" ]; then
  (umask 077 && cat >"$ENV_FILE" <<CONF
HOST=127.0.0.1
PORT=$PORT
REPORTS_TO_BAN=3
BAN_HOURS=24
# Optional TURN relay (see README), then: systemctl restart videochat
#TURN_URLS=
#TURN_USERNAME=
#TURN_CREDENTIAL=
CONF
  )
fi

cat >/etc/systemd/system/videochat.service <<CONF
[Unit]
Description=VideoChat
After=network-online.target
Wants=network-online.target

[Service]
User=videochat
WorkingDirectory=$BASE/app
EnvironmentFile=$ENV_FILE
Environment=NODE_ENV=production
ExecStart=$BASE/node/bin/node server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
CONF
systemctl daemon-reload
systemctl enable -q videochat
systemctl restart videochat
curl -fsS --retry 10 --retry-delay 1 --retry-connrefused "http://127.0.0.1:$PORT/health" >/dev/null ||
  die "The app did not start. See: journalctl -u videochat -n 50"

# --- nginx -------------------------------------------------------------------
if [ ! -f "$SITE" ]; then
  say "Adding the nginx site"
  # X-Forwarded-For is overwritten, not appended: bans rely on the real IP.
  cat >"$SITE" <<CONF
server {
    listen 80;
    server_name $DOMAIN;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }

    location /socket.io/ {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 1h;
    }
}
CONF
  ln -s "$SITE" /etc/nginx/sites-enabled/videochat
  if ! nginx -t; then
    rm -f /etc/nginx/sites-enabled/videochat "$SITE"
    die "nginx rejected the new site, so it was removed. Other sites are unaffected."
  fi
fi
systemctl enable -q nginx
systemctl reload-or-restart nginx
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
fi

# --- SSL ---------------------------------------------------------------------
if ! grep -q 'ssl_certificate ' "$SITE"; then
  say "Getting a free SSL certificate"
  contact=(--register-unsafely-without-email)
  [ -z "$EMAIL" ] || contact=(-m "$EMAIL")
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --redirect "${contact[@]}" ||
    die "The app runs, but SSL failed, so cameras will not work yet. Check that the DNS A record of $DOMAIN points to this server, then run this script again."
fi

say "Done: https://$DOMAIN"
