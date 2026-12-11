#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> Setting up Lawn Dart OS Backend (Python)..."
cd "$ROOT_DIR/ground_station/backend"
python3 -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements.txt

echo "==> Setting up Lawn Dart OS Frontend (Node.js)..."
cd "$ROOT_DIR/ground_station/frontend"
npm install

echo ""
echo "Setup complete! Run ./scripts/start.sh to launch Lawn Dart OS."
