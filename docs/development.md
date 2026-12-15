# Development

## Prerequisites

- Node.js LTS, 22.12 or later (commander 15, vitest 5 and tsup 9 require it)
- npm

## Setup

```bash
git clone https://github.com/alkampfergit/azdo-cli.git
cd azdo-cli
npm install
```

## Scripts

| Command | Description |
| --- | --- |
| `npm run build` | Build the CLI with tsup |
| `npm test` | Build and run unit plus integration tests with vitest |
| `npm run test:unit` | Build and run unit tests with vitest |
| `npm run test:integration` | Build and run integration tests with vitest |
| `npm run lint` | Lint source files with ESLint |
| `npm run typecheck` | Type-check with tsc (no emit) |
| `npm run format` | Check formatting with Prettier |
| `npm run sonar:local` | Run the SonarCloud rules and the duplication check locally (see [sonar-local.md](sonar-local.md)) |
| `npm run sonar:sync` | Download the SonarCloud quality profile again (needs network) |

## Dev container tooling

`.devcontainer/postcreate.sh` bootstraps the agent tooling used in this repo.
Two constraints it follows, both enforced by the SonarCloud shell rules:

- Every `curl` installer pins the protocol (`--proto '=https' --tlsv1.2`, held
  once in the `CURL_TLS_ARGS` array at the top of the script), so a redirect
  cannot downgrade a script that is piped straight into a shell.
- Package installs avoid running third-party lifecycle / build scripts:
  `npm install -g ... --ignore-scripts`, and `uv tool install ... --no-build`.

The `--no-build` rule is why **spec-kit is installed from its PyPI release**
(`uv tool install specify-cli --no-build`) rather than from
`git+https://github.com/github/spec-kit.git`: a git source has no wheel, so uv
refuses to install it with building disabled. The PyPI package is the same
project — installing from `main` lands on the pre-release of the same version.
If you need an unreleased spec-kit change, install it yourself with the git
source; do not put the git source back in the bootstrap script without also
dropping `--no-build`.

## Dev container: two containers and a Caddy proxy

The dev container is a Compose project with two services:

- `app`: the workspace you work in. It never holds a real PAT. Its environment
  has the placeholders `AZDO_PAT=devcontainer-proxy`,
  `AZDO_API_BASE_URL=http://caddy:8080/azdo`, `ANTHROPIC_BASE_URL=http://caddy:8080/claude`
  and `CLAUDE_CODE_OAUTH_TOKEN=devcontainer-proxy`, and the non-secret test settings
  `AZDO_REPO` and `AZDO_PR_ID`. `node_modules` lives in a named volume, so the
  host's native binaries are never shared with the container.
- `caddy`: a proxy built from `.devcontainer/caddy/Dockerfile` (Caddy plus the
  Azure CLI), running as an unprivileged user. It holds the real PAT and the
  Claude subscription token. It forwards Azure DevOps REST calls to
  `dev.azure.com`, `vssps.dev.azure.com` and legacy `<org>.visualstudio.com`
  attachment URLs, and only `/claude/v1/messages` and `count_tokens` to
  `api.anthropic.com`. The Caddyfile is baked
  into the image, not mounted from the workspace: the `app` container can write
  the workspace, and a mounted config could be edited to expose the PAT on the
  next reload. After changing `.devcontainer/Caddyfile` or the scripts, rebuild:
  `docker compose -p azdo-cli_devcontainer -f .devcontainer/docker-compose.yml up -d --build --no-deps caddy`.

`AZDO_API_BASE_URL` makes `azdo` rewrite `https://dev.azure.com/<org>/…/_apis/…`
to `${AZDO_API_BASE_URL}/<org>/…/_apis/…` (and `vssps.dev.azure.com` to
`${AZDO_API_BASE_URL}/_vssps/<org>/_apis/…`). Unset, nothing changes; a value
that is not an absolute http(s) URL stops with `INVALID_CONFIG: AZDO_API_BASE_URL …`. Caddy only
forwards `_apis` paths and answers 404 to everything else, so it is not a
general egress proxy. When the app sends the placeholder PAT, Caddy swaps in the
real one; any other credential, such as the invalid PATs the tests send on
purpose, is forwarded unchanged.

After the container is created, fetch the secrets once. The command runs inside
the `caddy` container, reads the same Key Vault secret as `scripts/get-secret.sh`,
keeps `AZDO_PAT` and `CLAUDE_CODE_OAUTH_TOKEN`, and reloads Caddy. Nothing is
written unless both are present and valid. It
starts a device-code `az login` each time and always runs `az logout` when it ends (also on SIGTERM, SIGINT or
SIGHUP), because the Azure token cache is a credential for your whole account
while the PAT is limited to its scopes. The Azure CLI state lives on a `tmpfs`,
so it is never written to disk or kept across container recreation. It never
prints either secret. The stored secrets survive container restarts, so
you only need to run it again when the PAT or the Claude token in the vault
changes or expires:

```bash
docker compose -p azdo-cli_devcontainer -f .devcontainer/docker-compose.yml exec caddy fetch-secrets.sh
```

Then run the integration tests
in the `app` container as usual (`npm run test:integration`); they need no
`.env` and no PAT. If the proxy has no PAT yet, a start-up probe
(`tests/integration/global-setup.ts`) prints a warning and the live suites skip,
and the same happens when the proxy is unreachable, so `npm test` works without
vault access. Set `AZDO_REQUIRE_PROXY=1` to make both cases fail the run
instead. Any other proxy error always fails it. The config and
credential-store tests need no Azure DevOps access and run in their own vitest
project (`integration-local`) without the probe. `scripts/cleanup-test-items.zsh`
also honours `AZDO_API_BASE_URL`. The Compose project name is `azdo-cli_devcontainer`.

**Claude Code** runs through the same proxy, so the subscription token stays in
the `caddy` container. Create the token once, on a machine with a browser, with
`claude setup-token`; it is printed, not saved. Add it to the `.env` secret
(`azdo-cli-dotenv`) as `CLAUDE_CODE_OAUTH_TOKEN=<token>`. `fetch-secrets.sh`
reads it from there alongside `AZDO_PAT`, so one secret and one fetch cover both.

That choice has two consequences. `get-secret.sh` writes the token into the
host's `../.env`, so that file is now a plaintext subscription credential: keep
it private and never commit it. The azdo CLI reads only `AZDO_PAT` from that
file. `scripts/sync-env-to-gh-secrets.zsh` skips this key, even when it is named
explicitly, so the token never becomes a GitHub Actions secret. Do not strip the
key from the host copy to avoid the first point: `set-secret.sh` uploads that
file back, and the vault would lose the token.

Do not run `/login` inside the `app` container. It writes the full subscription
login to `~/.claude/.credentials.json`, where the unattended `do-work` cron can
read it. If that file exists, run `/logout` there and delete it. The placeholder
`CLAUDE_CODE_OAUTH_TOKEN` takes precedence over a stored login, but it does not
remove the file.

Without VS Code, the `@devcontainers/cli` npm package drives the same setup:

```bash
npx @devcontainers/cli up --workspace-folder .                           # create / start
npx @devcontainers/cli exec --workspace-folder . npm run test:integration
```

## Integration test environment

Integration tests hit a real Azure DevOps instance. Create a `.env` file **one directory above the repo root** (e.g. `/workspaces/.env` when the repo lives at `/workspaces/azdo-cli`) with the following variables:

```dotenv
# Required — credentials and target org/project
AZDO_PAT=<your personal access token>
AZDO_ORG=gianmariaricci
AZDO_PROJECT=azdocli

# Required for pull-request tests
AZDO_REPO=azdocli
AZDO_PR_ID=64

# Required for pull-request + build tests
AZDO_PR_ID_WITH_BUILDS=65

# Required for work-item relation tests (read-only; the add/remove round-trip
# creates and links its own scratch work items)
AZDO_WI_WITH_RELATIONS=44920

# Required for attachment tests
AZDO_ATTACHMENT_ITEM_ID=39835
AZDO_ATTACHMENT_FILENAME=_profile.png
```

If the required variables are absent the integration tests are skipped automatically (they do not fail).

`AZDO_PAT` and `AZDO_REPO` have no built-in defaults and must always be set explicitly. All other variables fall back to the values shown above when absent. The PAT needs at minimum the **Work Items (read/write)** and **Code (read)** scopes; to run the PR thread write tests (`patchThreadStatus`) also add the **Code (write)** scope and set `AZDO_REPO`.

## Utility scripts

### sync-env-to-gh-secrets

Syncs local `.env` entries into GitHub Actions secrets for the current repository:

```bash
./scripts/sync-env-to-gh-secrets.zsh          # sync all keys
./scripts/sync-env-to-gh-secrets.zsh FOO BAR  # sync selected keys
```

The script walks upward from the current directory until it finds a `.env`, then sets each valid `KEY=VALUE` entry with `gh secret set`.

### get-secret / set-secret

