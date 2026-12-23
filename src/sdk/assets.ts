/**
 * Content-addressed asset handles and their constructors.
 *
 * `client.assets.from*` returns a **lazy** {@link Asset} handle: no network
 * at construction. On first use (`commit`/`asReference`/submit) the handle
 * hashes its bytes locally with blake3, probes the server's dedup
 * fast-path (`HEAD by-hash` then `from-hash` mint over existing bytes), and
 * only streams a full multipart upload when the server does not already
 * have the bytes. Because the handle carries an idempotency key,
 * re-running a script re-uploads nothing whose bytes already made it to
 * the server. Mirrors `comfy_sdk.assets` in the Python SDK — folded to one
 * async class since JS is async-native (no separate sync variant).
 */

import { basename, extname } from "node:path";

import { ApiError, type Asset as LowAsset, type ComfyLow } from "../low/index.js";
import { normalizeProjectId } from "../low/projectId.js";
import { ASSET_HANDLE, assetReference, CHECK_PLACEMENT, newIdempotencyKey } from "./core.js";
import { ComfyError, translate } from "./exceptions.js";
import { hashBytes, hashFile } from "./hashing.js";

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

// A small, deliberately non-exhaustive extension -> MIME map: Node has no
// bundled equivalent of Python's `mimetypes.guess_type`, and pulling in a
// full MIME database for a handful of common asset kinds isn't worth the
// dependency. Anything unrecognized falls back to `application/octet-stream`
// (the server never trusts this — it is a convenience default only).
const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".json": "application/json",
  ".txt": "text/plain",
  ".safetensors": "application/octet-stream",
};

function guessContentType(name: string | undefined): string {
  if (!name) return DEFAULT_CONTENT_TYPE;
  return EXTENSION_CONTENT_TYPES[extname(name).toLowerCase()] ?? DEFAULT_CONTENT_TYPE;
}

type Hasher = () => Promise<string>;
type Opener = () => Promise<Blob>;

interface Source {
  contentType: string;
  filePath: string;
  hasher: Hasher;
  opener: Opener;
}

function noOpener(): Promise<Blob> {
  throw new Error("this asset is already committed; nothing to upload");
}

function projectMismatch(belongs: string | null, used: string | null): ComfyError {
  const name = (p: string | null) =>
    p === null ? "the workspace's default project" : `project ${JSON.stringify(p)}`;
  return new ComfyError(
    `this asset handle belongs to ${name(belongs)} and cannot be used in` +
      ` ${name(used)}; create a new handle for that project`,
    { code: "asset_project_mismatch" },
  );
}

interface InFlightCommit {
  project: string | null;
  promise: Promise<string>;
  controller: AbortController;
  waiters: number;
}

/** `promise`, or `signal`'s reason once it aborts first; `promise` keeps running. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function fileSource(path: string): Source {
  const name = basename(path);
  return {
    contentType: guessContentType(name),
    filePath: name,
    hasher: () => hashFile(path),
    // `fs.openAsBlob` is a lazy, disk-backed Blob: reading it (by
    // `fetch`/undici, while encoding the multipart body) streams from disk
    // on demand instead of loading the whole file into memory up front —
    // this is what makes `postAssets` a genuine streaming upload.
    opener: async () => {
      const { openAsBlob } = await import("node:fs");
      return openAsBlob(path, { type: guessContentType(name) });
    },
  };
}

function bytesSource(data: Uint8Array, filename?: string, contentType?: string): Source {
  const name = filename ?? "upload.bin";
  return {
    contentType: contentType ?? guessContentType(filename),
    filePath: name,
    hasher: () => hashBytes(data),
    opener: async () => new Blob([blobPart(data)]),
  };
}

/**
 * A `Uint8Array` as a `BlobPart`. `Uint8Array` is typed over `ArrayBufferLike`
 * while `BlobPart` wants a view over a plain `ArrayBuffer`, so narrow rather
 * than cast: the common case (a `Buffer`, a fresh array) already is one and
 * passes through untouched; a view over a `SharedArrayBuffer` is copied, which
 * `Blob` would have to do anyway.
 */
function blobPart(data: Uint8Array): Uint8Array<ArrayBuffer> {
  return data.buffer instanceof ArrayBuffer
    ? (data as Uint8Array<ArrayBuffer>)
    : new Uint8Array(data);
}

