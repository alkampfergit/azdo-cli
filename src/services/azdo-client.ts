import type {
  AddWorkItemCommentResult,
  DeleteWorkItemCommentResult,
  DeleteWorkItemResult,
  UpdateWorkItemCommentResult,
  AuthCredential,
  WorkItem,
  WorkItemAttachment,
  WorkItemIdentity,
  WorkItemRelationEntry,
  WorkItemListFilter,
  WorkItemSummary,
  AzdoContext,
  JsonPatchOperation,
  UpdateResult,
  WorkItemComment,
  WorkItemCommentsResult,
  WriteResult,
} from '../types/work-item.js';
import { getActiveTraceWriter, redactHeaders, redactUrl, redactBody, redactText } from './trace-writer.js';
import { withDetail } from './command-helpers.js';
import type { TraceEntry } from '../types/auth-diagnostics.js';
import { extractAttachmentGuid } from './image-download.js';

const DEFAULT_FIELDS: readonly string[] = [
  'System.Title',
  'System.State',
  'System.WorkItemType',
  'System.AssignedTo',
  'System.CreatedBy',
  'System.CreatedDate',
  'System.Tags',
  'System.Description',
  'Microsoft.VSTS.Common.AcceptanceCriteria',
  'Microsoft.VSTS.TCM.ReproSteps',
  'System.AreaPath',
  'System.IterationPath',
];

/** Routable API hosts, with the path prefix that tells the proxy which host to call. */
const ROUTED_API_HOSTS: ReadonlyMap<string, string> = new Map([
  ['dev.azure.com', ''],
  // "_vssps" cannot be an organization name, so it never clashes with /<org>/.
  ['vssps.dev.azure.com', '/_vssps'],
]);

const LEGACY_ORG_HOST = /^([a-z0-9][a-z0-9-]*)\.visualstudio\.com$/i;

/** The configured proxy base, `null` when unset; a bad value is a configuration error. */
function readApiBase(): URL | null {
  const raw = process.env.AZDO_API_BASE_URL?.trim();
  if (!raw) return null;
  let base: URL;
  try {
    base = new URL(raw);
  } catch (err) {
    throw new Error(`INVALID_CONFIG: AZDO_API_BASE_URL must be an absolute http(s) URL, got "${raw}"`, { cause: err });
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Error(`INVALID_CONFIG: AZDO_API_BASE_URL must be an absolute http(s) URL, got "${raw}"`);
  }
  return base;
}

/**
 * Map an API URL to the proxy path of its modern host, or `null` when the host
 * is not proxied. Legacy `{org}.visualstudio.com[/DefaultCollection]` URLs are
 * normalized to the modern `/{org}/...` path first.
 */
function proxiedPath(original: URL): { prefix: string; pathname: string } | null {
  const prefix = ROUTED_API_HOSTS.get(original.hostname);
  if (prefix !== undefined) return { prefix, pathname: original.pathname };
  const legacy = LEGACY_ORG_HOST.exec(original.hostname);
  if (legacy === null) return null;
  const pathname = original.pathname.replace(/^\/DefaultCollection(?=\/)/i, '');
  return { prefix: '', pathname: `/${legacy[1]}${pathname}` };
}

/**
 * Route Azure DevOps REST API requests through an optional local proxy
 * (`AZDO_API_BASE_URL`). Throws `INVALID_CONFIG` when that variable is not an
 * absolute http(s) URL, so callers must route outside any network-error catch.
 */
export function routeAzureDevOpsApiUrl(url: string): string {
  const base = readApiBase();
  if (base === null) return url;

  const original = new URL(url);
  const target = proxiedPath(original);
  if (!target?.pathname.includes('/_apis/')) return url;

  original.protocol = base.protocol;
  original.hostname = base.hostname;
  original.port = base.port;
  original.pathname = `${base.pathname.replace(/\/$/, '')}${target.prefix}${target.pathname}`;
  return original.toString();
}

export function authHeaders(credentialOrPat: AuthCredential | string): Record<string, string> {
  if (typeof credentialOrPat === 'string') {
    const token = Buffer.from(`:${credentialOrPat}`).toString('base64');
    return { Authorization: `Basic ${token}` };
  }
  if (credentialOrPat.kind === 'oauth') {
    return { Authorization: `Bearer ${credentialOrPat.pat}` };
  }
  const token = Buffer.from(`:${credentialOrPat.pat}`).toString('base64');
  return { Authorization: `Basic ${token}` };
}

