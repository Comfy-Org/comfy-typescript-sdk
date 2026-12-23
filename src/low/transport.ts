/**
 * Thin `low` transport over `fetch` — one async function per `operationId`
 * in `spec/openapi.yaml`, plus the mandatory escape hatches the hand-written
 * `sdk` layer builds on:
 *
 * - **raw response access** — every method's Promise resolves from (or, via
 *   {@link ComfyLow.request}, directly returns) a `Response` whose body is
 *   never pre-read.
 * - **unbuffered / streaming bodies** — a `fetch` `Response.body` is always a
 *   lazy `ReadableStream`; nothing here buffers it before the caller asks
 *   for `.json()`/`.body`. This is why, unlike the Python transport (which
 *   distinguishes a buffering `raw_request` from a streaming `open`), there
 *   is exactly one request primitive here — fetch's laziness already gives
 *   both hatches from a single call.
 * - **streaming request bodies** — `postAssets` takes a `Blob` (a Node
 *   `fs.openAsBlob()` handle is a lazy, disk-backed `Blob`, so a multi-GB
 *   upload is never buffered whole in memory) inside a native `FormData`;
 *   `fetch`/undici streams the encoded body to the wire.
 * - **per-request timeout/abort** — every method accepts `signal` and
 *   `timeoutMs`; `AbortSignal.any` composes a caller's signal with this
 *   client's default timeout (or overrides/disables it per call), and
 *   `./dispatcher.ts` derives undici's own inactivity limits from the same
 *   deadline so that a signal is genuinely the only clock on the request.
 *
 * This layer contains no orchestration, retries, hashing, or SSE
 * reconnection — those live in `../sdk`. Mirrors `comfy_low.transport` in
 * the Python SDK (its `AsyncComfyLow`; there is no sync variant here — see
 * the package README for why).
 */

import { clampTimerMs, withInactivityLimits } from "./dispatcher.js";
import { errorFromEnvelope } from "./errors.js";
import type {
  Asset,
  AssetFromHashData,
  AssetLineageResponse,
  AssetLineageSourcesResponse,
  Job,
  JobInputsResponse,
  JobList,
  JobLogs,
  JobMetadata,
  JobWorkflowResponse,
  PostJobsData,
} from "./generated/types.gen.js";
import { normalizeProjectId, pathSegment, PROJECT_ID_HEADER } from "./projectId.js";
import { iterateSse, type RawEvent } from "./sse.js";
import { SDK_VERSION } from "./version.js";

const API_PREFIX = "/api/v2";
const DEFAULT_TIMEOUT_MS = 30_000;

export interface RequestOptions {
  headers?: Record<string, string>;
  json?: unknown;
  body?: string | FormData;
  signal?: AbortSignal;
  /**
   * Per-request timeout. `undefined` uses the client's default; `null`
   * disables the default timeout entirely (used for the SSE stream, which
   * must not time out while idle mid-job).
   */
  timeoutMs?: number | null;
  /** Defaults to `"follow"`; `getAssetContentUrl` passes `"manual"` so it can
   * read a redirect's `Location` instead of following it. */
  redirect?: "follow" | "manual" | "error";
}

export interface ComfyLowOptions {
  /**
   * Replaces the platform `fetch`. Supplying one also hands you the transport:
   * this client stops attaching undici's per-request inactivity limits (see
   * `./dispatcher.ts`), because `dispatcher` is undici's own non-standard init
   * key and a delegate for the copy Node ships cannot be handed to a `fetch`
   * from a separately installed undici. Own the limits yourself — with
   * `setGlobalDispatcher` on your undici, or an `Agent` carrying
   * `headersTimeout`/`bodyTimeout` — or requests still cap at undici's 300 s.
   */
  fetch?: typeof fetch;
  timeoutMs?: number;
  /**
   * Appended to the default `User-Agent` as `app/{clientInfo}` — lets an
   * app built on this SDK attribute its own traffic in request logs.
   * Opt-in; omitted by default.
   */
  clientInfo?: string;
  /**
   * Default project, sent as `X-Comfy-Project-ID` on job submission and on
   * asset creation and lookup only — the calls the server scopes by project.
   * Unset means the workspace's default project.
   */
  projectId?: string;
}

/**
 * A Comfy Cloud project. Open: fields beyond the typed ones are kept as sent.
 * Preview — available to workspaces with Projects enabled.
 */