/**
 * A lazy handle to one input file.
 *
 * Nothing happens on construction: the bytes are hashed locally with blake3,
 * deduped against the server, and uploaded only on first use — either when
 * you {@link Asset.commit} explicitly, or when a workflow referencing it is
 * submitted. Assign one to a node input via `workflow.setInput(...)` and it
 * is substituted as a `core/ASSET` reference. A handle resolves to a filename
 * on the server, so it must be set on an input that takes one — a loader
 * node's file widget — whose output is then linked into the consuming node.
 * Nothing validates that: a handle set directly on an IMAGE/VIDEO/AUDIO/MASK
 * socket is accepted at submit and fails at execution, because the node
 * receives a string.
 */
export class Asset {
  readonly [ASSET_HANDLE] = true as const;

  private readonly low: ComfyLow;
  private readonly source: Source;
  private readonly projectId?: string;
  private readonly idempotencyKey = newIdempotencyKey();
  /** In-flight commit, shared by concurrent callers into the same project. */
  private committing?: InFlightCommit;
  /**
   * The project this handle belongs to: set when it commits, or right before
   * its first `POST /assets` (which sends the fixed `idempotencyKey`). The
   * asset and the key belong to that project only.
   */
  private boundProject?: { value: string | null };
  private hashValue?: string;
  private idValue?: string;
  private createdNewValue: boolean | null = null;
  private jobIdValue?: string;
  private expiresAtValue?: string;

  constructor(low: ComfyLow, source: Source, options: { projectId?: string } = {}) {
    this.low = low;
    this.source = source;
    this.projectId = normalizeProjectId(options.projectId);
  }

  /** The asset UUID, or `undefined` while this handle is still uncommitted. */
  get id(): string | undefined {
    return this.idValue;
  }

  /** The `file_path` sent to the server — the original filename for a file source, a synthesized one for bytes. */
  get filePath(): string {
    return this.source.filePath;
  }

  /** After commit: `true` if these bytes were uploaded, `false` if the server deduped against an existing copy. `null` before commit. */
  get createdNew(): boolean | null {
    return this.createdNewValue;
  }

  /**
   * ID of the job that produced this asset. `undefined` for an asset no job
   * produced, such as a fresh upload, and always `undefined` before commit.
   * An upload whose file path and bytes match an existing job output resolves
   * to that output, so it carries the output's job.
   */
  get jobId(): string | undefined {
    return this.jobIdValue;
  }

  /** When this asset's content may stop being served, or `undefined` if it does not expire (or before commit). */
  get expiresAt(): string | undefined {
    return this.expiresAtValue;
  }

  /** The local blake3 (computed once, lazily). */
  async hash(): Promise<string> {
    this.hashValue ??= await this.source.hasher();
    return this.hashValue;
  }

  /**
   * Adopt a resolved `Asset` model's identity. Not part of the public
   * surface — used internally after a commit and by
   * {@link AssetFactory.get} to rehydrate an already-committed handle.
   */
  adopt(asset: LowAsset): void {
    this.idValue = asset.id;
    if (asset.hash) this.hashValue = asset.hash;
    this.createdNewValue = asset.created_new ?? null;
    this.jobIdValue = asset.job_id ?? undefined;
    this.expiresAtValue = asset.expires_at ?? undefined;
  }

  /**
   * Force the hash/dedup/upload now; return the asset UUID. Uploads into the
   * handle's own `projectId` when it has one, else the client's default.
   */
  async commit(signal?: AbortSignal): Promise<string> {
    return this.commitInto(this.projectId, signal, false);
  }

  /**
   * `projectId`: `undefined` uses this handle's client default; `null` means
   * no project. `placing`: a job is being created in that project, so a handle
   * that belongs to another project is refused even when committed; a plain
   * read of a committed handle just returns its id.
   */
  private async commitInto(
    projectId: string | null | undefined,
    signal: AbortSignal | undefined,
    placing: boolean,
  ): Promise<string> {
    const project = projectId === undefined ? (this.low.projectId ?? null) : projectId;
    for (;;) {
      if (this.idValue !== undefined && !placing) return this.idValue;
      this.checkProject(project);
      if (this.idValue !== undefined) return this.idValue;
      const inFlight = this.committing;
      if (inFlight === undefined) break;
      if (inFlight.project === project && !inFlight.controller.signal.aborted) {
        return this.join(inFlight, signal);
      }
      // Another project's commit, or one every caller abandoned: let it
      // settle, then act as a later commit would.
      await raceAbort(
        inFlight.promise.catch(() => undefined),
        signal,
      );
    }
    // The shared upload has its own signal, aborted only once every caller
    // waiting on it has aborted, so one caller cannot cancel another's.
    const controller = new AbortController();
    const inFlight: InFlightCommit = {
      project,
      controller,
      waiters: 0,
      promise: this.upload(project, controller.signal),
    };
    this.committing = inFlight;
    const clear = () => {
      if (this.committing === inFlight) this.committing = undefined;
    };
    inFlight.promise.then(clear, clear);
    return this.join(inFlight, signal);
  }

