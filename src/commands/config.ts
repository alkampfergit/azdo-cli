import { Command } from 'commander';
import { createInterface } from 'node:readline';
import {
  setConfigValue,
  getConfigValue,
  unsetConfigValue,
  setOrgScopedValue,
  getOrgScopedValue,
  unsetOrgScopedValue,
  copyOrgScope,
  moveOrgScope,
  deleteOrgScope,
  loadConfig,
  SETTINGS,
  type SettingDefinition,
} from '../services/config-store.js';
import { offerKeyringToDpapiCopy, type CopyChoice, type DpapiCopyOutcome } from '../services/dpapi-copy.js';
import type { CliConfig, ConfigValue } from '../types/work-item.js';
import { runSequentially } from '../lib/async.js';

function formatConfigValue(
  value: ConfigValue,
  unsetFallback = '',
): string | boolean {
  if (value === undefined) {
    return unsetFallback;
  }

  return Array.isArray(value) ? value.join(',') : value;
}

interface ConfigListEntry {
  scope: string;
  key: string;
  value: ConfigValue;
}

function buildConfigListEntries(cfg: CliConfig): ConfigListEntry[] {
  const entries: ConfigListEntry[] = SETTINGS.map((s) => ({
    scope: 'default',
    key: s.key,
    value: cfg[s.key] as ConfigValue,
  }));

  for (const [orgName, scope] of Object.entries(cfg.organizations ?? {})) {
    for (const [k, v] of Object.entries(scope as Record<string, unknown>)) {
      entries.push({ scope: orgName, key: k, value: v as ConfigValue });
    }
  }

  return entries;
}

function writeConfigList(cfg: CliConfig): void {
  // Wide enough for the longest key (global or org-scoped) plus a separating space.
  const orgKeys = Object.values(cfg.organizations ?? {}).flatMap((scope) => (scope ? Object.keys(scope) : []));
  const keyWidth = Math.max(10, ...SETTINGS.map((s) => s.key.length + 1), ...orgKeys.map((k) => k.length + 1));
  const valueWidth = 30;
  const scopeWidth = 12;

  process.stdout.write(
    `${'scope'.padEnd(scopeWidth)}${'key'.padEnd(keyWidth)}${'value'.padEnd(valueWidth)}description\n`,
  );

  for (const setting of SETTINGS) {
    const raw = cfg[setting.key] as ConfigValue;
    const value = formatConfigValue(raw, '(not set)');
    const marker = raw === undefined && setting.required ? ' *' : '';
    process.stdout.write(
      `${'default'.padEnd(scopeWidth)}${setting.key.padEnd(keyWidth)}${String(value).padEnd(valueWidth)}${setting.description}${marker}\n`,
    );
  }

  for (const [orgName, scope] of Object.entries(cfg.organizations ?? {})) {
    const orgScope = scope;
    const scopedSettings = (Object.entries(orgScope) as [string, unknown][]);
    for (const [k, v] of scopedSettings) {
      const value = formatConfigValue(v as ConfigValue, '(not set)');
      process.stdout.write(
        `${orgName.padEnd(scopeWidth)}${k.padEnd(keyWidth)}${String(value).padEnd(valueWidth)}\n`,
      );
    }
  }

  const hasUnset = SETTINGS.some((s) => s.required && cfg[s.key] === undefined);
  if (hasUnset) {
    process.stdout.write(
      '\n* = required but not configured. Run "azdo config wizard" to set up.\n',
    );
  }
}

interface SetOptions {
  org?: string;
  json?: boolean;
  copyCredentials?: boolean;
}

// Switching to DPAPI would otherwise strand every credential already in
// Credential Manager; the service does the work, this only supplies the I/O.
async function offerCopy(options: SetOptions): Promise<DpapiCopyOutcome> {
  let choice: CopyChoice = 'ask';
  if (options.copyCredentials === true) choice = 'yes';
  else if (options.copyCredentials === false) choice = 'no';
  const interactive = !options.json && Boolean(process.stdin.isTTY) && Boolean(process.stderr.isTTY);
  let rl: ReturnType<typeof createInterface> | undefined;
  try {
    return await offerKeyringToDpapiCopy(choice, {
      interactive,
      ask: (prompt) => {
        rl ??= createInterface({ input: process.stdin, output: process.stderr });
        return createAsk(rl)(prompt);
      },
      notice: (message) => process.stderr.write(message),
    });
  } finally {
    rl?.close();
  }
}

function createAsk(
  rl: ReturnType<typeof createInterface>,
): (prompt: string) => Promise<string> {
  return (prompt: string) => new Promise((resolve) => rl.question(prompt, resolve));
}

