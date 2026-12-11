# Hobbs Financial on your own Windows computer, reachable from anywhere through a free Cloudflare quick tunnel.
#   Right-click this file > Run with PowerShell   (or: powershell -ExecutionPolicy Bypass -File scripts\start-tunnel.ps1)
# Stop by closing the window. Your data stays in hobbs-financial\data between runs.
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$Port = if ($env:PORT) { $env:PORT } else { '3000' }
function Say($m) { Write-Host "`n$m" -ForegroundColor Yellow }

# 1. Node.js 22.18 or newer
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Say 'Node.js is not installed. Install the LTS version from https://nodejs.org, then run this again.'; Read-Host 'Press Enter'; exit 1 }
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'
if ($LASTEXITCODE -ne 0) { Say 'Node.js is too old. Install the LTS version from https://nodejs.org, then run this again.'; Read-Host 'Press Enter'; exit 1 }

# 2. cloudflared (downloaded once into .\bin)
$CF = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $CF) {
  New-Item -ItemType Directory -Force bin | Out-Null
  $CF = Join-Path $PWD 'bin\cloudflared.exe'
  if (-not (Test-Path $CF)) {
    Say 'Downloading cloudflared...'
    Invoke-WebRequest 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $CF
  }
}

# 3. App dependencies
if (-not (Test-Path node_modules)) { Say 'Installing app dependencies...'; npm install --omit=dev --no-audit --no-fund }

# 4. Secrets (created once, kept in .env, which is never committed)
if (-not (Test-Path .env)) {
  node -e "const c=require('crypto');require('fs').writeFileSync('.env',['APP_ENV=sandbox','COOKIE_SECURE=true','PORT=$Port','DATA_ENCRYPTION_KEY='+c.randomBytes(32).toString('base64'),'SETUP_TOKEN='+c.randomBytes(18).toString('base64url'),''].join('\n'))"
  Say 'Created .env with your encryption key. Copy DATA_ENCRYPTION_KEY from hobbs-financial\.env into your password manager: backups cannot be read without it.'
}
$Setup = ((Get-Content .env) | Where-Object { $_ -like 'SETUP_TOKEN=*' }) -replace '^SETUP_TOKEN=', ''

# 5. Start the app
New-Item -ItemType Directory -Force data | Out-Null
$app = Start-Process node -ArgumentList '--env-file=.env', '--no-warnings=ExperimentalWarning', 'src/server.ts' -RedirectStandardOutput data\app.log -RedirectStandardError data\app-error.log -WindowStyle Hidden -PassThru
try {
  $ok = $false
  for ($i = 0; $i -lt 40 -and -not $ok; $i++) { try { Invoke-WebRequest "http://localhost:$Port/healthz" -UseBasicParsing | Out-Null; $ok = $true } catch { Start-Sleep -Milliseconds 500 } }
  if (-not $ok) { Say 'The app did not start. See data\app-error.log'; Read-Host 'Press Enter'; exit 1 }

  # 6. Open the tunnel and show the address
  $tlog = Join-Path $PWD 'data\tunnel.log'
  $tun = Start-Process $CF -ArgumentList 'tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', "http://localhost:$Port" -RedirectStandardError $tlog -RedirectStandardOutput data\tunnel-out.log -WindowStyle Hidden -PassThru
  $url = $null
  for ($i = 0; $i -lt 60 -and -not $url; $i++) { Start-Sleep -Milliseconds 500; if (Test-Path $tlog) { $m = Select-String -Path $tlog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1; if ($m) { $url = $m.Matches[0].Value } } }
  if (-not $url) { Say 'The tunnel did not start. See data\tunnel.log'; Read-Host 'Press Enter'; exit 1 }

  # Wait until the tunnel is connected and the address exists in DNS (asking too early gets cached as "not found").
  Say 'Waiting for the address to go live...'
  $hostName = $url -replace '^https://', ''
  for ($i = 0; $i -lt 90; $i++) {
    $connected = Select-String -Path $tlog -Pattern 'Registered tunnel connection' -Quiet
    $dns = $null; try { $dns = Resolve-DnsName $hostName -Server 1.1.1.1 -Type A -ErrorAction Stop } catch {}
    if ($connected -and $dns) { Start-Sleep -Seconds 2; break }
    if ($tun.HasExited) { Say 'The tunnel stopped. See data\tunnel.log'; Read-Host 'Press Enter'; exit 1 }
    Start-Sleep -Seconds 2
  }

  Say "Hobbs Financial is online:  $url"
  Write-Host "  First time? Open it, enter this setup code and create your admin login:"
  Write-Host "    $Setup"
  Write-Host "  (The address changes each time you start. Close this window to stop.)"
  Wait-Process -Id $tun.Id
} finally {
  Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
  if ($tun) { Stop-Process -Id $tun.Id -ErrorAction SilentlyContinue }
}