  private async join(inFlight: InFlightCommit, signal?: AbortSignal): Promise<string> {
    inFlight.waiters += 1;
    try {
      return await raceAbort(inFlight.promise, signal);
    } finally {
      inFlight.waiters -= 1;
      if (inFlight.waiters === 0) inFlight.controller.abort(signal?.reason);
    }
  }

  private async upload(project: string | null, signal?: AbortSignal): Promise<string> {
    const digest = await this.hash();
    const asset = await translate(async () => {
      const existing = await this.existing(digest, project, signal);
      if (existing !== undefined) return existing;
      const blob = await this.source.opener();
      this.boundProject = { value: project };
      return this.low.postAssets(blob, this.source.contentType, this.source.filePath, {
        expectedHash: digest,
        idempotencyKey: this.idempotencyKey,
        projectId: project,
        signal,
      });
    });
    this.boundProject = { value: project };
    this.adopt(asset);
    return asset.id;
  }

  /** Throws `asset_project_mismatch` if this handle cannot be used in a job in `projectId`. */
  [CHECK_PLACEMENT](projectId: string | null): void {
    if (this.projectId !== undefined && this.projectId !== projectId) {
      throw projectMismatch(this.projectId, projectId);
    }
    this.checkProject(projectId);
  }

  private checkProject(project: string | null): void {
    const bound = this.boundProject;
    if (bound !== undefined && bound.value !== project) throw projectMismatch(bound.value, project);
  }

  /** The asset minted over bytes the server already has, or `undefined`. */
  private async existing(
    digest: string,
    project: string | null,
    signal?: AbortSignal,
  ): Promise<LowAsset | undefined> {
    const filePath = this.source.filePath;
    if (project === null) {
      if (!(await this.low.headAssetByHash(digest, { projectId: null, signal }))) return undefined;
    }
    // With a project, from-hash replaces HEAD: HEAD answers a project refusal
    // with no body (a 404 reads as "absent", a 403 loses its code). Only
    // `blob_not_found` means "upload"; without a project it covers bytes
    // evicted between HEAD and from-hash.
    try {
      return await this.low.assetFromHash(digest, { filePath, projectId: project, signal });
    } catch (exc) {
      if (exc instanceof ApiError && exc.code === "blob_not_found") return undefined;
      throw exc;
    }
  }

  /**
   * The `core/ASSET` object (commits first if needed). With
   * `options.projectId` — the project of the job being submitted (`null`: the
   * workspace's default project) — the handle is placed in that project: an
   * uncommitted handle uploads there, and a handle whose own `projectId` or
   * binding names another project throws `asset_project_mismatch`, since a
   * job reads assets only from its own project. Without it, this is a plain
   * read.
   */
  async asReference(signal?: AbortSignal, options: { projectId?: string | null } = {}) {
    const callProject = options.projectId === null ? null : normalizeProjectId(options.projectId);
    if (callProject === undefined) {
      const id = await this.commitInto(this.projectId, signal, false);
      return assetReference(id, { hash: this.hashValue, filePath: this.source.filePath });
    }
    this[CHECK_PLACEMENT](callProject);
    const id = await this.commitInto(callProject, signal, true);
    return assetReference(id, { hash: this.hashValue, filePath: this.source.filePath });
  }

  /**
   * A directly-fetchable URL for this asset's bytes (commits first if
   * needed).
   *
   * The counterpart of {@link Output.getDownloadUrl} for an *uploaded*
   * asset: hand the URL to anything that fetches by URL instead of
   * streaming the bytes through your process — e.g. a Comfy Router model
   * whose input takes an image URL. On a Cloud/serverless backend it is a
   * short-lived, self-authorizing signed URL readable with no further auth;
   * on a self-hosted backend it is the content endpoint itself, where normal
   * auth still applies, so an external service cannot fetch it.
   *
   * The returned `expiresAt` is the signed URL's own expiry, read from the
   * URL when the SDK recognizes the signature format (today: GCS-style
   * `X-Goog-Date`/`X-Goog-Expires` query parameters). It is `null` whenever
   * there is no expiry to read — always on a self-hosted backend, and also
   * for a signed URL in a format this SDK does not parse — so treat `null`
   * as "unknown", not "never expires". It is unrelated to this handle's
   * {@link Asset.expiresAt} getter, which says when the asset's *content* may
   * stop being served, as an ISO string.
   */
  async getDownloadUrl(signal?: AbortSignal): Promise<{ url: string; expiresAt: Date | null }> {
    const assetId = await this.commit(signal);
    return translate(() => this.low.getAssetContentUrl(assetId, { signal }));
  }

