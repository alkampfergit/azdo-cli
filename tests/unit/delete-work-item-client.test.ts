import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteWorkItem } from '../../src/services/azdo-client.js';
import { testContext as ctx, testPat as pat, makeFetchResponse, makeErrorResponse } from './helpers/api-test-utils.js';

const WORK_ITEM_URL = 'https://dev.azure.com/testorg/testproject/_apis/wit/workitems/42?api-version=7.1';

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('deleteWorkItem', () => {
  it('sends DELETE without destroy and maps the response', async () => {
    vi.mocked(fetch).mockResolvedValue(makeFetchResponse({
      id: 42,
      code: 200,
      deletedBy: 'Alice <alice@contoso.com>',
      deletedDate: '2026-12-16T14:30:00Z',
      name: 'Fix the thing',
      project: 'testproject',
      type: 'Task',
    }));

    const result = await deleteWorkItem(ctx, 42, pat);

    expect(result).toEqual({
      workItemId: 42,
      recycleBin: true,
      deletedBy: 'Alice <alice@contoso.com>',
      deletedDate: '2026-12-16T14:30:00Z',
    });
    expect(fetch).toHaveBeenCalledWith(WORK_ITEM_URL, expect.objectContaining({ method: 'DELETE' }));
    const calledUrl = String(vi.mocked(fetch).mock.calls[0][0]);
    expect(calledUrl).not.toContain('destroy');
  });

  it('accepts an empty response body', async () => {
    vi.mocked(fetch).mockResolvedValue(makeFetchResponse(null, 204));

    await expect(deleteWorkItem(ctx, 42, pat)).resolves.toEqual({
      workItemId: 42,
      recycleBin: true,
      deletedBy: null,
      deletedDate: null,
    });
  });

  it.each([
    [401, 'AUTH_FAILED'],
    [403, 'PERMISSION_DENIED'],
    [404, 'NOT_FOUND'],
    [500, 'HTTP_500'],
  ])('maps %i to %s', async (status, sentinel) => {
    vi.mocked(fetch).mockResolvedValue(makeErrorResponse(status));
    await expect(deleteWorkItem(ctx, 42, pat)).rejects.toThrow(sentinel);
  });
});