export async function fetchRaw(url: string, init: RequestInit): Promise<{ status: number; body: string }> {
  const routedUrl = routeAzureDevOpsApiUrl(url);
  let response: Response;
  try {
    response = await fetch(routedUrl, init);
  } catch (err) {
    throw new Error(`NETWORK_ERROR: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const body = await response.text();
  return { status: response.status, body };
}

// Console-facing cap on an error detail. The full body is always in the trace
// file when tracing is on, so the console does not need to be the archive.
const MAX_DETAIL_CHARS = 500;
// Cap on a body that would not parse as JSON, where there is no `message` to
// pick out and the whole thing is a guess.
const MAX_RAW_BODY_CHARS = 200;

// Azure DevOps' own explanation of a failure, rendered once per non-2xx
// response and keyed by that response so every error thrown for it — the
// sentinel throws below and the `HTTP_<status>` throws at the ~18 call sites —
// can name it without re-reading (and consuming) the caller's body stream.
const failureDetails = new WeakMap<Response, string>();

// The `message` / `typeKey` / `errorCode` an Azure DevOps JSON error body
// carries, rendered as one line. Returns null when the body is not a JSON
// object, names none of those fields, or — with `requireMessage` — has no
// `message`, which is the bar the curated 400 handlers have always applied.
function renderErrorFields(body: string, requireMessage = false): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  return renderErrorRecord(parsed as Record<string, unknown>, requireMessage);
}

function renderErrorRecord(record: Record<string, unknown>, requireMessage: boolean): string | null {
  const parts: string[] = [];
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  if (message !== '') {
    parts.push(message);
  } else if (requireMessage) {
    return null;
  }

  if (typeof record.typeKey === 'string' && record.typeKey.trim() !== '') {
    parts.push(`[${record.typeKey.trim()}]`);
  } else if (typeof record.errorCode === 'number' || typeof record.errorCode === 'string') {
    parts.push(`[errorCode ${record.errorCode}]`);
  }

  return parts.length === 0 ? null : parts.join(' ');
}

// Renders the `message` / `typeKey` / `errorCode` an Azure DevOps error body
// carries. Returns null when there is nothing safe or useful to print.
export function describeFailureBody(body: string | null, contentType: string): string | null {
  if (body === null) return null;
  const trimmed = body.trim();
  if (trimmed === '') return null;

  // Never echo the AAD sign-in page: an HTML body here is the interactive
  // login form, not a diagnostic. (It is also what the guard further down
  // maps to AUTH_FAILED.)
  if (contentType.toLowerCase().startsWith('text/html') || trimmed.startsWith('<')) {
    return null;
  }

  const redacted = redactBody(trimmed) ?? trimmed;
  const fields = renderErrorFields(redacted);
  if (fields !== null) return truncateDetail(fields);

  // No recognisable fields — the whole body is a guess, so show only a prefix.
  // Scrub before slicing, not after: a secret straddling the 200-character
  // boundary would otherwise be cut into a prefix that `redactText` can no
  // longer recognise, and that prefix would reach the console.
  return truncateDetail(redactText(redacted).slice(0, MAX_RAW_BODY_CHARS));
}

// Every rendered detail goes through here, so this is the one place that has to
// guarantee "tokens are never echoed": `redactBody` only rewrites recognised
// JSON fields, which leaves an unparseable body — and a token embedded inside an
// otherwise ordinary `message` — untouched. `redactText` closes both gaps.
function truncateDetail(detail: string): string | null {
  const collapsed = redactText(detail).replace(/\s+/g, ' ').trim();
  if (collapsed === '') return null;
  return collapsed.length > MAX_DETAIL_CHARS
    ? `${collapsed.slice(0, MAX_DETAIL_CHARS)}…(truncated)`
    : collapsed;
}

// The error to throw for a non-ok response that `fetchWithErrors` handed back
// to its caller (400 and 5xx). Synchronous: the body was already read and
// rendered by `fetchWithErrors`, so no call site has to deal with a consumed
// stream. Falls back to the bare sentinel for a response built elsewhere.
export function httpError(response: Response): Error {
  return new Error(withDetail(`HTTP_${response.status}`, failureDetails.get(response) ?? null));
}

// Raw failure bodies, keyed by response, so the curated 400 handlers
// (BAD_REQUEST / CREATE_REJECTED / UPDATE_REJECTED) can reuse the single read
// `fetchWithErrors` already performed instead of buffering and decoding the
// same body a second time.
const failureBodies = new WeakMap<Response, string>();

// The body of a non-ok response, read exactly once. Reads from a clone so the
// caller still receives an unconsumed stream, and reuses the tracing read when
// tracing is on. Returns null when the body is unreadable (a stub response
// without `clone()`, an already-consumed stream, a transport error mid-body).
async function readFailureBody(response: Response, tracedBody: string | null): Promise<string | null> {
  if (tracedBody !== null) return tracedBody;
  try {
    return await response.clone().text();
  } catch {
    // No usable `clone()`. Every non-ok response either throws here or throws
    // from its curated handler after reading the cached body, so consuming the
    // original stream costs the caller nothing.
    try {
      return await response.text();
    } catch {
      return null;
    }
  }
}

function writeTraceEntry(
  writer: NonNullable<ReturnType<typeof getActiveTraceWriter>>,
  url: string,
  init: RequestInit,
  response: Response,
  responseBody: string,
): void {
  const respHeaders: Record<string, string> = {};
  response.headers.forEach((v, k) => { respHeaders[k] = v; });
  const entry: TraceEntry = {
    timestamp: new Date().toISOString(),
    method: (init.method ?? 'GET').toUpperCase(),
    url: redactUrl(url),
    requestHeaders: redactHeaders((init.headers ?? {}) as Record<string, string>),
    requestBody: typeof init.body === 'string' ? redactBody(init.body) : null,
    responseStatus: response.status,
    responseHeaders: respHeaders,
    responseBody,
  };
  writer.append(entry);
}

async function traceResponse(url: string, init: RequestInit, response: Response): Promise<string | null> {
  const writer = getActiveTraceWriter();
  if (!writer) return null;
  // Clone the response so we can read the body for tracing without consuming it.
  let responseBody: string | null = null;
  try { responseBody = await response.clone().text(); } catch { /* body unreadable */ }
  writeTraceEntry(writer, url, init, response, responseBody ?? '');
  // null, not '', when the clone failed: `readFailureBody` treats any string as
  // a successful capture and would skip its own fallback, silently dropping the
  // server detail from every failure whenever tracing is on.
  return responseBody;
}

export async function fetchWithErrors(url: string, init: RequestInit): Promise<Response> {
  const routedUrl = routeAzureDevOpsApiUrl(url);
  let response: Response;
  try {
    response = await fetch(routedUrl, init);
  } catch (err) {
    throw new Error('NETWORK_ERROR', { cause: err });
  }

  const tracedBody = await traceResponse(url, init, response);
  const contentType = response.headers?.get('content-type') ?? '';

  // Read the failure body once, here, for every non-2xx status; everything
  // downstream (the sentinels below, `httpError`, the curated 400 handlers)
  // works off that single read.
  let failureDetail: string | null = null;
  if (!response.ok) {
    const body = await readFailureBody(response, tracedBody);
    if (body !== null) failureBodies.set(response, body);
    failureDetail = describeFailureBody(body, contentType);
    if (failureDetail !== null) failureDetails.set(response, failureDetail);
  }

  if (response.status === 401) throw new Error(withDetail('AUTH_FAILED', failureDetail));
  if (response.status === 403) throw new Error(withDetail('PERMISSION_DENIED', failureDetail));
  if (response.status === 404) {
    // The rendered detail, never the raw body: this message reaches the console
    // like every other, so it owes the same guarantees — no HTML sign-in page,
    // no token, no unbounded body. The URL is redacted for the same reason.
    throw new Error(
      failureDetail === null ? 'NOT_FOUND' : `NOT_FOUND | url=${redactUrl(url)} | body=${failureDetail}`,
    );
  }

  // AzDO REST APIs always reply with JSON; an HTML body means the unauth'd
  // request was redirected to the AAD sign-in page (status 200 + text/html
  // on some egress paths instead of a 401). Map to AUTH_FAILED so callers
  // surface a real auth message instead of a JSON-parse error downstream.
  if (contentType.toLowerCase().startsWith('text/html')) {
    throw new Error('AUTH_FAILED');
  }

  return response;
}

// The detail behind the curated 400 messages (`BAD_REQUEST:` /
// `CREATE_REJECTED:` / `UPDATE_REJECTED:`). Those branches keep their own
// prefix, but render the same `message [typeKey]` line as every other failure
// instead of dropping the metadata — and reuse the body `fetchWithErrors`
// already read rather than decoding it a second time. Still null when the body
// names no `message`, so a `typeKey`-only 400 falls through to `httpError` as
// it always did.
async function readResponseMessage(response: Response): Promise<string | null> {
  const captured = failureBodies.get(response);
  const rendered = captured === undefined
    ? await renderErrorStream(response)
    : renderErrorFields(redactBody(captured.trim()) ?? captured.trim(), true);
  return rendered === null ? null : truncateDetail(rendered);
}

// Fallback for a response whose body `fetchWithErrors` could not capture (a
// stub without `clone()`/`text()`, or a stream that failed mid-read): parse the
// original stream, exactly as this did before the capture existed.
async function renderErrorStream(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as unknown;
    if (typeof body !== 'object' || body === null) return null;
    return renderErrorRecord(body as Record<string, unknown>, true);
  } catch {
    // Ignore JSON parse errors from non-JSON error payloads
    return null;
  }
}

function normalizeFieldList(fields: string[]): string[] {
  return Array.from(new Set(fields.map((f) => f.trim()).filter((f) => f.length > 0)));
}

interface AzdoRelation {
  rel: string;
  url: string;
  attributes: {
    name?: string;
    resourceSize?: number;
    resourceCreatedDate?: string;
    resourceModifiedDate?: string;
    [key: string]: unknown;
  };
}

interface AzdoWorkItemResponse {
  id: number;
  rev: number;
  fields: Record<string, unknown> & {
    'System.Title': string;
    'System.State': string;
    'System.WorkItemType': string;
    'System.AssignedTo'?: AzdoIdentityRef;
    'System.CreatedBy'?: AzdoIdentityRef;
    'System.CreatedDate'?: string;
    'System.Description'?: string;
    'Microsoft.VSTS.Common.AcceptanceCriteria'?: string;
    'Microsoft.VSTS.TCM.ReproSteps'?: string;
    'System.AreaPath': string;
    'System.IterationPath': string;
  };
  relations?: AzdoRelation[];
  _links: {
    html: {
      href: string;
    };
  };
}

interface AzdoIdentityRef {
  displayName?: string;
  uniqueName?: string;
  id?: string;
}

interface AzdoCommentResponse {
  id?: number;
  commentId?: number;
  workItemId?: number;
  text?: string;
  createdBy?: AzdoIdentityRef;
  createdDate?: string;
  modifiedDate?: string;
  isDeleted?: boolean;
  url?: string;
}

interface AzdoCommentListResponse {
  comments?: AzdoCommentResponse[];
  continuationToken?: string;
}

interface GetWorkItemRequestOptions {
  fields?: string[];
  includeRelations?: boolean;
}

function stringifyFieldValue(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    return JSON.stringify(value);
  }

  return String(value);
}

function buildExtraFields(
  fields: Record<string, unknown>,
  requested: string[],
): Record<string, string> | null {
  const result: Record<string, string> = {};
  for (const name of requested) {
    let val = fields[name];
    let resolvedName = name;
    if (val === undefined) {
      const nameSuffix = name.split('.').pop()!.toLowerCase();
      const match = Object.keys(fields).find(
        (k) => k.split('.').pop()!.toLowerCase() === nameSuffix,
      );
      if (match !== undefined) {
        val = fields[match];
        resolvedName = match;
      }
    }
    if (val !== undefined && val !== null) {
      result[resolvedName] = stringifyFieldValue(val);
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

function writeHeaders(cred: AuthCredential): Record<string, string> {
  return {
    ...authHeaders(cred),
    'Content-Type': 'application/json-patch+json',
  };
}

function buildWorkItemCommentsListUrl(context: AzdoContext, id: number, continuationToken?: string): URL {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/workItems/${id}/comments`,
  );
  url.searchParams.set('api-version', '7.1-preview.4');
  url.searchParams.set('order', 'desc');

  if (continuationToken) {
    url.searchParams.set('continuationToken', continuationToken);
  }

  return url;
}

function buildWorkItemCommentsUrl(context: AzdoContext, id: number): URL {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/workItems/${id}/comments`,
  );
  url.searchParams.set('api-version', '7.1-preview.4');
  return url;
}

function buildWorkItemCommentUrl(context: AzdoContext, id: number, commentId: number): URL {
  const url = buildWorkItemCommentsUrl(context, id);
  url.pathname = `${url.pathname}/${commentId}`;
  return url;
}

function mapWorkItemComment(comment: AzdoCommentResponse, fallbackWorkItemId: number): WorkItemComment {
  return {
    id: comment.id ?? comment.commentId ?? 0,
    workItemId: comment.workItemId ?? fallbackWorkItemId,
    text: typeof comment.text === 'string' ? comment.text : '',
    author: comment.createdBy?.displayName ?? null,
    authorUniqueName: comment.createdBy?.uniqueName ?? null,
    authorId: comment.createdBy?.id ?? null,
    createdAt: comment.createdDate ?? null,
    modifiedAt: comment.modifiedDate ?? null,
    isDeleted: comment.isDeleted === true,
  };
}

function readContinuationToken(response: Response, data: AzdoCommentListResponse): string | null {
  if (typeof data.continuationToken === 'string' && data.continuationToken.trim() !== '') {
    return data.continuationToken;
  }

  const headerToken = response.headers?.get('x-ms-continuationtoken')
    ?? response.headers?.get('continuationtoken')
    ?? null;

  return headerToken && headerToken.trim() !== '' ? headerToken : null;
}

async function readWriteResponse(response: Response, errorCode: 'CREATE_REJECTED' | 'UPDATE_REJECTED'): Promise<WriteResult> {
  if (response.status === 400) {
    const serverMessage = await readResponseMessage(response) ?? 'Unknown error';
    throw new Error(`${errorCode}: ${serverMessage}`);
  }

  if (!response.ok) {
    throw httpError(response);
  }

  const data = (await response.json()) as AzdoWorkItemResponse;
  return {
    id: data.id,
    rev: data.rev,
    fields: data.fields,
  };
}

export async function getWorkItemFields(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
): Promise<Record<string, unknown>> {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/workitems/${id}`,
  );
  url.searchParams.set('api-version', '7.1');
  url.searchParams.set('$expand', 'all');

  const response = await fetchWithErrors(url.toString(), { headers: authHeaders(cred) });

  if (response.status === 400) {
    const serverMessage = await readResponseMessage(response);
    if (serverMessage) {
      throw new Error(`BAD_REQUEST: ${serverMessage}`);
    }
  }

  if (!response.ok) {
    throw httpError(response);
  }

  const data = (await response.json()) as { fields: Record<string, unknown> };
  return data.fields;
}

