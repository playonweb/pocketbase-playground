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

NEED_DOWNLOAD=0
if [ ! -f "./pocketbase" ]; then
  NEED_DOWNLOAD=1
else
  CURRENT_VER="$(./pocketbase --version 2>/dev/null || true)"
  if [[ "$CURRENT_VER" != *"$PB_VERSION"* ]]; then
    echo "PocketBase version mismatch (found '$CURRENT_VER', expected '$PB_VERSION'). Re-downloading..."
    NEED_DOWNLOAD=1
  else
    echo "PocketBase binary up to date: $CURRENT_VER"
  fi
fi

if [ "$NEED_DOWNLOAD" -eq 1 ]; then
  URL="https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/v${PB_VERSION}/pocketbase_${PB_VERSION}_${OS}_${ARCH}.zip"
  echo "Downloading PocketBase v${PB_VERSION} (${OS}_${ARCH}) from ${URL}..."
  curl -fsSL "$URL" -o pocketbase.zip
  unzip -o pocketbase.zip pocketbase
  rm -f pocketbase.zip
  chmod +x ./pocketbase
fi

echo "Running migrations..."
./pocketbase migrate up

echo "Seeding default superuser..."
./pocketbase superuser upsert admin@playground.local password123456

echo "Setup complete!"