export interface Project {
  id: string;
  name: string;
  description?: string | null;
  [key: string]: unknown;
}

/** A project member. `role` is a plain string (`viewer`, `editor`, `project_admin`, ...). */
export interface ProjectMember {
  user_id: string;
  role: string;
  [key: string]: unknown;
}

/** Return shape of {@link ComfyLow.listProjects}. */
export interface ProjectList {
  projects: Project[];
  quota: {
    max_active: number;
    active: number;
    can_create: boolean;
    denied_reasons?: string[];
    [key: string]: unknown;
  };
  projects_in_use?: unknown;
  [key: string]: unknown;
}

/** Return shape of {@link ComfyLow.listProjectMembers}. */
export interface ProjectMemberList {
  members: ProjectMember[];
  workspace_access?: unknown[];
  [key: string]: unknown;
}

/** Request body of {@link ComfyLow.createProject}. */
export interface CreateProjectBody {
  name: string;
  description?: string;
  [key: string]: unknown;
}

/** Return shape of {@link ComfyLow.getAssetContentUrl}. */
export interface AssetContentUrl {
  url: string;
  expiresAt: Date | null;
}

/**
 * `"api"` — the executed graph; API-format, so frontend-only constructs
 * (Note nodes, Get/Set) are already resolved away. `"save"` — the saved
 * authoring workflow at the version the job named; returned only when Comfy
 * Cloud verified the submitted canvas against it and the caller can still read
 * it (a job submitted through this SDK today always gets `"api"`).
 */
export type JobWorkflowFormat = JobWorkflowResponse["format"];

/** Return shape of {@link ComfyLow.getJobWorkflow} — the generated response schema. */
export type JobWorkflowResult = JobWorkflowResponse;

/** Return shape of {@link ComfyLow.listJobs} — the generated `JobList`; `next_cursor` is absent on the last page. */
export type JobListPage = JobList;

function looksLikePath(value: string): boolean {
  return value.startsWith("http") || value.startsWith("/");
}

/**
 * Job base path from a bare id or a follow-up URL/path (e.g. `urls.self`).
 * Unlike `getJob`/`cancelJob`/`getJobEvents`, whose `jobIdOrUrl` URL branch
 * IS the pre-built target, `getJobWorkflow` has no `urls.workflow` link to
 * receive verbatim — a URL input is the job's own address, and `/workflow`
 * must be appended to it the same as it would be to a bare id. Strips one
 * trailing slash so the append never double-slashes.
 */
function jobBasePath(jobIdOrUrl: string): string {
  if (!looksLikePath(jobIdOrUrl)) return `/jobs/${encodeURIComponent(jobIdOrUrl)}`;
  return jobIdOrUrl.replace(/\/$/, "");
}

/**
 * The SDK's default `User-Agent`, optionally carrying a caller's own token.
 * Exported because every Comfy surface this package speaks to should be
 * attributable to the SDK in request logs, including the `comfy.models`
 * router calls in `../sdk/models.ts`, which do not go through
 * {@link ComfyLow}.
 */
export function buildUserAgent(clientInfo?: string): string {
  // `process` is read defensively because this string is now built on the
  // `comfy.models` path too, which a browser can reach — a bare `process`
  // there is a ReferenceError, and a browser drops a caller-set `User-Agent`
  // anyway (it is a forbidden header name), so degrading beats throwing.
  const runtime = globalThis.process?.version;
  const base = `comfy-sdk-typescript/${SDK_VERSION}${runtime ? ` (node ${runtime})` : ""}`;
  if (!clientInfo) return base;
  // A caller-set token goes verbatim into a header value; reject CR/LF so it
  // can never split/inject headers (undici would reject it anyway, but fail
  // fast with a clear message at construction).
  if (/[\r\n]/.test(clientInfo)) {
    throw new Error("clientInfo must not contain CR or LF characters");
  }
  return `${base} app/${clientInfo}`;
}

const GOOG_DATE_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

/**
 * Expiry off a GCS V4 signed URL's `X-Goog-Date` (`YYYYMMDDTHHMMSSZ`, UTC) +
 * `X-Goog-Expires` (seconds) query params. `null` if either is missing or
 * doesn't match — an unrecognized signed-URL flavor degrades to "unknown
 * expiry" rather than throwing.
 */
