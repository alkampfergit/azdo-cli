# Unreleased

## Added

- `azdo delete <id>` deletes a work item by moving it to the Azure DevOps recycle bin, where it can be restored. It prompts for confirmation unless `--yes` is given (required in a non-interactive shell) and supports `--json`. Permanent deletion is intentionally not offered (issue #175).