function extractAttachments(relations?: AzdoRelation[]): WorkItemAttachment[] | null {
  if (!relations) return null;

  const attachments = relations
    .filter((r) => r.rel === 'AttachedFile')
    .map((r) => ({
      id: extractAttachmentGuid(r.url) ?? '',
      name: r.attributes.name ?? 'unknown',
      size: r.attributes.resourceSize ?? 0,
      url: r.url,
    }));

  return attachments.length > 0 ? attachments : null;
}

export interface AttachmentRelationMatch {
  index: number;
  id: string;
  name: string;
  size: number;
  uploadedDate?: string;
  url: string;
}

/**
 * Find every `AttachedFile` relation on a work item matching `filename`,
 * along with the relation's array **index** — needed to remove exactly one
 * relation via `{ op: 'remove', path: '/relations/{index}' }` (the index is
 * not preserved by extractAttachments()/getWorkItem(), and can shift between
 * reads, so this always does a fresh fetch).
 */
export async function findAttachmentRelations(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
  filename: string,
): Promise<AttachmentRelationMatch[]> {
  const data = await fetchWorkItemResponse(context, id, cred, { includeRelations: true });
  const relations = data.relations ?? [];

  return relations
    .map((r, index) => ({ r, index }))
    .filter(({ r }) => r.rel === 'AttachedFile' && r.attributes.name === filename)
    .map(({ r, index }) => ({
      index,
      id: extractAttachmentGuid(r.url) ?? '',
      name: r.attributes.name ?? filename,
      size: r.attributes.resourceSize ?? 0,
      uploadedDate: r.attributes.resourceCreatedDate ?? r.attributes.resourceModifiedDate,
      url: r.url,
    }));
}