function parseExpiry(url: string): Date | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const dateParam = parsed.searchParams.get("X-Goog-Date");
  const expiresParam = parsed.searchParams.get("X-Goog-Expires");
  if (!dateParam || !expiresParam) return null;
  const match = GOOG_DATE_RE.exec(dateParam);
  if (!match) return null;
  const expiresSeconds = Number.parseInt(expiresParam, 10);
  if (Number.isNaN(expiresSeconds)) return null;
  const [, year, month, day, hour, minute, second] = match;
  const epochMs = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  return new Date(epochMs + expiresSeconds * 1000);
}

function parseRetryAfter(response: Response): number | null {
  const raw = response.headers.get("Retry-After");
  if (raw === null) return null;
  const seconds = Number.parseInt(raw, 10);
  return Number.isNaN(seconds) || seconds < 0 ? null : seconds;
}

/** Synchronous protocol bindings — async throughout (JS is async-native). */
export class ComfyLow {
  private readonly baseUrl: string;
  /**
   * An ECMAScript `#private` field, not a TypeScript `private` one: TS
   * `private` is erased at runtime, so the key showed up in
   * `JSON.stringify(client)` and `console.log(client)` — i.e. in every bug
   * report that pasted a client. `#` is invisible to both.
   * `credentials.test.ts` asserts it stays that way.
   */
  readonly #apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  /**
   * Is `fetchImpl` the platform `fetch`, rather than one the caller injected?
   * Only then is the transport ours to add undici's inactivity limits to — see
   * {@link ComfyLowOptions.fetch}.
   */
  private readonly ownsTransport: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly userAgent: string;
  private readonly defaultProjectId?: string;

  constructor(baseUrl: string, apiKey?: string, options: ComfyLowOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.#apiKey = apiKey;
    this.fetchImpl = options.fetch ?? fetch;
    this.ownsTransport = options.fetch === undefined;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.userAgent = buildUserAgent(options.clientInfo);
    this.defaultProjectId = normalizeProjectId(options.projectId);
  }

  /** The client's default project ({@link ComfyLowOptions.projectId}), or `undefined`. */
  get projectId(): string | undefined {
    return this.defaultProjectId;
  }

  private urlFor(path: string): string {
    if (path.startsWith("http")) return path;
    // A server link (job.urls.*, marked by containing /api/) already carries
    // the server's mount prefix, so it resolves against the origin — joining
    // it to baseUrl would double the prefix on a prefix-mounted surface.
    if (path.startsWith("/") && path.includes("/api/")) {
      try {
        return new URL(this.baseUrl).origin + path;
      } catch {
        return this.baseUrl + path;
      }
    }
    return this.baseUrl + API_PREFIX + path;
  }

  /**
   * Is `url` on the same origin (scheme + host + port) as this client's
   * `baseUrl`? A relative `path` always resolves to a `baseUrl`-derived URL
   * (see {@link urlFor}), so this only ever says "no" for a server-returned
   * absolute URL (`model.urls.self`/`cancel`/`events`) that points somewhere
   * else — which is exactly the case where the bearer token must not be
   * attached.
   */
  private isSameOrigin(url: string): boolean {
    try {
      return new URL(url).origin === new URL(this.baseUrl).origin;
    } catch {
      return false;
    }
  }