  /**
   * Delete this asset from storage. The handle has no id afterward, so a
   * further `commit()` would re-hash/re-upload as if this were a fresh
   * handle rather than raise. Throws if this handle was never committed —
   * there is nothing to delete yet.
   */
  async delete(signal?: AbortSignal): Promise<void> {
    if (this.idValue === undefined) {
      throw new Error("cannot delete an uncommitted asset");
    }
    await translate(() => this.low.deleteAsset(this.idValue!, { signal }));
    this.idValue = undefined;
  }
}

/** `client.assets` — alternative constructors for {@link Asset}. */
export class AssetFactory {
  private readonly low: ComfyLow;

  constructor(low: ComfyLow) {
    this.low = low;
  }

  /**
   * A lazy handle to a file on disk — the cheapest source, and the only one
   * that stays lazy end to end: nothing is read, hashed, or uploaded until
   * the asset is actually used.
   */
  fromFile(path: string, options: { projectId?: string } = {}): Asset {
    return new Asset(this.low, fileSource(path), options);
  }

  /**
   * A handle to bytes already in memory. Supply `filename`/`contentType` when
   * the server should see something more specific than the defaults.
   */
  fromBytes(
    data: Uint8Array,
    options: { filename?: string; contentType?: string; projectId?: string } = {},
  ): Asset {
    return new Asset(this.low, bytesSource(data, options.filename, options.contentType), options);
  }

  /**
   * Buffers the stream fully so the dedup probe can hash before upload
   * (the bytes must be re-readable for the upload itself). If the source
   * is a file, prefer {@link fromFile} — it stays lazy end to end.
   */
  async fromStream(
    stream: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
    options: { filename?: string; contentType?: string; projectId?: string } = {},
  ): Promise<Asset> {
    normalizeProjectId(options.projectId); // fail before buffering the stream
    const data = await bufferStream(stream);
    return new Asset(this.low, bytesSource(data, options.filename, options.contentType), options);
  }

  /**
   * Client-side download (not a server-side fetch): the bytes must
   * transit the same blake3 -> dedup -> upload pipeline as every other
   * source. Routed through `low.request` (not a raw `fetch`) so this
   * download honors the client's injected `fetch`. No default timeout is
   * imposed on the body transfer; pass `signal` to cancel it. A non-2xx
   * response throws a plain `Error` containing the HTTP status.
   */
  async fromUrl(
    url: string,
    options: { signal?: AbortSignal; projectId?: string } = {},
  ): Promise<Asset> {
    normalizeProjectId(options.projectId); // fail before downloading
    // Normalized because low.request recognizes an absolute URL by a
    // case-sensitive "http" prefix; an uppercase scheme would otherwise be
    // joined to baseUrl and fetched from the wrong host.
    const target = new URL(url);
    const response = await this.low.request("GET", target.href, {
      signal: options.signal,
      redirect: "follow",
      timeoutMs: null,
    });
    if (!response.ok) {
      throw new Error(`failed to download ${url}: HTTP ${response.status}`);
    }
    const data = new Uint8Array(await response.arrayBuffer());
    const filename = basename(target.pathname) || "download.bin";
    const contentType = response.headers.get("Content-Type")?.split(";")[0] || undefined;
    return new Asset(this.low, bytesSource(data, filename, contentType), options);
  }

  /** Rehydrate an already-committed asset by UUID. */
  async get(assetId: string): Promise<Asset> {
    const model = await translate(() => this.low.getAsset(assetId));
    const asset = new Asset(this.low, {
      contentType: model.content_type,
      filePath: model.file_path ?? assetId,
      hasher: async () => model.hash ?? "",
      opener: noOpener,
    });
    asset.adopt(model);
    return asset;
  }

  /** Delete an asset by UUID, without fetching it first. */
  async delete(assetId: string, signal?: AbortSignal): Promise<void> {
    await translate(() => this.low.deleteAsset(assetId, { signal }));
  }
}

async function bufferStream(
  stream: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
): Promise<Uint8Array> {
  if (Symbol.asyncIterator in stream) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
      total += chunk.length;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  }
  throw new TypeError("stream must be async-iterable (a Node Readable or a web ReadableStream)");
}