function buildWorkItemUrl(
  context: AzdoContext,
  id: number,
  options: GetWorkItemRequestOptions = {},
): URL {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/workitems/${id}`,
  );
  url.searchParams.set('api-version', '7.1');

  if (options.includeRelations) {
    url.searchParams.set('$expand', 'relations');
  }

  if (options.fields && options.fields.length > 0) {
    url.searchParams.set('fields', options.fields.join(','));
  }

  return url;
}

async function fetchWorkItemResponse(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
  options: GetWorkItemRequestOptions = {},
): Promise<AzdoWorkItemResponse> {
  const response = await fetchWithErrors(
    buildWorkItemUrl(context, id, options).toString(),
    { headers: authHeaders(cred) },
  );

  if (response.status === 400) {
    const serverMessage = await readResponseMessage(response);
    if (serverMessage) {
      throw new Error(`BAD_REQUEST: ${serverMessage}`);
    }
  }

  if (!response.ok) {
    throw httpError(response);
  }

  return (await response.json()) as AzdoWorkItemResponse;
}

export async function getOrgFieldNames(
  context: AzdoContext,
  cred: AuthCredential,
): Promise<string[]> {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/_apis/wit/fields`,
  );
  url.searchParams.set('api-version', '7.1');
  const response = await fetchWithErrors(url.toString(), { headers: authHeaders(cred) });
  if (!response.ok) {
    throw httpError(response);
  }
  const data = (await response.json()) as { value?: Array<{ referenceName: string }> };
  return (data.value ?? []).map((f) => f.referenceName);
}

