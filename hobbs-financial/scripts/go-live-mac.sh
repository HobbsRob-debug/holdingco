#!/usr/bin/env bash
# Install Hobbs Financial (production) on this Mac as an always-on service, reachable at your own
# domain through a named Cloudflare Tunnel. Run again later to update to a newer version.
#
#   bash scripts/go-live-mac.sh hobbs.yourdomain.co.uk
#
# Needs: Node.js LTS, a free Cloudflare account, and a domain whose DNS is on Cloudflare.
# Live payments stay OFF until you have attested every go-live gate in the app and switch them on.
set -euo pipefail
HOSTNAME_ARG="${1:-}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
HOME_DIR="${HOBBS_HOME:-$HOME/HobbsFinancial}"   # outside Downloads/Documents, which macOS shields from background services
APP="$HOME_DIR/app"; DATA="$HOME_DIR/data"; LOGS="$HOME_DIR/logs"; BIN="$HOME_DIR/bin"
ENVF="$HOME_DIR/production.env"
PORT="${PORT:-3080}"
TUNNEL_NAME="hobbs-financial"
AGENTS="$HOME/Library/LaunchAgents"
DRY="${DRY_RUN:-}"   # testing only: skip launchd and Cloudflare calls

say() { printf '\n\033[1;33m%s\033[0m\n' "$*"; }
die() { say "$*"; exit 1; }

[ "$(uname -s)" = Darwin ] || [ -n "$DRY" ] || die "This installer is for macOS."
[[ "$HOSTNAME_ARG" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || die "Usage: bash scripts/go-live-mac.sh hobbs.yourdomain.co.uk  (a domain on your Cloudflare account)"

# 1. Node.js
NODE="$(command -v node || true)"
[ -n "$NODE" ] || die "Install Node.js LTS from https://nodejs.org, then run this again."
"$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)' || die "Node.js $("$NODE" -v) is too old. Install the LTS version from https://nodejs.org."

# 2. cloudflared
mkdir -p "$HOME_DIR" "$DATA" "$LOGS" "$BIN"; chmod 700 "$HOME_DIR"
CF="$(command -v cloudflared || true)"
if [ -z "$CF" ]; then
  CF="$BIN/cloudflared"
  if [ ! -x "$CF" ] && [ -z "$DRY" ]; then
    case "$(uname -m)" in arm64) asset=cloudflared-darwin-arm64.tgz ;; *) asset=cloudflared-darwin-amd64.tgz ;; esac
    say "Downloading cloudflared…"
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/$asset" | tar -xz -C "$BIN"; chmod +x "$CF"
  fi
fi

# 3. App code (copied out of the download folder) and dependencies
say "Installing the app in $APP…"
mkdir -p "$APP"
rsync -a --delete --exclude node_modules --exclude data --exclude backups --exclude .env --exclude demo --exclude bin "$SRC/" "$APP/"
(cd "$APP" && npm install --omit=dev --no-audit --no-fund --silent)

# 4. Production settings (created once; your encryption key lives here — back it up)
if [ ! -f "$ENVF" ]; then
  ICLOUD="$HOME/Library/Mobile Documents/com~apple~CloudDocs"
  OFFSITE=""; [ -d "$ICLOUD" ] && OFFSITE="$ICLOUD/Hobbs Financial Backups"
  "$NODE" -e '
    const c=require("crypto"), [file, host, port, data, offsite]=process.argv.slice(1);
    require("fs").writeFileSync(file, [
      "APP_ENV=production",
      "HOST=127.0.0.1",
      "PORT="+port,
      "BASE_URL=https://"+host,
      "COOKIE_SECURE=true",
      "DATA_DIR="+data,
      "BACKUP_DIR="+data+"/backups",
      offsite ? "BACKUP_OFFSITE_DIR="+offsite : "# BACKUP_OFFSITE_DIR=/path/to/a/synced/folder",
      "LIVE_PAYMENTS_ENABLED=false",
      "DATA_ENCRYPTION_KEY="+c.randomBytes(32).toString("base64"),
      "SETUP_TOKEN="+c.randomBytes(18).toString("base64url"),
      ""].join("\n"), { mode: 0o600 });' "$ENVF" "$HOSTNAME_ARG" "$PORT" "$DATA" "$OFFSITE"
  say "Created $ENVF"
  echo "  IMPORTANT: copy the DATA_ENCRYPTION_KEY line from that file into your password manager now."
  echo "  Without it, nothing in the database or the backups can be read."
