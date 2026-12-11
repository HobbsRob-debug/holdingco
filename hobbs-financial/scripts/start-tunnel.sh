#!/usr/bin/env bash
# Hobbs Financial on your own Mac/Linux computer, reachable from anywhere through a free Cloudflare quick tunnel.
#   cd hobbs-financial && bash scripts/start-tunnel.sh
# Stop with Ctrl+C. Your data stays in hobbs-financial/data between runs.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-3000}"

say() { printf '\n\033[1;33m%s\033[0m\n' "$*"; }

# 1. Node.js 22.18 or newer
if ! command -v node >/dev/null 2>&1; then
  say "Node.js is not installed. Install the LTS version from https://nodejs.org, then run this again."; exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  say "Node.js $(node -v) is too old. Install the LTS version from https://nodejs.org, then run this again."; exit 1
fi

# 2. cloudflared (downloaded once into ./bin if it is not installed)
CF="$(command -v cloudflared || true)"
if [ -z "$CF" ]; then
  mkdir -p bin; CF="$PWD/bin/cloudflared"
  if [ ! -x "$CF" ]; then
    case "$(uname -s)-$(uname -m)" in
      Darwin-arm64) asset=cloudflared-darwin-arm64.tgz ;;
      Darwin-x86_64) asset=cloudflared-darwin-amd64.tgz ;;
      Linux-x86_64) asset=cloudflared-linux-amd64 ;;
      Linux-aarch64|Linux-arm64) asset=cloudflared-linux-arm64 ;;
      *) say "Unsupported system $(uname -sm). Install cloudflared from Cloudflare's website."; exit 1 ;;
    esac
    say "Downloading cloudflared…"
    url="https://github.com/cloudflare/cloudflared/releases/latest/download/$asset"
    if [[ "$asset" == *.tgz ]]; then curl -fsSL "$url" | tar -xz -C bin; else curl -fsSL "$url" -o "$CF"; fi
    chmod +x "$CF"
  fi
fi

# 3. App dependencies
if [ ! -d node_modules ]; then say "Installing app dependencies…"; npm install --omit=dev --no-audit --no-fund; fi

# 4. Secrets (created once, kept in .env, which is never committed)
if [ ! -f .env ]; then
  node -e '
    const c=require("crypto");
    require("fs").writeFileSync(".env",[
      "APP_ENV=sandbox",
      "COOKIE_SECURE=true",
      "PORT='"$PORT"'",
      "DATA_ENCRYPTION_KEY="+c.randomBytes(32).toString("base64"),
      "SETUP_TOKEN="+c.randomBytes(18).toString("base64url"),
      ""].join("\n"),{mode:0o600});'
  say "Created .env with your encryption key. Copy DATA_ENCRYPTION_KEY from hobbs-financial/.env into your password manager: backups cannot be read without it."
fi
SETUP_TOKEN="$(grep '^SETUP_TOKEN=' .env | cut -d= -f2-)"

# 5. Start the app
LOG="$PWD/data/app.log"; mkdir -p data
node --env-file=.env --no-warnings=ExperimentalWarning src/server.ts >>"$LOG" 2>&1 &
APP=$!
cleanup() { kill "$APP" "${TUN:-}" 2>/dev/null || true; }
trap cleanup EXIT INT TERM
for _ in $(seq 1 40); do curl -fs "http://localhost:$PORT/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
curl -fs "http://localhost:$PORT/healthz" >/dev/null || { say "The app did not start. See $LOG"; exit 1; }

# Keep a Mac awake while this runs (a sleeping computer takes the site offline).
if command -v caffeinate >/dev/null 2>&1; then caffeinate -i -w $$ & fi

# 6. Open the tunnel and show the address
TLOG="$PWD/data/tunnel.log"; : >"$TLOG"
# http2 over TCP 443 works on home networks that block QUIC/UDP.
"$CF" tunnel --no-autoupdate --protocol http2 --url "http://localhost:$PORT" >"$TLOG" 2>&1 &
TUN=$!
URL=""
for _ in $(seq 1 60); do URL="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$TLOG" | head -1 || true)"; [ -n "$URL" ] && break; sleep 0.5; done
[ -n "$URL" ] || { say "The tunnel did not start. See $TLOG"; exit 1; }

# Wait until Cloudflare has connected the tunnel and the address exists in DNS. Asking too early makes
# browsers and routers remember "site not found" for a while.
say "Waiting for the address to go live…"
HOST="${URL#https://}"
for _ in $(seq 1 90); do
  if grep -q 'Registered tunnel connection' "$TLOG" && nslookup "$HOST" 1.1.1.1 >/dev/null 2>&1 \
     && curl -fs --resolve "$HOST:443:$(nslookup "$HOST" 1.1.1.1 | awk '/^Address: /{print $2}' | grep -v ':' | head -1)" "$URL/healthz" >/dev/null 2>&1; then
    LIVE=1; break
  fi
  kill -0 "$TUN" 2>/dev/null || { say "The tunnel stopped. See $TLOG"; exit 1; }
  sleep 2
done
[ -n "${LIVE:-}" ] || say "The address is taking longer than usual. If it shows 'site can't be reached', wait a minute and try a private window."

say "Hobbs Financial is online:  $URL"
echo "  First time? Open it, enter this setup code and create your admin login:"
echo "    $SETUP_TOKEN"
echo "  (The address changes each time you start. Leave this window open; Ctrl+C stops it.)"
wait "$TUN"
