export type ConfigValue = string | string[] | boolean | undefined;

export interface WorkItemAttachment {
  id: string;
  name: string;
  size: number;
  url: string;
}

/** Stable identity of a user on a work item (`displayName` alone is not a safe key). */
export interface WorkItemIdentity {
  displayName: string | null;
  uniqueName: string | null;
  id: string | null;
}

/** One entry of a work item's `relations` — work item links, pull requests, attachments, hyperlinks. */
export interface WorkItemRelationEntry {
  rel: string;
  name: string | null;
  url: string;
  /** Set for work item links (`.../workItems/<id>`). */
  workItemId?: number;
  /** Set for pull request ArtifactLinks (`vstfs:///Git/PullRequestId/<project>%2F<repo>%2F<pr>`). */
  pullRequest?: { id: number; repositoryId: string; projectId: string };
}

export interface WorkItem {
  id: number;
  rev: number;
  title: string;
  state: string;
  type: string;
  assignedTo: string | null;
  description: string | null;
  areaPath: string;
  iterationPath: string;
  url: string;
  extraFields: Record<string, string> | null;
  attachments: WorkItemAttachment[] | null;
  // `get-item --json` (056); optional so other producers of WorkItem stay valid.
  tags?: string[];
  assignedToIdentity?: WorkItemIdentity | null;
  createdBy?: WorkItemIdentity | null;
  createdDate?: string | null;
  relations?: WorkItemRelationEntry[];
}

export interface WorkItemListFilter {
  state?: string;
  tag?: string;
  assignedTo?: string;
  titleContains?: string;
  top: number;
}

/** One row of `azdo list-items`. `description` is Azure DevOps' HTML until the command converts it. */
export interface WorkItemSummary {
  id: number;
  title: string;
  description: string | null;
  url: string;
  state: string;
  type: string;
  tags: string[];
  assignedTo: string | null;
}

export interface AzdoContext {
  org: string;
  project: string;
}

export interface AuthCredential {
  /** For PAT credentials this is the bare token; for OAuth this is the access (bearer) token. */
  pat: string;
  source: 'env' | 'credential-store' | 'prompt';
  /** Discriminator for the auth scheme. Defaults to 'pat' when omitted (legacy callers). */
  kind?: 'pat' | 'oauth';
  /** Account identifier (OAuth only) — Entra `oid` / preferred_username. Used for display + audit. */
  accountId?: string;
}

export interface ScopedSettings {
  project?: string;
  fields?: string[];
  markdown?: boolean;
}

export type CredentialStoreKind = 'keyring' | 'dpapi';

export interface CliConfig extends ScopedSettings {
  org?: string;
  credentialStore?: CredentialStoreKind;
  organizations?: Record<string, ScopedSettings>;
}

export interface JsonPatchOperation {
  op: 'add' | 'remove' | 'replace' | 'test';
  path: string;
  value?: string | Record<string, unknown>;
}

export interface UpdateResult {
  id: number;
  rev: number;
  title: string;
  fieldName: string;
  fieldValue: string | null;
}

export interface WriteResult {
  id: number;
  rev: number;
  fields: Record<string, unknown>;
}

export interface UpsertResult {
  action: 'created' | 'updated';
  id: number;
  workItemType: string;
  fields: Record<string, unknown>;
}

export interface WorkItemComment {
  id: number;
  workItemId: number;
  text: string;
  author: string | null;
  // Stable identity of the author (055): the display name is not a safe key.
  authorUniqueName?: string | null;
  authorId?: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  isDeleted: boolean;
}

export interface WorkItemCommentsResult {
  workItemId: number;
  count: number;
  comments: WorkItemComment[];
}

export interface AddWorkItemCommentResult {
  workItemId: number;
  commentId: number;
  text: string;
  author: string | null;
  // Stable identity of the author (055): the display name is not a safe key.
  authorUniqueName?: string | null;
  authorId?: string | null;
  createdAt: string | null;
  url: string | null;
}

export interface UpdateWorkItemCommentResult {
  workItemId: number;
  commentId: number;
  text: string;
  author: string | null;
  // Stable identity of the author (055): the display name is not a safe key.
  authorUniqueName?: string | null;
  authorId?: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  url: string | null;
}

export interface DeleteWorkItemCommentResult {
  workItemId: number;
  commentId: number;
  deleted: true;
}

export interface DeleteWorkItemResult {
  workItemId: number;
  /** Always `true`: the item went to the recycle bin and can be restored. */
  recycleBin: true;
  deletedBy: string | null;
  deletedDate: string | null;
}

export interface ParsedField {
  refName: string;
  value: string | null;
  op: 'set' | 'clear';
  kind: 'scalar' | 'rich-text';
}

export interface TaskDocument {
  fields: ParsedField[];
}