function toIdentity(ref: AzdoIdentityRef | undefined): WorkItemIdentity | null {
  if (!ref) return null;
  return {
    displayName: ref.displayName ?? null,
    uniqueName: ref.uniqueName ?? null,
    id: ref.id ?? null,
  };
}

const PULL_REQUEST_ARTIFACT = /^vstfs:\/\/\/Git\/PullRequestId\/(.+)$/i;

export function mapRelations(relations?: AzdoRelation[]): WorkItemRelationEntry[] {
  return (relations ?? []).map((r) => {
    const entry: WorkItemRelationEntry = { rel: r.rel, name: r.attributes?.name ?? null, url: r.url };
    const workItemMatch = /\/workItems\/(\d+)$/i.exec(r.url);
    if (workItemMatch) entry.workItemId = Number(workItemMatch[1]);
    const prMatch = PULL_REQUEST_ARTIFACT.exec(r.url);
    if (prMatch) {
      // Segments are joined with %2F by Azure DevOps; tolerate literal slashes too (see 035).
      const [projectId, repositoryId, prId] = prMatch[1].split(/%2F|\//i);
      if (projectId && repositoryId && /^\d+$/.test(prId ?? '')) {
        entry.pullRequest = { id: Number(prId), repositoryId, projectId };
      }
    }
    return entry;
  });
}

function buildCombinedDescription(fields: AzdoWorkItemResponse['fields']): string | null {
  const parts: { label: string; value: string }[] = [];
  if (fields['System.Description']) {
    parts.push({ label: 'Description', value: fields['System.Description'] });
  }
  if (fields['Microsoft.VSTS.Common.AcceptanceCriteria']) {
    parts.push({ label: 'Acceptance Criteria', value: fields['Microsoft.VSTS.Common.AcceptanceCriteria'] });
  }
  if (fields['Microsoft.VSTS.TCM.ReproSteps']) {
    parts.push({ label: 'Repro Steps', value: fields['Microsoft.VSTS.TCM.ReproSteps'] });
  }
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0].value;
  return parts.map((p) => `<h3>${p.label}</h3>${p.value}`).join('');
}

async function fetchWorkItemWithFallback(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
  normalizedExtraFields: string[],
): Promise<{ data: AzdoWorkItemResponse; effectiveExtraFields: string[] }> {
  try {
    const data = await fetchWorkItemResponse(context, id, cred, {
      fields: normalizeFieldList([...DEFAULT_FIELDS, ...normalizedExtraFields]),
    });
    return { data, effectiveExtraFields: normalizedExtraFields };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('TF51535')) throw err;
    // One or more requested fields don't exist; fetch the org field list, partition, warn, retry.
    const orgFieldNames = await getOrgFieldNames(context, cred);
    const orgFieldsLower = new Set(orgFieldNames.map((n) => n.toLowerCase()));
    const missing = normalizedExtraFields.filter((f) => !orgFieldsLower.has(f.toLowerCase()));
    const effectiveExtraFields = normalizedExtraFields.filter((f) => orgFieldsLower.has(f.toLowerCase()));
    for (const f of missing) {
      process.stderr.write(`azdo: warning: field '${f}' does not exist in organization '${context.org}' and was skipped\n`);
    }
    const data = await fetchWorkItemResponse(context, id, cred, {
      fields: normalizeFieldList([...DEFAULT_FIELDS, ...effectiveExtraFields]),
    });
    return { data, effectiveExtraFields };
  }
}

