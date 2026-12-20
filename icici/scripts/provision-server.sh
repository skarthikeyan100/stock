#!/bin/bash
# One-time runtime install for a fresh Ubuntu/Debian server. Run it ON THE SERVER as the deploy user (needs sudo):
#   scp scripts/provision-server.sh karthik@karthik:~ && ssh -t karthik@karthik 'bash ~/provision-server.sh'
# Installs: build tools, rsync, Node.js 22 + pm2, MongoDB 7 (local), timezone Asia/Kolkata.
# Does NOT install the Prism capture: deploy it with scripts/deploy-capture.sh (lands in ~/data beside ~/icici).
set -euo pipefail

NODE_MAJOR=22
MONGO_MAJOR=7.0

. /etc/os-release
case "$ID" in ubuntu|debian) ;; *) echo "Unsupported OS: $ID"; exit 1 ;; esac

echo "== base packages =="
sudo apt-get update
sudo apt-get install -y curl gnupg ca-certificates rsync build-essential git

echo "== timezone =="
sudo timedatectl set-timezone Asia/Kolkata

echo "== Node.js ${NODE_MAJOR} =="
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" != "$NODE_MAJOR" ]; then
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node -v
npm -v

echo "== pm2 =="
command -v pm2 >/dev/null || sudo npm install -g pm2
pm2 -v

echo "== MongoDB ${MONGO_MAJOR} =="
if ! command -v mongod >/dev/null; then
  curl -fsSL "https://www.mongodb.org/static/pgp/server-${MONGO_MAJOR}.asc" | sudo gpg --dearmor -o "/usr/share/keyrings/mongodb-server-${MONGO_MAJOR}.gpg"
  echo "deb [signed-by=/usr/share/keyrings/mongodb-server-${MONGO_MAJOR}.gpg] https://repo.mongodb.org/apt/${ID} ${VERSION_CODENAME}/mongodb-org/${MONGO_MAJOR} $( [ "$ID" = ubuntu ] && echo multiverse || echo main )" \
    | sudo tee "/etc/apt/sources.list.d/mongodb-org-${MONGO_MAJOR}.list" >/dev/null
  sudo apt-get update
  sudo apt-get install -y mongodb-org
fi
sudo systemctl enable --now mongod
mongod --version | head -1

echo "== pm2 on boot =="
sudo env PATH="$PATH:/usr/bin" pm2 startup systemd -u "$USER" --hp "$HOME" >/dev/null

mkdir -p "$HOME/icici"

echo ""
echo "Done. Next, from your machine:"
echo "  scripts/deploy.sh"
echo "  scp .env config.yml karthik@karthik:~/icici/"
echo "Then on the server: cd ~/icici && npm install && (cd frontend && npm install) && pm2 start dist/orchestrator.js --name icici && pm2 save"
