#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found. Rebuild the dev container or install Node 20+."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install --no-audit --no-fund
fi

if [ ! -f .env ]; then
  echo "Creating .env with a random session secret..."
  node -e "const fs=require('fs'),c=require('crypto');fs.writeFileSync('.env','PORT=3000\nSESSION_SECRET='+c.randomBytes(32).toString('hex')+'\nDATA_DIR=./data\nMAX_FILE_MB=1024\nQUOTA_MB=500\nADMIN_USERNAME=admin\n')"
fi

echo
echo "Starting Dropzone Lite on port 3000..."
echo "To share it: open the Ports tab, right-click port 3000,"
echo "choose Port Visibility -> Public, then copy the forwarded URL."
echo "Press Ctrl+C to stop."
echo

exec node --env-file=.env server.js