export async function getWorkItem(context: AzdoContext, id: number, cred: AuthCredential, extraFields?: string[]): Promise<WorkItem> {
  const normalizedExtraFields = extraFields ? normalizeFieldList(extraFields) : [];
  let effectiveExtraFields = normalizedExtraFields;
  let data: AzdoWorkItemResponse;

  if (normalizedExtraFields.length > 0) {
    ({ data, effectiveExtraFields } = await fetchWorkItemWithFallback(context, id, cred, normalizedExtraFields));
  } else {
    data = await fetchWorkItemResponse(context, id, cred, { includeRelations: true });
  }

  const relationsData = normalizedExtraFields.length > 0
    ? await fetchWorkItemResponse(context, id, cred, { includeRelations: true })
    : data;

  return {
    id: data.id,
    rev: data.rev,
    title: data.fields['System.Title'],
    state: data.fields['System.State'],
    type: data.fields['System.WorkItemType'],
    assignedTo: data.fields['System.AssignedTo']?.displayName ?? null,
    assignedToIdentity: toIdentity(data.fields['System.AssignedTo']),
    createdBy: toIdentity(data.fields['System.CreatedBy']),
    createdDate: data.fields['System.CreatedDate'] ?? null,
    tags: parseTags(data.fields['System.Tags']),
    relations: mapRelations(relationsData.relations),
    description: buildCombinedDescription(data.fields),
    areaPath: data.fields['System.AreaPath'],
    iterationPath: data.fields['System.IterationPath'],
    url: data._links.html.href,
    extraFields: effectiveExtraFields.length > 0
      ? buildExtraFields(data.fields, effectiveExtraFields)
      : null,
    attachments: extractAttachments(relationsData.relations),
  };
}

export async function getWorkItemFieldValue(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
  fieldName: string,
): Promise<string | null> {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/workitems/${id}`,
  );
  url.searchParams.set('api-version', '7.1');
  url.searchParams.set('fields', fieldName);

  const response = await fetchWithErrors(url.toString(), { headers: authHeaders(cred) });

  if (response.status === 400) {
    const serverMessage = await readResponseMessage(response);
    if (serverMessage) {
      throw new Error(`BAD_REQUEST: ${serverMessage}`);
    }
  }

  if (!response.ok) {
    throw httpError(response);
  }

  const data = (await response.json()) as { fields: Record<string, unknown> };
  const value = data.fields[fieldName];

  if (value === undefined || value === null || value === '') {
    return null;
  }

  return stringifyFieldValue(value);
}

// Reads one page of comments into `comments` and follows the continuation token to the end.
async function listWorkItemCommentPages(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
  continuationToken: string | null,
  comments: WorkItemComment[],
): Promise<WorkItemComment[]> {
  const response = await fetchWithErrors(
    buildWorkItemCommentsListUrl(context, id, continuationToken ?? undefined).toString(),
    { headers: authHeaders(cred) },
  );

  if (!response.ok) {
    throw httpError(response);
  }

  const data = (await response.json()) as AzdoCommentListResponse;
  comments.push(
    ...(data.comments ?? [])
      .map((comment) => mapWorkItemComment(comment, id))
      .filter((comment) => !comment.isDeleted),
  );
  const next = readContinuationToken(response, data);
  if (next === null) return comments;
  return listWorkItemCommentPages(context, id, cred, next, comments);
}

export async function listWorkItemComments(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
): Promise<WorkItemCommentsResult> {
  const comments = await listWorkItemCommentPages(context, id, cred, null, []);
  return {
    workItemId: id,
    count: comments.length,
    comments,
  };
}

async function sendCommentRequest(url: URL, cred: AuthCredential, method: string, body?: object): Promise<Response> {
  const response = await fetchWithErrors(url.toString(), {
    method,
    headers: body === undefined ? authHeaders(cred) : { ...authHeaders(cred), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (response.status === 400) {
    const serverMessage = await readResponseMessage(response) ?? 'Unknown error';
    throw new Error(`BAD_REQUEST: ${serverMessage}`);
  }

  if (!response.ok) {
    throw httpError(response);
  }

  return response;
}

async function writeCommentText(
  url: URL,
  cred: AuthCredential,
  method: 'POST' | 'PATCH',
  text: string,
  format: 'html' | 'markdown',
  fallback: { workItemId: number; commentId: number },
): Promise<UpdateWorkItemCommentResult> {
  url.searchParams.set('format', format);
  const response = await sendCommentRequest(url, cred, method, { text });
  const data = (await response.json()) as AzdoCommentResponse;

  return {
    workItemId: data.workItemId ?? fallback.workItemId,
    commentId: data.commentId ?? data.id ?? fallback.commentId,
    text: typeof data.text === 'string' ? data.text : text,
    author: data.createdBy?.displayName ?? null,
    authorUniqueName: data.createdBy?.uniqueName ?? null,
    authorId: data.createdBy?.id ?? null,
    createdAt: data.createdDate ?? null,
    modifiedAt: data.modifiedDate ?? null,
    url: data.url ?? null,
  };
}

export async function addWorkItemComment(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
  text: string,
  format: 'html' | 'markdown' = 'html',
): Promise<AddWorkItemCommentResult> {
  const written = await writeCommentText(
    buildWorkItemCommentsUrl(context, id),
    cred,
    'POST',
    text,
    format,
    { workItemId: id, commentId: 0 },
  );
  return {
    workItemId: written.workItemId,
    commentId: written.commentId,
    text: written.text,
    author: written.author,
    authorUniqueName: written.authorUniqueName,
    authorId: written.authorId,
    createdAt: written.createdAt,
    url: written.url,
  };
}

export async function updateWorkItemComment(
  context: AzdoContext,
  id: number,
  commentId: number,
  cred: AuthCredential,
  text: string,
  format: 'html' | 'markdown' = 'html',
): Promise<UpdateWorkItemCommentResult> {
  return writeCommentText(buildWorkItemCommentUrl(context, id, commentId), cred, 'PATCH', text, format, {
    workItemId: id,
    commentId,
  });
}

export async function deleteWorkItemComment(
  context: AzdoContext,
  id: number,
  commentId: number,
  cred: AuthCredential,
): Promise<DeleteWorkItemCommentResult> {
  await sendCommentRequest(buildWorkItemCommentUrl(context, id, commentId), cred, 'DELETE');
  return { workItemId: id, commentId, deleted: true };
}

export async function updateWorkItem(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
  fieldName: string,
  operations: JsonPatchOperation[],
): Promise<UpdateResult> {
  const result = await applyWorkItemPatch(context, id, cred, operations);
  const title = result.fields['System.Title'];
  const lastOp = operations.at(-1);
  const fieldValue = typeof lastOp?.value === 'string' ? lastOp.value : null;

  return {
    id: result.id,
    rev: result.rev,
    title: typeof title === 'string' ? title : '',
    fieldName,
    fieldValue,
  };
}

export async function createWorkItem(
  context: AzdoContext,
  workItemType: string,
  cred: AuthCredential,
  operations: JsonPatchOperation[],
): Promise<WriteResult> {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/workitems/$${encodeURIComponent(workItemType)}`,
  );
  url.searchParams.set('api-version', '7.1');

  const response = await fetchWithErrors(url.toString(), {
    method: 'POST',
    headers: writeHeaders(cred),
    body: JSON.stringify(operations),
  });

  return readWriteResponse(response, 'CREATE_REJECTED');
}

