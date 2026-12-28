#!/usr/bin/env bash
set -u -o pipefail

cd /workspaces/azdo-cli || exit 1

# cron gives its jobs a minimal environment, so the variables docker-compose.yml
# sets for the app container are not inherited. Set the ones the agent needs
# here, as placeholders only: the real PAT and Claude token live in the caddy
# container. The test-only settings (AZDO_ORG, AZDO_PROJECT, AZDO_REPO,
# AZDO_PR_ID) are left out on purpose.
export AZDO_PAT=devcontainer-proxy
export AZDO_API_BASE_URL=http://caddy:8080/azdo
export ANTHROPIC_BASE_URL=http://caddy:8080/claude
export CLAUDE_CODE_OAUTH_TOKEN=devcontainer-proxy

# Run through a login shell so PATH additions from postcreate (npm globals,
# ~/.local/bin, brew) are available to the tick.
if [[ -x /usr/bin/zsh ]]; then
    exec /usr/bin/zsh -lic 'exec automata do-work --silent'
fi

exec /bin/bash -lc 'exec automata do-work --silent'
