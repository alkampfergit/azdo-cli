#!/bin/sh
# Run inside the caddy container:
#   docker compose -p azdo-cli_devcontainer -f .devcontainer/docker-compose.yml exec caddy fetch-secrets.sh
# Reads the integration-test .env secret from Key Vault (the same vault and secret
# as scripts/get-secret.sh) with one Azure login, and keeps two entries from it.
# Each is stored where Caddy reads it per request (the azdo-proxy volume):
#   - AZDO_PAT: the Basic credential Caddy injects into Azure DevOps calls.
#   - CLAUDE_CODE_OAUTH_TOKEN: the Bearer credential Caddy injects into Anthropic
#     API calls.
# Then Caddy is reloaded. Neither value is printed, and nothing is written unless
# both entries are present and valid.
#
# The same secret feeds scripts/sync-env-to-gh-secrets.zsh, which never copies
# CLAUDE_CODE_OAUTH_TOKEN into GitHub Actions secrets.
#
# The Azure login is only needed to read the secret, so it is always removed
# when the script ends: the token cache is a credential for the whole Azure
# account, while the PAT is limited to its own scopes. ~/.azure is also a
# tmpfs (docker-compose.yml), so nothing survives the container.
set -eu

VAULT_NAME="${AZDO_CLI_VAULT_NAME:-alk-agent-vault}"
SECRET_NAME="${AZDO_CLI_SECRET_NAME:-azdo-cli-dotenv}"
# The Caddyfile reads these two paths directly. The override is for local tests only.
PROXY_DIR="${AZDO_PROXY_DIR:-/run/azdo}"
AUTH_FILE="$PROXY_DIR/proxy-auth"
CLAUDE_FILE="$PROXY_DIR/claude-token"

cleanup() {
  az logout >/dev/null 2>&1 || true
  az account clear >/dev/null 2>&1 || true
  # Belt and braces if logout failed: drop whatever the CLI cached.
  rm -rf "${HOME:-/home/caddy}/.azure"/* 2>/dev/null || true
}
# EXIT alone does not run on an unhandled signal; turn HUP/INT/TERM into an exit.
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if ! az account show >/dev/null 2>&1; then
  echo "Not logged in to Azure. Running 'az login'..."
  az login --use-device-code >/dev/null
fi

echo "Reading secret '$SECRET_NAME' from vault '$VAULT_NAME'..."
# A separate assignment, so `set -e` stops on an Azure CLI failure (access,
# network, missing vault) instead of it being masked by the parsing below.
secret=$(az keyvault secret show --vault-name "$VAULT_NAME" --name "$SECRET_NAME" --query value -o tsv)

# Prints the value of one KEY=VALUE entry from the dotenv text in $secret, or
# nothing if the key is absent. Quotes are removed. Trailing whitespace goes
# before the quotes, so `AZDO_PAT="x"  ` yields x. The anchored pattern does not
# match longer keys such as CLAUDE_CODE_OAUTH_TOKEN_OLD.
dotenv_value() {
  printf '%s\n' "$secret" | tr -d '\r' | sed -n "s/^$1[[:space:]]*=[[:space:]]*//p" | head -n1 \
    | sed -e 's/[[:space:]]*$//' -e 's/^["'"'"']//' -e 's/["'"'"']$//'
}

pat=$(dotenv_value AZDO_PAT)
if [ -z "$pat" ]; then
  echo "Error: no AZDO_PAT entry in the secret." >&2
  exit 1
fi

claude_token=$(dotenv_value CLAUDE_CODE_OAUTH_TOKEN)
if [ -z "$claude_token" ]; then
  echo "Error: no non-empty CLAUDE_CODE_OAUTH_TOKEN entry in the secret." >&2
  exit 1
fi
# A value with whitespace inside is not a token. Refuse it rather than send a broken header.
case "$claude_token" in
  *[[:space:]]*) echo "Error: CLAUDE_CODE_OAUTH_TOKEN must hold the token alone, with no spaces." >&2; exit 1 ;;
esac

umask 077
printf ':%s' "$pat" | base64 | tr -d '\n' > "$AUTH_FILE.tmp"
printf '%s' "$claude_token" > "$CLAUDE_FILE.tmp"
mv "$AUTH_FILE.tmp" "$AUTH_FILE"
mv "$CLAUDE_FILE.tmp" "$CLAUDE_FILE"
caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
echo "Secrets stored; Caddy reloaded; Azure login removed."
