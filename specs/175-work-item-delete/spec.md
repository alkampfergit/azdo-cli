# Spec 175: Work item delete (issue #175)

## Problem
The CLI cannot delete a work item.

## Decisions (from the issue)
- Recycle-bin delete only. Permanent delete (`destroy=true`) is out of scope (owner, 2026-12-16).
- Single id per call (agent default, not contested).

## Requirements
- FR-1: `azdo delete <id>` calls `DELETE https://dev.azure.com/{org}/{project}/_apis/wit/workitems/{id}?api-version=7.1`
  without the `destroy` parameter, so the item goes to the recycle bin and can be restored.
- FR-2: No `--destroy` (or other permanent-delete) option exists.
- FR-3: On a TTY the command asks `Move work item N to the recycle bin? [y/N]`; anything but y/yes aborts (exit 1, no request).
- FR-4: `-y, --yes` skips the prompt. Without it in a non-interactive shell the command exits 1 and sends no request.
- FR-5: Success prints `Moved work item #N to the recycle bin`; `--json` prints
  `{ workItemId, recycleBin: true, deletedBy, deletedDate }` (`null` when omitted by the server).
- FR-6: `--org` / `--project` behave as on every other work item command (both or neither).
- FR-7: 401/403/404/network/other errors use the shared `handleCommandError` (write scope), exit 1, nothing on stdout.
- FR-8: Documented in `docs/commands.md` (cheat sheet, section, JSON contract) and the unreleased changelog.

## API reference
Work Items - Delete (REST 7.1): `DELETE .../_apis/wit/workitems/{id}?destroy={bool}&api-version=7.1`.
`destroy` defaults to false (recycle bin). Response: `WorkItemDelete` (`id`, `deletedBy`, `deletedDate`, `name`, `project`, `type`, `url`, ...).
Requires the "Delete work items in this project" permission and scope `vso.work_write`.

## Plan
- `src/types/work-item.ts`: `DeleteWorkItemResult`.
- `src/services/azdo-client.ts`: `deleteWorkItem()` reusing `buildWorkItemUrl`, `fetchWithErrors`, `httpError`.
- `src/commands/delete.ts`: `createDeleteCommand()`, registered in `src/program.ts`.
- No new dependencies.

## Tasks
1. [x] Type + client function, unit tests with mocked fetch (`tests/unit/delete-work-item-client.test.ts`).
2. [x] Command + confirmation + `--json`, unit tests (`tests/unit/delete-work-item.test.ts`).
3. [x] Register in `program.ts`.
4. [x] Docs: `docs/commands.md`, `docs/changelogs/unreleased.md`, `docs/feature-notes.md`.
5. [x] `npm test && npm run lint`, `npm run sonar:local`.
