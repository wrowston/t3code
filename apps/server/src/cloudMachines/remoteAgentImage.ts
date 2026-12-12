// Kept in sync with docker/remote-agent/Dockerfile and docker/remote-agent/entrypoint.sh
// (enforced by remoteAgentImage.test.ts) so packaged/SEA servers can run `fly deploy --remote-only`
// without requiring a git checkout.

export const REMOTE_AGENT_DOCKERFILE = `FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

# Core OS utilities, developer CLI staples, git-lfs, and GitHub CLI
RUN apt-get update && apt-get install -y --no-install-recommends \\
    build-essential \\
    ca-certificates \\
    curl \\
    fd-find \\
    fzf \\
    git \\
    git-lfs \\
    gnupg \\
    jq \\
    lsof \\
    nano \\
    openssh-client \\
    pkg-config \\
    python3 \\
    python3-venv \\
    ripgrep \\
    rsync \\
    sqlite3 \\
    sudo \\
    tmux \\
    unzip \\
    vim \\
    wget \\
    zip \\
    zsh \\
    zstd \\
  && ln -sf /usr/bin/fdfind /usr/local/bin/fd \\
  && install -m 0755 -d /etc/apt/keyrings \\
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \\
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \\
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \\
  && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \\
  && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \\
  && apt-get update \\
  && apt-get install -y --no-install-recommends gh nodejs \\
  && corepack enable \\
  && git lfs install --system \\
  && rm -rf /var/lib/apt/lists/*

# Bun, uv, and mise installed outside $HOME so mounting the Fly volume at /home/t3 never shadows them
ENV BUN_INSTALL=/opt/bun
RUN curl -fsSL https://bun.sh/install | bash \\
  && ln -sf /opt/bun/bin/bun /usr/local/bin/bun \\
  && ln -sf /opt/bun/bin/bunx /usr/local/bin/bunx \\
  && curl -fsSL https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh \\
  && curl -fsSL https://mise.run | env MISE_INSTALL_PATH=/usr/local/bin/mise sh \\
  && chmod -R a+rX /opt/bun

# T3 CLI installed outside $HOME (runtime state still uses $HOME/.t3 on the persistent volume)
RUN env T3CODE_HOME=/opt/t3 T3CODE_INSTALL_BIN_DIR=/usr/local/bin sh -c 'curl -fsSL https://t3.codes/install.sh | sh' \\
  && chmod -R a+rX /opt/t3

# Preinstall supported coding agent CLIs using T3 Code's official vendor scripts into /opt/t3-tools
RUN mkdir -p /opt/t3-tools/.local/bin \\
  && env HOME=/opt/t3-tools bash -c 'curl -fsSL https://claude.ai/install.sh | bash' \\
  && env HOME=/opt/t3-tools CODEX_NON_INTERACTIVE=1 sh -c 'curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh' \\
  && env HOME=/opt/t3-tools bash -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash' \\
  && chmod -R a+rX /opt/t3-tools

# Non-root user \`t3\` (UID/GID 1000) with passwordless sudo; /home/t3 is mounted on a Fly persistent volume
RUN if id -u ubuntu >/dev/null 2>&1; then userdel -r ubuntu; fi \\
  && groupadd --gid 1000 t3 \\
  && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/t3 --shell /bin/bash t3 \\
  && echo "t3 ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/t3 \\
  && chmod 0440 /etc/sudoers.d/t3 \\
  && chown -R 1000:1000 /home/t3

COPY entrypoint.sh /usr/local/bin/t3-remote-entrypoint
RUN chmod 0755 /usr/local/bin/t3-remote-entrypoint

USER t3
WORKDIR /home/t3

ENV HOME=/home/t3 \\
    T3CODE_HOME=/home/t3/.t3 \\
    T3CODE_NO_BROWSER=1 \\
    T3CODE_HOST=0.0.0.0 \\
    T3CODE_PORT=3773 \\
    PATH="/home/t3/.local/bin:/home/t3/.local/share/mise/shims:/opt/t3-tools/.local/bin:/opt/bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

EXPOSE 3773

ENTRYPOINT ["/usr/local/bin/t3-remote-entrypoint"]
`;

export const REMOTE_AGENT_ENTRYPOINT = `#!/bin/sh
set -eu

mkdir -p "$HOME/.local/bin" "$HOME/.t3" "$HOME/projects"

if [ ! -f "$HOME/.bashrc" ] && [ -f /etc/skel/.bashrc ]; then
  cp /etc/skel/.bashrc "$HOME/.bashrc"
fi

exec t3 serve --host "\${T3CODE_HOST:-0.0.0.0}" --port "\${T3CODE_PORT:-3773}" "$@"
`;