export async function applyWorkItemPatch(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
  operations: JsonPatchOperation[],
): Promise<WriteResult> {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/workitems/${id}`,
  );
  url.searchParams.set('api-version', '7.1');

  const response = await fetchWithErrors(url.toString(), {
    method: 'PATCH',
    headers: writeHeaders(cred),
    body: JSON.stringify(operations),
  });

  return readWriteResponse(response, 'UPDATE_REJECTED');
}

interface AzdoWorkItemDeleteResponse {
  id?: number;
  deletedBy?: string | null;
  deletedDate?: string | null;
}

/**
 * Moves a work item to the recycle bin (`DELETE .../wit/workitems/{id}`
 * without `destroy`), so it can still be restored. Permanent deletion is
 * deliberately not exposed.
 */
export async function deleteWorkItem(
  context: AzdoContext,
  id: number,
  cred: AuthCredential,
): Promise<DeleteWorkItemResult> {
  const url = buildWorkItemUrl(context, id);
  const response = await fetchWithErrors(url.toString(), {
    method: 'DELETE',
    headers: authHeaders(cred),
  });

  if (!response.ok) {
    throw httpError(response);
  }

  let data: AzdoWorkItemDeleteResponse | null = null;
  try {
    data = (await response.json()) as AzdoWorkItemDeleteResponse | null;
  } catch {
    // An empty or non-JSON body still means the delete succeeded.
  }

  return {
    workItemId: data?.id ?? id,
    recycleBin: true,
    deletedBy: data?.deletedBy ?? null,
    deletedDate: data?.deletedDate ?? null,
  };
}

export async function downloadAttachment(url: string, cred: AuthCredential): Promise<ArrayBuffer> {
  const response = await fetchWithErrors(url, { headers: authHeaders(cred) });

  if (!response.ok) {
    throw httpError(response);
  }

  return response.arrayBuffer();
}

export async function createAttachment(
  context: AzdoContext,
  fileName: string,
  content: Buffer,
  cred: AuthCredential,
): Promise<{ id: string; url: string }> {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/attachments`,
  );
  url.searchParams.set('fileName', fileName);
  url.searchParams.set('api-version', '7.1');

  const response = await fetchWithErrors(url.toString(), {
    method: 'POST',
    headers: {
      ...authHeaders(cred),
      'Content-Type': 'application/octet-stream',
    },
    body: new Uint8Array(content),
  });

  if (response.status === 400) {
    const serverMessage = await readResponseMessage(response);
    if (serverMessage) {
      throw new Error(`BAD_REQUEST: ${serverMessage}`);
    }
  }

  if (!response.ok) {
    throw httpError(response);
  }

  return (await response.json()) as { id: string; url: string };
}