  private buildHeaders(url: string, extra?: Record<string, string>): Headers {
    const headers = new Headers();
    // Only authenticate when a key is set (a local proxy fronts a ComfyUI
    // with no auth, so we never leak credentials it does not want) AND the
    // request target is this client's own origin. `getJob`/`cancelJob`/
    // `getJobEvents` can be fed a server-returned absolute URL
    // (`model.urls.self/cancel/events`); if that ever points at a different
    // host, the bearer token must not follow it there.
    if (this.#apiKey && this.isSameOrigin(url)) {
      headers.set("Authorization", `Bearer ${this.#apiKey}`);
    }
    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        headers.set(key, value);
      }
    }
    // Identifies this SDK's traffic in request logs (support + adoption
    // metrics, no other data collected) — never overrides a caller-supplied
    // header.
    if (!headers.has("User-Agent")) {
      headers.set("User-Agent", this.userAgent);
    }
    return headers;
  }

  /**
   * This request's deadline in milliseconds: the caller's `timeoutMs`, this
   * client's default when they passed none, or `null` for no deadline. Split
   * out from {@link resolveSignal} because the deadline drives two things now
   * — the abort signal and the transport's own inactivity limits (see
   * `./dispatcher.ts`) — and they must be derived from the same number.
   */
  private effectiveTimeoutMs(timeoutMs: number | null | undefined): number | null {
    return timeoutMs === undefined ? this.defaultTimeoutMs : timeoutMs;
  }

  private resolveSignal(
    callerSignal: AbortSignal | undefined,
    effectiveTimeoutMs: number | null,
  ): AbortSignal | undefined {
    if (effectiveTimeoutMs === null) return callerSignal;
    // Clamped for the same reason the inactivity limits are: past ~25 days
    // `AbortSignal.timeout` schedules a delay `setTimeout` folds to 1 ms, so an
    // unclamped deadline there aborts at once instead of never.
    const timeoutSignal = AbortSignal.timeout(clampTimerMs(effectiveTimeoutMs));
    return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  }

  /**
   * The single escape hatch: an unread `Response` (raw headers/status,
   * lazy body) for a request built from `{json | body}`. Every typed
   * method below is a thin wrapper over this.
   */
  async request(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    return this.requestUrl(method, this.urlFor(path), options);
  }

  private async requestUrl(
    method: string,
    url: string,
    options: RequestOptions = {},
  ): Promise<Response> {
    const headers = this.buildHeaders(url, options.headers);
    let body = options.body;
    if (options.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(options.json);
    }
    const timeoutMs = this.effectiveTimeoutMs(options.timeoutMs);
    const signal = this.resolveSignal(options.signal, timeoutMs);
    const init: RequestInit = {
      method,
      headers,
      body,
      signal,
      redirect: options.redirect ?? "follow",
    };
    // `withInactivityLimits` is what keeps undici's own 300s headers/body
    // timers from capping a longer deadline: they live on the dispatcher, out
    // of `signal`'s reach, and firing one costs the caller the HTTP status and
    // the server request id along with the request. Skipped for an injected
    // `fetch`, whose transport is the caller's to configure.
    return this.fetchImpl(url, this.ownsTransport ? withInactivityLimits(init, timeoutMs) : init);
  }

  /**
   * `headers` plus `X-Comfy-Project-ID` (the per-call id, else the client
   * default; `null` means no project, with no fallback to the default).
   * Called only by the four project-scoped calls. With the header
   * set, a redirect is refused rather than followed: fetch keeps custom
   * headers across origins and drops only `Authorization`.
   */
  private withProject(
    headers: Record<string, string>,
    projectId: string | null | undefined,
  ): Pick<RequestOptions, "headers" | "redirect"> {
    const project =
      projectId === null ? undefined : (normalizeProjectId(projectId) ?? this.defaultProjectId);
    if (project === undefined) return { headers };
    return { headers: { ...headers, [PROJECT_ID_HEADER]: project }, redirect: "error" };
  }

  private async parseOrRaise<T>(response: Response, ok: readonly number[]): Promise<T> {
    if (ok.includes(response.status)) {
      if (response.status === 204 || response.headers.get("Content-Length") === "0") {
        return {} as T;
      }
      const text = await response.text();
      return text ? (JSON.parse(text) as T) : ({} as T);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    throw errorFromEnvelope(response.status, body as never, {
      retryAfter: parseRetryAfter(response),
    });
  }

  // -- assets -------------------------------------------------------------

  /** `POST /api/v2/assets` — streaming multipart upload. */
  async postAssets(
    file: Blob,
    contentType: string,
    filePath: string,
    options: {
      expectedHash?: string;
      tags?: readonly string[];
      idempotencyKey?: string;
      /** `undefined`: the client default; `null`: no project (no header). */
      projectId?: string | null;
      signal?: AbortSignal;
      timeoutMs?: number | null;
    } = {},
  ): Promise<Asset> {
    // public-api streams the multipart upload and requires the metadata fields
    // BEFORE the file part (so it can route the file stream without buffering).
    // The `file` part MUST be appended last, or the server rejects with 422
    // "content_type is required and must be sent before the file field".
    const form = new FormData();
    form.append("content_type", contentType);
    form.append("file_path", filePath);
    if (options.expectedHash !== undefined) {
      form.append("expected_hash", options.expectedHash);
    }
    for (const tag of options.tags ?? []) {
      form.append("tags", tag);
    }
    form.append("file", file, filePath);
    const headers: Record<string, string> = {};
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }
    const response = await this.request("POST", "/assets", {
      ...this.withProject(headers, options.projectId),
      body: form,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    return this.parseOrRaise<Asset>(response, [200, 201, 202]);
  }

  /** `POST /api/v2/assets/from-hash` — dedup mint over existing bytes. */
  async assetFromHash(
    hash: string,
    options: {
      filePath?: string;
      tags?: readonly string[];
      /** `undefined`: the client default; `null`: no project (no header). */
      projectId?: string | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<Asset> {
    const json: AssetFromHashData["body"] = { hash };
    if (options.filePath !== undefined) json.file_path = options.filePath;
    if (options.tags !== undefined) json.tags = [...options.tags];
    const response = await this.request("POST", "/assets/from-hash", {
      ...this.withProject({}, options.projectId),
      json,
      signal: options.signal,
    });
    return this.parseOrRaise<Asset>(response, [200, 201]);
  }

  /** `HEAD /api/v2/assets/by-hash/{hash}` — existence probe. */
  async headAssetByHash(
    hash: string,
    options: {
      /** `undefined`: the client default; `null`: no project (no header). */
      projectId?: string | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<boolean> {
    const response = await this.request("HEAD", `/assets/by-hash/${encodeURIComponent(hash)}`, {
      ...this.withProject({}, options.projectId),
      signal: options.signal,
    });
    if (response.status === 200) return true;
    if (response.status === 404) return false;
    return this.parseOrRaise<boolean>(response, [200]);
  }

  /** `GET /api/v2/assets/{id}` — metadata with a fresh content URL. */
  async getAsset(assetId: string, options: { signal?: AbortSignal } = {}): Promise<Asset> {
    const response = await this.request("GET", `/assets/${encodeURIComponent(assetId)}`, {
      signal: options.signal,
    });
    return this.parseOrRaise<Asset>(response, [200]);
  }

  /**
   * `GET /api/v2/assets/{id}/content` — raw, streamed, range-aware body.
   * Returns the response itself (escape hatch); the caller reads
   * `response.body`. No default timeout, matching {@link getJobEvents}: the
   * default `AbortSignal.timeout` covers body consumption too, and a
   * download larger than the default deadline allows must not be killed
   * mid-transfer (pass `timeoutMs` to opt back into a deadline).
   */
  async getAssetContent(
    assetId: string,
    options: {
      range?: readonly [number, number];
      signal?: AbortSignal;
      timeoutMs?: number | null;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (options.range) {
      headers.Range = `bytes=${options.range[0]}-${options.range[1]}`;
    }
    const response = await this.request("GET", `/assets/${encodeURIComponent(assetId)}/content`, {
      headers,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? null,
    });
    if (response.status !== 200 && response.status !== 206) {
      await this.parseOrRaise(response, [200, 206]);
    }
    return response;
  }

  /**
   * `GET /api/v2/assets/{id}/content` with the redirect **not** followed —
   * hands back a directly-fetchable URL instead of the bytes, so a caller
   * (e.g. a serverless/Cloudflare Worker) can pass the URL to a downstream
   * consumer without streaming the body through itself. On an object-storage
   * backend (Cloud/serverless) the server redirects to a short-lived signed
   * URL; that redirect is deliberately not followed (unlike
   * {@link getAssetContent}), both so its `Location` can be read and so this
   * client's bearer token is never attached to the object-storage host. On a
   * self-hosted proxy (which serves the bytes inline, no redirect) this
   * returns the endpoint's own absolute URL instead. Works on every backend;
   * a genuine failure maps to the usual typed error.
   */
  async getAssetContentUrl(
    assetId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AssetContentUrl> {
    const path = `/assets/${encodeURIComponent(assetId)}/content`;
    const response = await this.request("GET", path, {
      signal: options.signal,
      redirect: "manual",
    });
    const location = response.headers.get("Location");
    // Node/undici hands back the real 3xx status with a readable `Location`
    // for a manual redirect; status 0 covers a browser's opaque redirect.
    // We only want the URL, not the bytes — release the response body so
    // undici can reuse the connection instead of pinning it until GC.
    if (location && (response.status === 0 || (response.status >= 300 && response.status < 400))) {
      await response.body?.cancel();
      return { url: location, expiresAt: parseExpiry(location) };
    }
    if (response.status === 200 || response.status === 206) {
      await response.body?.cancel();
      return { url: this.urlFor(path), expiresAt: null };
    }
    return this.parseOrRaise<AssetContentUrl>(response, [200, 206]); // always throws here
  }

  /** `DELETE /api/v2/assets/{id}` — removes the asset record and its content. */
  async deleteAsset(assetId: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const response = await this.request("DELETE", `/assets/${encodeURIComponent(assetId)}`, {
      signal: options.signal,
    });
    await this.parseOrRaise<void>(response, [204]);
  }

  // -- lineage --------------------------------------------------------------

  /**
   * `GET /api/v2/assets/{id}/lineage` — the asset, its producing job and that
   * job's inputs, one step back.
   *
   * Lineage is Comfy Cloud only and enabled per workspace: where it is not
   * enabled this is a `NotFound`, the same as for an unknown asset.
   * Self-hosted servers and deployments answer `501` (`not_implemented`);
   * older self-hosted versions answer `404`.
   * Enum-like fields are open, so tolerate unknown values.
   */
  async getAssetLineage(
    assetId: string,
    options: { signal?: AbortSignal; timeoutMs?: number | null } = {},
  ): Promise<AssetLineageResponse> {
    const path = `/assets/${pathSegment(assetId, "assetId", "asset")}/lineage`;
    const response = await this.request("GET", path, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    return this.parseOrRaise<AssetLineageResponse>(response, [200]);
  }

  /**
   * `GET /api/v2/assets/{id}/lineage/sources` — one page of the records an
   * input slot may have come from. `slotRef` is the `slot_ref` that
   * {@link getAssetLineage} returned for the slot. Pass the previous page's
   * `next_cursor` as `cursor`; `limit` above 50 is read as 50.
   * A bad `slotRef` is a `404` `job_not_found`. Availability is as for
   * {@link getAssetLineage}.
   */
  async getAssetLineageSources(
    assetId: string,
    slotRef: string,
    options: {
      cursor?: string;
      limit?: number;
      signal?: AbortSignal;
      timeoutMs?: number | null;
    } = {},
  ): Promise<AssetLineageSourcesResponse> {
    const query = new URLSearchParams({ slot_ref: slotRef });
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const path = `/assets/${pathSegment(assetId, "assetId", "asset")}/lineage/sources`;
    const response = await this.request("GET", `${path}?${query.toString()}`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    return this.parseOrRaise<AssetLineageSourcesResponse>(response, [200]);
  }

  // -- jobs -----------------------------------------------------------------

  /**
   * `POST /api/v2/jobs`. `extraData` (e.g. the partner-node API key) is a
   * sibling of `workflow` on the wire, per the spec's closed `extra_data`
   * object; omitted entirely when not provided, never sent empty. `metadata`
   * follows the same rule.
   */
  async postJobs(
    workflow: Record<string, unknown>,
    options: {
      idempotencyKey?: string;
      extraData?: PostJobsData["body"]["extra_data"];
      metadata?: JobMetadata;
      /** `undefined`: the client default; `null`: no project (no header). */
      projectId?: string | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<Job> {
    const headers: Record<string, string> = {};
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }
    const json: PostJobsData["body"] & { metadata?: JobMetadata } = { workflow };
    // Only attach a non-empty extra_data — never serialize an empty object onto
    // the wire (mirrors the Python low layer's truthy guard).
    if (options.extraData && Object.keys(options.extraData).length > 0) {
      json.extra_data = options.extraData;
    }
    if (options.metadata && Object.keys(options.metadata).length > 0) {
      json.metadata = options.metadata;
    }
    const response = await this.request("POST", "/jobs", {
      ...this.withProject(headers, options.projectId),
      json,
      signal: options.signal,
    });
    return this.parseOrRaise<Job>(response, [201]);
  }

  /**
   * `GET /api/v2/jobs` — one page of the caller's jobs, newest first. Every
   * `metadata` pair is sent as `metadata[key]=value` and must match exactly.
   * Pass the previous page's `next_cursor` as `cursor` for the next page.
   */
  async listJobs(
    options: {
      metadata?: JobMetadata;
      limit?: number;
      cursor?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<JobListPage> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options.metadata ?? {})) {
      query.append(`metadata[${key}]`, value);
    }
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    const qs = query.toString();
    const response = await this.request("GET", qs ? `/jobs?${qs}` : "/jobs", {
      signal: options.signal,
    });
    return this.parseOrRaise<JobListPage>(response, [200]);
  }

  /** `GET /api/v2/jobs/{id}` (or an absolute self link). */
  async getJob(jobIdOrUrl: string, options: { signal?: AbortSignal } = {}): Promise<Job> {
    const path = looksLikePath(jobIdOrUrl) ? jobIdOrUrl : `/jobs/${encodeURIComponent(jobIdOrUrl)}`;
    const response = await this.request("GET", path, { signal: options.signal });
    return this.parseOrRaise<Job>(response, [200]);
  }

  /** `GET /api/v2/jobs/{id}/workflow` — the graph that produced this job. */
  async getJobWorkflow(
    jobIdOrUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<JobWorkflowResult> {
    const response = await this.request("GET", `${jobBasePath(jobIdOrUrl)}/workflow`, {
      signal: options.signal,
    });
    return this.parseOrRaise<JobWorkflowResult>(response, [200]);
  }

  /**
   * `GET /api/v2/jobs/{id}/inputs` — the job's recorded inputs and where each
   * came from. Availability is as for {@link getAssetLineage}, with an unknown
   * job as the `404`.
   */
  async getJobInputs(
    jobId: string,
    options: { signal?: AbortSignal; timeoutMs?: number | null } = {},
  ): Promise<JobInputsResponse> {
    const path = `/jobs/${pathSegment(jobId, "jobId", "job")}/inputs`;
    const response = await this.request("GET", path, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    return this.parseOrRaise<JobInputsResponse>(response, [200]);
  }

  /**
   * `GET /api/v2/jobs/{id}/logs` — what the run printed, or `null` on the
   * `204` that means this job has no log.
   *
   * `null` is the normal answer, not an error, and the contract deliberately
   * does not say why: the surface captures no logs at all (Comfy Cloud
   * today), the job has not finished, the run was killed before the worker
   * could report one, or the log is withheld. Only one of those resolves
   * itself — a job still running may have a log once it is terminal — so a
   * `null` read after a terminal status is final. Accepts a job id or the
   * job's own `urls.logs` link; the link is the form to prefer, since a
   * surface may mount the operation under a prefix a hand-built path would
   * miss. The text is whatever the workflow wrote to standard output:
   * untrusted, to be rendered as plain text and never interpreted.
   */
  async getJobLogs(
    jobIdOrLogsUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<JobLogs | null> {
    const path = looksLikePath(jobIdOrLogsUrl)
      ? jobIdOrLogsUrl
      : `/jobs/${encodeURIComponent(jobIdOrLogsUrl)}/logs`;
    const response = await this.request("GET", path, { signal: options.signal });
    if (response.status === 204) {
      await response.body?.cancel();
      return null;
    }
    return this.parseOrRaise<JobLogs>(response, [200]);
  }

  /**
   * `GET /api/v2/jobs/{id}/events` — raw live SSE iterator (escape hatch).
   * No reconnection here; a single connection's frames. `../sdk` adds the
   * reconnect loop. No default timeout: an idle stream must not time out
   * mid-job (pass `timeoutMs` to override).
   */
  async *getJobEvents(
    jobIdOrUrl: string,
    options: { signal?: AbortSignal; timeoutMs?: number | null } = {},
  ): AsyncGenerator<RawEvent, void, void> {
    const path = looksLikePath(jobIdOrUrl)
      ? jobIdOrUrl
      : `/jobs/${encodeURIComponent(jobIdOrUrl)}/events`;
    const response = await this.request("GET", path, {
      headers: { Accept: "text/event-stream" },
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? null,
    });
    if (response.status !== 200) {
      await this.parseOrRaise(response, [200]);
      return;
    }
    if (!response.body) return;
    yield* iterateSse(response.body);
  }

  /** `POST /api/v2/jobs/{id}/cancel` — idempotent. */
  async cancelJob(jobIdOrUrl: string, options: { signal?: AbortSignal } = {}): Promise<Job> {
    const path = looksLikePath(jobIdOrUrl)
      ? jobIdOrUrl
      : `/jobs/${encodeURIComponent(jobIdOrUrl)}/cancel`;
    const response = await this.request("POST", path, { signal: options.signal });
    return this.parseOrRaise<Job>(response, [200]);
  }

  // -- projects (preview; not in spec/openapi.yaml yet) ---------------------

  /**
   * A projects route, built as a full URL so {@link urlFor} never treats it as
   * a server link: a project id of `api` would put `/api/` in the path and
   * send the request (with the bearer token) outside the API prefix.
   */
  private projectsRequest(
    method: string,
    rest: string,
    options: RequestOptions = {},
  ): Promise<Response> {
    return this.requestUrl(method, `${this.baseUrl}${API_PREFIX}/projects${rest}`, options);
  }

  /** `GET /api/v2/projects` — the projects the caller can see, plus the quota. */
  async listProjects(options: { signal?: AbortSignal } = {}): Promise<ProjectList> {
    const response = await this.projectsRequest("GET", "", { signal: options.signal });
    return this.parseOrRaise<ProjectList>(response, [200]);
  }

  /** `POST /api/v2/projects`. */
  async createProject(
    body: CreateProjectBody,
    options: { signal?: AbortSignal } = {},
  ): Promise<Project> {
    const response = await this.projectsRequest("POST", "", {
      json: body,
      signal: options.signal,
    });
    return this.parseOrRaise<Project>(response, [200, 201]);
  }

  /** `GET /api/v2/projects/{project_id}`. */
  async getProject(projectId: string, options: { signal?: AbortSignal } = {}): Promise<Project> {
    const path = `/${pathSegment(projectId, "projectId", "project")}`;
    const response = await this.projectsRequest("GET", path, { signal: options.signal });
    return this.parseOrRaise<Project>(response, [200]);
  }

  /** `GET /api/v2/projects/{project_id}/members`. */
  async listProjectMembers(
    projectId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ProjectMemberList> {
    const path = `/${pathSegment(projectId, "projectId", "project")}/members`;
    const response = await this.projectsRequest("GET", path, { signal: options.signal });
    return this.parseOrRaise<ProjectMemberList>(response, [200]);
  }

  /** `PUT /api/v2/projects/{project_id}/members/{user_id}` — adds the member or changes their role. */
  async setProjectMember(
    projectId: string,
    userId: string,
    role: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ProjectMember> {
    const response = await this.projectsRequest("PUT", memberPath(projectId, userId), {
      json: { role: requireNonEmpty(role, "role") },
      signal: options.signal,
    });
    return this.parseOrRaise<ProjectMember>(response, [200, 201]);
  }

  /** `DELETE /api/v2/projects/{project_id}/members/{user_id}`. */
  async removeProjectMember(
    projectId: string,
    userId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const response = await this.projectsRequest("DELETE", memberPath(projectId, userId), {
      signal: options.signal,
    });
    await this.parseOrRaise<void>(response, [200, 204]);
  }
}

function requireNonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function memberPath(projectId: string, userId: string): string {
  const project = pathSegment(projectId, "projectId", "project");
  return `/${project}/members/${pathSegment(userId, "userId", "user")}`;
}

// The exact set of operationIds the transport must cover; the spec-coverage
// test asserts this equals the set of operationIds in spec/openapi.yaml.
export const OPERATION_IDS = [
  "postAssets",
  "assetFromHash",
  "headAssetByHash",
  "getAsset",
  "deleteAsset",
  "getAssetContent",
  "getAssetLineage",
  "getAssetLineageSources",
  "postJobs",
  "listJobs",
  "getJob",
  "getJobWorkflow",
  "getJobInputs",
  "getJobLogs",
  "getJobEvents",
  "cancelJob",
] as const;

// operationId -> transport method name.
export const OPERATION_METHODS: Record<(typeof OPERATION_IDS)[number], keyof ComfyLow> = {
  postAssets: "postAssets",
  assetFromHash: "assetFromHash",
  headAssetByHash: "headAssetByHash",
  getAsset: "getAsset",
  deleteAsset: "deleteAsset",
  getAssetContent: "getAssetContent",
  getAssetLineage: "getAssetLineage",
  getAssetLineageSources: "getAssetLineageSources",
  postJobs: "postJobs",
  listJobs: "listJobs",
  getJob: "getJob",
  getJobWorkflow: "getJobWorkflow",
  getJobInputs: "getJobInputs",
  getJobLogs: "getJobLogs",
  getJobEvents: "getJobEvents",
  cancelJob: "cancelJob",
};