async function promptForSetting(
  cfg: CliConfig,
  setting: SettingDefinition,
  ask: (prompt: string) => Promise<string>,
): Promise<void> {
  const currentDisplay = String(formatConfigValue(cfg[setting.key] as ConfigValue, ''));
  const requiredTag = setting.required ? ' (required)' : ' (optional)';
  process.stderr.write(`${setting.description}${requiredTag}\n`);
  if (setting.example) {
    process.stderr.write(`  Example: ${setting.example}\n`);
  }

  const defaultHint = currentDisplay ? ` [${currentDisplay}]` : '';
  const answer = await ask(`  ${setting.key}${defaultHint}: `);
  const trimmed = answer.trim();

  if (trimmed) {
    setConfigValue(setting.key, trimmed);
    process.stderr.write(`  -> Set "${setting.key}" to "${trimmed}"\n\n`);
    return;
  }

  if (currentDisplay) {
    process.stderr.write(`  -> Kept "${setting.key}" as "${currentDisplay}"\n\n`);
    return;
  }

  process.stderr.write(`  -> Skipped "${setting.key}"\n\n`);
}

const SETTING_TYPE_LABEL: Record<SettingDefinition['type'], string> = {
  string: 'string',
  'string[]': 'comma-separated list',
  boolean: 'true | false',
};

function describeSettingValues(setting: SettingDefinition): string {
  if (!setting.values) return `type: ${SETTING_TYPE_LABEL[setting.type]}`;
  const list = setting.values.map((v) => (v.note ? `${v.value} (${v.note})` : v.value)).join(', ');
  return `values: ${list}`;
}

/**
 * The "Settings" block of `azdo config --help`, rendered from the registry so
 * a new key, value or env override shows up here without a second edit — the
 * issue that motivated it was `credentialStore dpapi` being settable but not
 * discoverable from the command itself.
 */
export function renderSettingsHelp(settings: readonly SettingDefinition[] = SETTINGS): string {
  const keyWidth = Math.max(...settings.map((s) => s.key.length)) + 3;
  const indent = ' '.repeat(2 + keyWidth);
  const lines: string[] = ['Settings (azdo config set <key> <value>):', ''];

  for (const setting of settings) {
    const facts = [
      describeSettingValues(setting),
      `scope: ${setting.scoped ? 'global, or per organization with --org <org>' : 'global only'}`,
      ...(setting.required ? ['required'] : []),
      ...(setting.env ? [`env: ${setting.env} overrides the stored value`] : []),
      `example: azdo config set ${setting.key} ${setting.example}`,
    ];

    lines.push(
      `  ${setting.key.padEnd(keyWidth)}${setting.description}`,
      ...facts.map((fact) => `${indent}${fact}`),
      '',
    );
  }

  return lines.join('\n').trimEnd();
}

const KEY_ARGUMENT_HELP = `setting key (${SETTINGS.map((s) => s.key).join(', ')})`;
const KEY_HELP_POINTER =
  '\nRun `azdo config --help` for each setting\'s meaning, accepted values and scope.\n';

