import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeleteCommand } from '../../src/commands/delete.js';
import {
  createCommandRunner,
  describeCommandErrors,
  getExitCode,
  getStderr,
  getStdout,
  setupProcessSpies,
} from './helpers/command-test-utils.js';

vi.mock('../../src/services/azdo-client.js', () => ({
  deleteWorkItem: vi.fn(),
}));

vi.mock('../../src/services/auth.js', () => ({
  requireAuthCredential: vi.fn(),
}));

vi.mock('../../src/services/context.js', () => ({
  resolveContext: vi.fn(),
}));

vi.mock('../../src/services/command-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/command-helpers.js')>();
  return { ...actual, promptYesNo: vi.fn() };
});

import { deleteWorkItem } from '../../src/services/azdo-client.js';
import { requireAuthCredential } from '../../src/services/auth.js';
import { resolveContext } from '../../src/services/context.js';
import { promptYesNo } from '../../src/services/command-helpers.js';

const run = createCommandRunner(createDeleteCommand);
const originalIsTTY = process.stdin.isTTY;

function setTTY(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveContext).mockReturnValue({ org: 'testorg', project: 'testproj' });
  vi.mocked(requireAuthCredential).mockResolvedValue({ pat: 'test-pat', source: 'env', kind: 'pat' });
  vi.mocked(deleteWorkItem).mockResolvedValue({
    workItemId: 42,
    recycleBin: true,
    deletedBy: 'Alice <alice@contoso.com>',
    deletedDate: '2026-12-16T14:30:00Z',
  });
  setTTY(false);
  setupProcessSpies();
});

afterEach(() => {
  setTTY(originalIsTTY);
  vi.restoreAllMocks();
});

describe('delete command', () => {
  it('moves the work item to the recycle bin with --yes', async () => {
    await run(['42', '--yes']);

    expect(deleteWorkItem).toHaveBeenCalledWith(
      { org: 'testorg', project: 'testproj' },
      42,
      expect.objectContaining({ pat: 'test-pat' }),
    );
    expect(getStdout()).toBe('Moved work item #42 to the recycle bin\n');
    expect(getExitCode()).toBe(0);
  });

  it('prints the result as JSON with --json', async () => {
    await run(['42', '--yes', '--json']);

    expect(JSON.parse(getStdout())).toEqual({
      workItemId: 42,
      recycleBin: true,
      deletedBy: 'Alice <alice@contoso.com>',
      deletedDate: '2026-12-16T14:30:00Z',
    });
  });

  it('refuses without --yes in a non-interactive shell and deletes nothing', async () => {
    await run(['42']);

    expect(getStderr()).toContain('confirmation required');
    expect(getExitCode()).toBe(1);
    expect(deleteWorkItem).not.toHaveBeenCalled();
    expect(promptYesNo).not.toHaveBeenCalled();
  });

  it('deletes after a "yes" answer on a TTY', async () => {
    setTTY(true);
    vi.mocked(promptYesNo).mockResolvedValue(true);

    await run(['42']);

    expect(promptYesNo).toHaveBeenCalledWith('Move work item 42 to the recycle bin? [y/N] ');
    expect(deleteWorkItem).toHaveBeenCalledTimes(1);
    expect(getExitCode()).toBe(0);
  });

  it('aborts after a "no" answer on a TTY', async () => {
    setTTY(true);
    vi.mocked(promptYesNo).mockResolvedValue(false);

    await run(['42']);

    expect(getStderr()).toContain('Aborted: work item not deleted.');
    expect(getExitCode()).toBe(1);
    expect(deleteWorkItem).not.toHaveBeenCalled();
    expect(getStdout()).toBe('');
  });

  it('rejects an invalid id before any API call', async () => {
    await run(['abc', '--yes']);

    expect(getStderr()).toContain('Work item ID must be a positive integer');
    expect(getExitCode()).toBe(1);
    expect(deleteWorkItem).not.toHaveBeenCalled();
  });

  it('rejects --org without --project', async () => {
    await run(['42', '--yes', '--org', 'other']);

    expect(getStderr()).toContain('--org and --project must both be provided');
    expect(deleteWorkItem).not.toHaveBeenCalled();
  });

  it('does not offer a permanent delete option', () => {
    const longs = createDeleteCommand().options.map((option) => option.long);
    expect(longs).not.toContain('--destroy');
  });

  describe('errors', () => {
    describeCommandErrors(vi.mocked(deleteWorkItem), run, ['42', '--yes']);
  });
});
