#!/bin/sh
set -eu

mkdir -p "$HOME/.local/bin" "$HOME/.t3" "$HOME/projects"

if [ ! -f "$HOME/.bashrc" ] && [ -f /etc/skel/.bashrc ]; then
  cp /etc/skel/.bashrc "$HOME/.bashrc"
fi

exec t3 serve --host "${T3CODE_HOST:-0.0.0.0}" --port "${T3CODE_PORT:-3773}" "$@"
