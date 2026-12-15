#!/usr/bin/env bash
set -euo pipefail

PB_VERSION="${PB_VERSION:-0.43.1}"
OS=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH=$(uname -m)

case "$ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH"; exit 1 ;;
esac

if [ ! -f "./pocketbase" ]; then
  URL="https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/v${PB_VERSION}/pocketbase_${PB_VERSION}_${OS}_${ARCH}.zip"
  echo "Downloading PocketBase v${PB_VERSION} (${OS}_${ARCH}) from ${URL}..."
  curl -fsSL "$URL" -o pocketbase.zip
  unzip -o pocketbase.zip pocketbase
  rm -f pocketbase.zip
  chmod +x ./pocketbase
else
  echo "PocketBase binary already exists: $(./pocketbase --version)"
fi

echo "Running migrations..."
./pocketbase migrate up

echo "Seeding default superuser..."
./pocketbase superuser upsert admin@playground.local password123456

echo "Setup complete!"