The integration-test `.env` is kept in the team's Azure Key Vault. Download it
to its usual location — one directory above the repo root, outside git (see
[Integration test environment](#integration-test-environment)):

```bash
./scripts/get-secret.sh              # writes ../.env relative to the repo root
./scripts/get-secret.sh path/to/.env # or an explicit destination
```

Upload the local `.env` back after changing it:

```bash
./scripts/set-secret.sh              # reads the same ../.env
./scripts/set-secret.sh path/to/.env # or an explicit file
```

Key Vault has no separate "update" verb: `set-secret.sh` creates a new current
version of the secret, and previous versions remain retrievable. It refuses to
run if the file is missing or empty, so a stray invocation cannot blank the
secret.

Both scripts require the [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/install-azure-cli)
and prompt for a device-code login if you are not signed in. Reading needs the
**Key Vault Secrets User** role on the `alk-agent-vault` vault; writing needs
**Key Vault Secrets Officer** (or an access policy granting `secrets/set`).
Override the defaults with `AZDO_CLI_VAULT_NAME` and `AZDO_CLI_SECRET_NAME` if
your secret lives elsewhere.

On Windows, write the `.env` with LF line endings before uploading — CRLF is
stored verbatim and comes back with a trailing `\r` on every value.

The dev container installs the Azure CLI via the
`ghcr.io/devcontainers/features/azure-cli` feature, so `az` is available there
out of the box.

## Testing a branch build from npm

Every push to any branch (not only `master`/`develop`) runs the `publish` job in
`ci.yml` once `build` and `integration-tests` pass. A feature branch publishes
`<next-minor>-<branch>.<run>` (e.g. `0.22.0-feature-052-pipeline-logs-glued-progress.812`)
under the shared `dev` dist-tag; `develop` publishes `-develop.<run>` under `dev` too,
`release/*` under `next`, and `master` under `latest`.

```
npm install -g azdo-cli@dev                    # newest build from any branch
npm install -g azdo-cli@<exact-version>        # a specific branch build
```

Because `dev` is shared, use the exact version from the `Publish to npm` step of the
CI run when several branches are in flight. To republish without a new commit, re-run
the workflow's `publish` job from the Actions tab. A manual `workflow_dispatch` run
without a pull request number builds and tests but does not publish.

## Testing a pull request from npm

A maintainer can publish a preview of one open pull request and anyone can then install it:

```
npm i -g azdo-cli@pr-134
```

Start it from **Actions > CI > Run workflow** (use the default branch and type the PR number), or:

```
gh workflow run ci.yml -f pr=134
```

The PR's own `pull_request` CI run builds the preview: after lint, typecheck, build and unit tests pass, its `build` job packs a tarball and uploads it as the `preview-tarball` artifact (kept 30 days). The manual run validates the number, requires the PR to be open, and looks up the successful `pull_request` run of the PR's current head commit. It stops if there is none, so wait for the PR's CI to go green or re-run it. It then publishes that run's tarball as `<next-minor>-pr.<number>.<run>` (e.g. `0.22.0-pr.134.57`) under the dist-tag `pr-<number>`. `latest` is never touched. The version and install command appear in the run's job summary. The version comes from git tags via `scripts/compute-version.sh --pr <number> <run>`, run from the dispatched ref, never from the PR. A `pull_request` run builds the PR merged into its base branch, so the preview is exactly what CI tested.

The manual run executes no PR code at all. `build` and `integration-tests` are skipped. `publish-preview`, the only job with the npm publish permission, downloads the tarball and checks that it holds only plain files and directories under `package/`. It extracts the tarball to a temp directory. With node, it checks the package name, sets the version and drops any `publishConfig`. Then it re-packs the tarball with `tar`. It publishes with `--ignore-scripts` and a pinned `--registry`. Because no PR code runs in the default branch's context, a preview cannot poison its cache or reach its secrets. This is why CodeQL's `actions/cache-poisoning/poisonable-step` no longer fires.

**Fork PRs:** a fork's `pull_request` run has no secrets, so integration tests are skipped there and the preview rests on lint, typecheck and unit tests. The published package is still the PR's code, so read every change in a fork PR before publishing it for others to install.

`npm-tag-cleanup.yml` runs weekly (and on demand) and removes the `pr-<number>` dist-tag of every closed or merged PR; a tag is kept when the PR is open or its state cannot be read. Preview versions stay on npm. It authenticates with an `NPM_TOKEN` repository secret (a granular npm token with read and write access to `azdo-cli` only), because the trusted publisher cannot remove tags. The `ci.yml` trusted publisher is unchanged. The schedule only fires once the workflow is on the default branch.

## Security scanning

`.github/workflows/security.yml` runs [Trivy](https://github.com/aquasecurity/trivy) every 3 days (and on demand from the Actions tab) against `develop` and `master`. It is deliberately not part of `ci.yml`: vulnerabilities are discovered in code that already exists, so it does not run per push or pull request, and it is not a required PR check.

- **Gate:** any HIGH or CRITICAL finding fails the run — fixed or not (`ignore-unfixed` is off). Scanners: `vuln`, `secret`, `misconfig`, `license`; npm devDependencies are included. The package published on npm (`azdo-cli@latest`, fetched with `npm pack`) is scanned too, for vulnerabilities and secrets, in its own job.
- **Report:** each branch job uploads `trivy-report-<ref>` (`trivy-repo.json`, `trivy-repo.sarif`) and the package job uploads `trivy-report-package` (`trivy-package.json`), even when the gate fails; download it from the run's *Artifacts* section.
- **Accepted risks:** add the id to `.trivyignore` with a reason and a review date in the comment above it.
- **No code execution on the scanned branches:** the branch jobs only check out and scan; nothing from the checkout is built or run, so a scheduled run cannot write to the default branch's Actions cache from branch code (CodeQL `actions/cache-poisoning/poisonable-step`).
- **Manual run:** `gh workflow run security.yml`.