const LIST_SYSTEM_FIELDS: readonly string[] = [
  'System.Title',
  'System.State',
  'System.WorkItemType',
  'System.AssignedTo',
  'System.Description',
  'System.Tags',
  'System.TeamProject',
];
// Present only in some process templates; dropped when the batch read rejects them.
const LIST_PROCESS_FIELDS: readonly string[] = [
  'Microsoft.VSTS.Common.AcceptanceCriteria',
  'Microsoft.VSTS.TCM.ReproSteps',
];
const WORKITEMS_BATCH_LIMIT = 200;

function wiqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Builds the WIQL for `list-items`. Every user-supplied value goes through
 * `wiqlLiteral` (single quotes doubled), so a filter cannot alter the query.
 * `@me` (any case) is passed through unquoted as WIQL's own macro.
 */
export function buildListWiql(filter: Omit<WorkItemListFilter, 'top'>): string {
  const clauses = ['[System.TeamProject] = @project'];
  if (filter.state) clauses.push(`[System.State] = ${wiqlLiteral(filter.state)}`);
  if (filter.tag) clauses.push(`[System.Tags] CONTAINS ${wiqlLiteral(filter.tag)}`);
  if (filter.assignedTo) {
    clauses.push(
      filter.assignedTo.toLowerCase() === '@me'
        ? '[System.AssignedTo] = @Me'
        : `[System.AssignedTo] = ${wiqlLiteral(filter.assignedTo)}`,
    );
  }
  if (filter.titleContains) clauses.push(`[System.Title] CONTAINS ${wiqlLiteral(filter.titleContains)}`);
  return `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(' AND ')} ORDER BY [System.ChangedDate] DESC`;
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw.split(';').map((t) => t.trim()).filter((t) => t.length > 0);
}

async function runWiql(context: AzdoContext, cred: AuthCredential, wiql: string, top: number): Promise<number[]> {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/wiql`,
  );
  url.searchParams.set('api-version', '7.1');
  url.searchParams.set('$top', String(top));
  const response = await fetchWithErrors(url.toString(), {
    method: 'POST',
    headers: { ...authHeaders(cred), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: wiql }),
  });
  if (response.status === 400) {
    const serverMessage = await readResponseMessage(response);
    if (serverMessage) throw new Error(`BAD_REQUEST: ${serverMessage}`);
  }
  if (!response.ok) throw httpError(response);
  const data = (await response.json()) as { workItems?: { id: number }[] };
  return (data.workItems ?? []).map((w) => w.id);
}

async function postWorkItemsBatch(
  context: AzdoContext,
  cred: AuthCredential,
  ids: number[],
  fields: readonly string[],
): Promise<Response> {
  const url = new URL(
    `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(context.project)}/_apis/wit/workitemsbatch`,
  );
  url.searchParams.set('api-version', '7.1');
  return fetchWithErrors(url.toString(), {
    method: 'POST',
    headers: { ...authHeaders(cred), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, fields }),
  });
}

async function readWorkItemsBatch(
  context: AzdoContext,
  cred: AuthCredential,
  ids: number[],
): Promise<AzdoWorkItemResponse[]> {
  let response = await postWorkItemsBatch(context, cred, ids, [...LIST_SYSTEM_FIELDS, ...LIST_PROCESS_FIELDS]);
  if (response.status === 400) {
    const serverMessage = await readResponseMessage(response);
    if (!serverMessage?.includes('TF51535')) {
      throw serverMessage ? new Error(`BAD_REQUEST: ${serverMessage}`) : httpError(response);
    }
    // A process-template field does not exist in this org; retry with system fields only.
    response = await postWorkItemsBatch(context, cred, ids, LIST_SYSTEM_FIELDS);
  }
  if (!response.ok) throw httpError(response);
  return ((await response.json()) as { value?: AzdoWorkItemResponse[] }).value ?? [];
}

/**
 * WIQL query (ids, newest change first) followed by batch reads of the
 * matching items: one WIQL request plus one batch request per 200 ids (so
 * 201 items cost three requests), never one request per item.
 */
export async function queryWorkItems(
  context: AzdoContext,
  cred: AuthCredential,
  filter: WorkItemListFilter,
): Promise<WorkItemSummary[]> {
  const ids = await runWiql(context, cred, buildListWiql(filter), filter.top);
  const byId = new Map<number, WorkItemSummary>();
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += WORKITEMS_BATCH_LIMIT) {
    chunks.push(ids.slice(i, i + WORKITEMS_BATCH_LIMIT));
  }
  const batches = await Promise.all(chunks.map((chunk) => readWorkItemsBatch(context, cred, chunk)));
  for (const batch of batches) {
    for (const item of batch) {
      const teamProject = item.fields['System.TeamProject'];
      const project = typeof teamProject === 'string' ? teamProject : context.project;
      byId.set(item.id, {
        id: item.id,
        title: item.fields['System.Title'],
        description: buildCombinedDescription(item.fields),
        url: `https://dev.azure.com/${encodeURIComponent(context.org)}/${encodeURIComponent(project)}/_workitems/edit/${item.id}`,
        state: item.fields['System.State'],
        type: item.fields['System.WorkItemType'],
        tags: parseTags(item.fields['System.Tags']),
        assignedTo: item.fields['System.AssignedTo']?.displayName ?? null,
      });
    }
  }
  return ids.flatMap((id) => byId.get(id) ?? []);
}