fi
SETUP_TOKEN="$(grep '^SETUP_TOKEN=' "$ENVF" | cut -d= -f2-)"
PORT="$(grep '^PORT=' "$ENVF" | cut -d= -f2-)"

# 5. Cloudflare named tunnel: your domain -> this Mac (no ports opened on your router)
CFDIR="$HOME/.cloudflared"; CFCONF="$HOME_DIR/cloudflared.yml"
if [ -z "$DRY" ]; then
  if [ ! -f "$CFDIR/cert.pem" ]; then
    say "A browser window will open: sign in to Cloudflare and choose the domain for $HOSTNAME_ARG."
    "$CF" tunnel login
  fi
  if ! "$CF" tunnel list --output json 2>/dev/null | grep -q "\"name\":\"$TUNNEL_NAME\""; then
    "$CF" tunnel create "$TUNNEL_NAME"
  fi
  TUNNEL_ID="$("$CF" tunnel list --output json | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).find(x=>x.name===process.argv[1]);console.log(t?t.id:"")})' "$TUNNEL_NAME")"
  [ -n "$TUNNEL_ID" ] || die "Could not create the Cloudflare tunnel."
  "$CF" tunnel route dns --overwrite-dns "$TUNNEL_NAME" "$HOSTNAME_ARG" >/dev/null
else
  TUNNEL_ID="dry-run-tunnel-id"
fi
cat >"$CFCONF" <<YML
tunnel: $TUNNEL_ID
credentials-file: $CFDIR/$TUNNEL_ID.json
protocol: http2
ingress:
  - hostname: $HOSTNAME_ARG
    service: http://127.0.0.1:$PORT
  - service: http_status:404
YML

# 6. Background services: the app, the tunnel, and keep-awake. They start at login and restart if they stop.
mkdir -p "$AGENTS"
plist() { # label, program args (one per line)
  local label="$1"; shift
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<plist version="1.0"><dict>'
    echo "<key>Label</key><string>$label</string>"
    echo '<key>ProgramArguments</key><array>'; for a in "$@"; do printf '<string>%s</string>\n' "$a"; done; echo '</array>'
    echo "<key>WorkingDirectory</key><string>$APP</string>"
    echo '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>'
    echo "<key>StandardOutPath</key><string>$LOGS/$label.log</string><key>StandardErrorPath</key><string>$LOGS/$label.log</string>"
    echo '</dict></plist>'
  } >"$AGENTS/$label.plist"
}
plist com.hobbsfinancial.app "$NODE" "--env-file=$ENVF" --no-warnings=ExperimentalWarning src/server.ts
plist com.hobbsfinancial.tunnel "$CF" tunnel --no-autoupdate --config "$CFCONF" run
plist com.hobbsfinancial.awake /usr/bin/caffeinate -i
if [ -z "$DRY" ]; then
  for l in app tunnel awake; do
    launchctl bootout "gui/$(id -u)/com.hobbsfinancial.$l" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$AGENTS/com.hobbsfinancial.$l.plist"
  done
  say "Starting…"
  for _ in $(seq 1 60); do curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 1; done
  curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null || die "The app did not start. See $LOGS/com.hobbsfinancial.app.log"
  for _ in $(seq 1 60); do curl -fs "https://$HOSTNAME_ARG/healthz" >/dev/null 2>&1 && break; sleep 2; done
fi

say "Hobbs Financial is live at https://$HOSTNAME_ARG"
if [ ! -f "$DATA/hobbs-production.db" ] || ! "$NODE" -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});process.exit(d.prepare("SELECT COUNT(*) n FROM users").get().n?0:1)' "$DATA/hobbs-production.db" 2>/dev/null; then
  echo "  First time: open it, enter this setup code and create your admin login:"
  echo "    $SETUP_TOKEN"
fi
echo "  It starts by itself when you log in to this Mac and restarts if it stops."
echo "  Keep the Mac plugged in, logged in and (for a laptop) with the lid open."
echo "  Logs: $LOGS     Data: $DATA     Settings: $ENVF"
