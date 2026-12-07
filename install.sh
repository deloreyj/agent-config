#!/usr/bin/env bash
# Install this repo's agent config on the current machine.
set -euo pipefail
repo="$(cd "$(dirname "$0")" && pwd)"
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$agent_dir"

# Global instructions
if [ -e "$agent_dir/AGENTS.md" ] && [ ! -L "$agent_dir/AGENTS.md" ]; then
  mv "$agent_dir/AGENTS.md" "$agent_dir/AGENTS.md.bak"
fi
ln -sfn "$repo/AGENTS.md" "$agent_dir/AGENTS.md"

# Extensions + skills (pi package)
pi install "$repo"