export function createConfigCommand(): Command {
  const config = new Command('config');
  config.description('Manage CLI settings');

  config.addHelpText('after', `\n${renderSettingsHelp()}`);

  // Credentials deliberately live outside this file (`config list` never shows
  // a token), so `config --help` is where a user looks for "which token is the
  // CLI using?" and finds nothing. Spelling the resolution order out here is
  // what turns an auth failure into something diagnosable.
  config.addHelpText(
    'after',
    [
      '',
      'Credentials are NOT stored in the configuration file. They are resolved in this order:',
      '  1. the AZDO_PAT environment variable (wins over everything below)',
      '  2. the OS credential store, per organization (see `azdo auth login`) — or, with',
      '     `credentialStore` set to dpapi (Windows), DPAPI-encrypted files in ~/.azdo/credentials',
      '  3. a .env file with AZDO_PAT, searched upwards from the working directory',
      '',
      'Only AZDO_PAT is read — AZURE_DEVOPS_PAT, AZURE_DEVOPS_EXT_PAT and AZDO_TOKEN are ignored.',
      'A pull request command needs a credential with the Code (Read) scope, or Code (Read & Write)',
      'to post, edit or resolve comments; Work Items scopes alone are not enough.',
      'Run `azdo auth diagnose` to see which credential is in use.',
    ].join('\n'),
  );

  const set = new Command('set');
  set
    .description('Set a configuration value')
    .argument('<key>', KEY_ARGUMENT_HELP)
    .argument('<value>', 'setting value')
    .option('--org <org>', 'set value in an org-scoped configuration')
    .option('--json', 'output in JSON format')
    .option('--copy-credentials', 'with credentialStore dpapi: copy Credential Manager credentials without asking')
    .option('--no-copy-credentials', 'with credentialStore dpapi: do not offer to copy Credential Manager credentials')
    .addHelpText('after', KEY_HELP_POINTER)
    // Deliberately not `async`: only the DPAPI copy offer awaits, so every
    // other `config set` still completes (and fails) synchronously.
    .action((key: string, value: string, options: SetOptions): Promise<void> | void => {
      try {
        if (options.org) {
          setOrgScopedValue(options.org, key, value);
        } else {
          setConfigValue(key, value);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.exit(1);
      }

      const output: Record<string, unknown> = { key, value, scope: options.org ?? 'default' };
      if (key === 'fields') {
        output.value = value.split(',').map((s) => s.trim());
      }
      if (!options.json) {
        const scopeTag = options.org ? ` (org: ${options.org})` : '';
        process.stdout.write(`Set "${key}" to "${value}"${scopeTag}\n`);
      }

      const writeJson = (): void => {
        if (options.json) process.stdout.write(JSON.stringify(output) + '\n');
      };
      if (!options.org && key === 'credentialStore' && loadConfig().credentialStore === 'dpapi') {
        return offerCopy(options).then((outcome) => {
          output.credentialsCopied = outcome.copied;
          writeJson();
        });
      }
      writeJson();
    });

  const get = new Command('get');
  get
    .description('Get a configuration value')
    .argument('<key>', KEY_ARGUMENT_HELP)
    .option('--org <org>', 'read from an org-scoped configuration')
    .option('--json', 'output in JSON format')
    .addHelpText('after', KEY_HELP_POINTER)
    .action((key: string, options: { org?: string; json?: boolean }) => {
      try {
        const value = options.org ? getOrgScopedValue(options.org, key) : getConfigValue(key);

        if (options.json) {
          process.stdout.write(
            JSON.stringify({ key, value: value ?? null, scope: options.org ?? 'default' }) + '\n',
          );
        } else if (value === undefined) {
          process.stdout.write(`Setting "${key}" is not configured.\n`);
        } else if (Array.isArray(value)) {
          process.stdout.write(value.join(',') + '\n');
        } else {
          process.stdout.write(String(value) + '\n');
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.exit(1);
      }
    });

  const list = new Command('list');
  list
    .description('List all configuration values')
    .option('--json', 'output in JSON format')
    .action((options: { json?: boolean }) => {
      const cfg = loadConfig();

      if (options.json) {
        const entries = buildConfigListEntries(cfg);
        process.stdout.write(JSON.stringify(entries) + '\n');
        return;
      }

      writeConfigList(cfg);
    });

  const unset = new Command('unset');
  unset
    .description('Remove a configuration value')
    .argument('<key>', KEY_ARGUMENT_HELP)
    .option('--org <org>', 'remove from an org-scoped configuration')
    .option('--json', 'output in JSON format')
    .addHelpText('after', KEY_HELP_POINTER)
    .action((key: string, options: { org?: string; json?: boolean }) => {
      try {
        if (options.org) {
          unsetOrgScopedValue(options.org, key);
        } else {
          unsetConfigValue(key);
        }

        if (options.json) {
          process.stdout.write(JSON.stringify({ key, unset: true, scope: options.org ?? 'default' }) + '\n');
        } else {
          const scopeTag = options.org ? ` (org: ${options.org})` : '';
          process.stdout.write(`Unset "${key}"${scopeTag}\n`);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.exit(1);
      }
    });

  const wizard = new Command('wizard');
  wizard
    .description('Interactive wizard to configure all settings')
    .action(async () => {
      if (!process.stdin.isTTY) {
        process.stderr.write(
          'Error: Wizard requires an interactive terminal.\n',
        );
        process.exit(1);
      }

      const cfg = loadConfig();
      const rl = createInterface({
        input: process.stdin,
        output: process.stderr,
      });

      const ask = createAsk(rl);

      process.stderr.write('Azure DevOps CLI - Configuration Wizard\n');
      process.stderr.write('=======================================\n\n');

      // credentialStore is an SSH-session opt-in, not first-run setup — set it explicitly with `config set`.
      const wizardSettings = SETTINGS.filter((setting) => setting.key !== 'credentialStore');
      await runSequentially(wizardSettings, (setting) => promptForSetting(cfg, setting, ask));

      rl.close();
      process.stderr.write('Configuration complete!\n');
    });

  const orgCopy = new Command('org-copy');
  orgCopy
    .description('Copy settings from one scope to another (use "default" as source to copy top-level settings)')
    .argument('<from>', 'source scope name or "default"')
    .argument('<to>', 'destination org name')
    .option('--force', 'overwrite existing values on collision')
    .action((from: string, to: string, options: { force?: boolean }) => {
      try {
        copyOrgScope(from, to, options.force ?? false);
        process.stdout.write(`Copied scope "${from}" to "${to}"\n`);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.exit(1);
      }
    });

  const orgMove = new Command('org-move');
  orgMove
    .description('Move settings from one org scope to another')
    .argument('<from>', 'source org name')
    .argument('<to>', 'destination org name')
    .option('--force', 'overwrite existing values on collision')
    .action((from: string, to: string, options: { force?: boolean }) => {
      try {
        moveOrgScope(from, to, options.force ?? false);
        process.stdout.write(`Moved scope "${from}" to "${to}"\n`);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.exit(1);
      }
    });

  const orgDelete = new Command('org-delete');
  orgDelete
    .description('Delete an org-scoped configuration')
    .argument('<name>', 'org name')
    .action((name: string) => {
      try {
        deleteOrgScope(name);
        process.stdout.write(`Deleted scope "${name}"\n`);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.exit(1);
      }
    });

  config.addCommand(set);
  config.addCommand(get);
  config.addCommand(list);
  config.addCommand(unset);
  config.addCommand(orgCopy);
  config.addCommand(orgMove);
  config.addCommand(orgDelete);
  config.addCommand(wizard);

  return config;
}
