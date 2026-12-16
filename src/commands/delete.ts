import { Command } from 'commander';
import type { AzdoContext, DeleteWorkItemResult } from '../types/work-item.js';
import { deleteWorkItem } from '../services/azdo-client.js';
import { requireAuthCredential } from '../services/auth.js';
import { resolveContext } from '../services/context.js';
import {
  parseWorkItemId,
  validateOrgProjectPair,
  handleCommandError,
  promptYesNo,
} from '../services/command-helpers.js';

interface DeleteOptions {
  yes?: boolean;
  json?: boolean;
  org?: string;
  project?: string;
}

/**
 * Asks for confirmation unless `--yes` was given. A non-interactive shell
 * without `--yes` is refused rather than auto-confirmed.
 */
async function confirmDelete(id: number, options: DeleteOptions): Promise<boolean> {
  if (options.yes === true) return true;
  if (!process.stdin.isTTY) {
    process.stderr.write(
      'Error: confirmation required. Re-run with --yes to skip the prompt in a non-interactive shell.\n',
    );
    process.exitCode = 1;
    return false;
  }
  const confirmed = await promptYesNo(`Move work item ${id} to the recycle bin? [y/N] `);
  if (!confirmed) {
    process.stderr.write('Aborted: work item not deleted.\n');
    process.exitCode = 1;
  }
  return confirmed;
}

function writeResult(result: DeleteWorkItemResult, json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  process.stdout.write(`Moved work item #${result.workItemId} to the recycle bin\n`);
}

export function createDeleteCommand(): Command {
  const command = new Command('delete');

  command
    .description('Delete a work item (moves it to the recycle bin, where it can be restored)')
    .argument('<id>', 'work item ID')
    .option('-y, --yes', 'skip the interactive confirmation prompt')
    .option('--json', 'output JSON')
    .option('--org <org>', 'Azure DevOps organization')
    .option('--project <project>', 'Azure DevOps project')
    .action(async (idStr: string, options: DeleteOptions) => {
      const id = parseWorkItemId(idStr);
      validateOrgProjectPair(options);

      let context: AzdoContext | undefined;

      try {
        context = resolveContext(options);
        const credential = await requireAuthCredential(context.org);

        if (!(await confirmDelete(id, options))) return;

        const result = await deleteWorkItem(context, id, credential);
        writeResult(result, options.json === true);
      } catch (err: unknown) {
        handleCommandError(err, id, context, 'write');
      }
    });

  return command;
}
