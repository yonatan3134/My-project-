#!/usr/bin/env bash
# Free AI: Linux / macOS launcher
set -e
cd "$(dirname "$0")"
MODEL="${FREE_AI_MODEL:-huihui_ai/qwen3-abliterated:8b}"
export FREE_AI_MODEL="$MODEL"

if ! command -v ollama >/dev/null; then
  echo "Installing Ollama..."
  if [[ "$OSTYPE" == darwin* ]]; then
    echo "Download Ollama for Mac from https://ollama.com/download and run this again."; exit 1
  fi
  curl -fsSL https://ollama.com/install.sh | sh
fi
ollama list >/dev/null 2>&1 || { (ollama serve >/dev/null 2>&1 &); sleep 3; }
ollama list | grep -qi "$MODEL" || { echo "Downloading $MODEL (one time)..."; ollama pull "$MODEL"; }

[ -d .venv ] || python3 -m venv .venv
. .venv/bin/activate
pip install -q -r requirements.txt
( sleep 1; (xdg-open http://127.0.0.1:8765 || open http://127.0.0.1:8765) >/dev/null 2>&1 ) &
exec python server.py "$@"
