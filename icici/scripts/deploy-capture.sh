#!/bin/bash
# Deploys the Prism capture (the data project, ../data next to this repo) to ~/data on the server, beside ~/icici.
# Not copied: backups (history), node_modules, logs, config/ (Shoonya credentials), login/token files. First time only:
#   scp -r ../data/config karthik@karthik:~/data/
# The capture finds the icici folder as ../icici (userToken.txt, data/prism/*_symbols.txt), so both folders must stay side by side.
set -euo pipefail

REMOTE_HOST="karthik"   # alias in /etc/hosts
REMOTE_USER="karthik"
REMOTE_PATH="~/data"
LOCAL_DATA="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../data" && pwd)"

cd "$LOCAL_DATA"
npx tsc || { echo "Capture TypeScript compilation failed!"; exit 1; }

ssh "${REMOTE_USER}@${REMOTE_HOST}" "mkdir -p ${REMOTE_PATH}"
rsync -avz --progress \
  --exclude 'node_modules' \
  --exclude 'backups' \
  --exclude 'config' \
  --exclude '*.log' \
  --exclude 'server.out' \
  --exclude 'userToken.txt' \
  --exclude 'connect' \
  --exclude 'requestOtp' \
  --exclude 'login?otp=*' \
  --exclude '.claude' \
  --exclude 'src.bak-*' \
  --exclude 'data.bak-*' \
  "${LOCAL_DATA}/" "${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_PATH}/"

echo ""
echo "Capture deployed to ${REMOTE_HOST}:${REMOTE_PATH}"
echo "First time on the server:  cd ~/data && npm install && pm2 start dist/server.js --name capture && pm2 save"
echo "Later deploys:             pm2 restart capture"
echo "Needs ~/data/config (scp -r) and ~/icici deployed beside it; log in to Shoonya before 09:15."
