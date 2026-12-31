/**
 * `comfy.models.submit` / `subscribe` / `handle` — the QUEUED form of a model
 * request, and the {@link RequestHandle} the three of them hand back.
 *
 * ```ts
 * import { comfy } from "@comfyorg/sdk";
 *
 * comfy.config({ credentials: "comfyui-..." });
 *
 * const handle = await comfy.models.submit("bfl/flux-2-pro", { prompt: "a cat" });
 * handle.requestId;                 // all another process needs, with the model id
 * const { data } = await handle.get();
 * ```
 *
 * `models.run` holds one connection open until the generation is finished.
 * `models.submit` returns the moment the server has ACCEPTED the request, and
 * the generation is collected later — from another task, another process or
 * another machine, since a handle is rebuildable from nothing but the model id
 * and the request id (`comfy.models.handle`).
 *
 * # The server owns the queue
 *
 * Ordering, admission, retries, timeouts, billing and expiry are all decided
 * server side; this module adds polling and ergonomics and nothing else.
 * Anything here that looked like queue *behaviour* — a local position
 * estimate, a client-side retry of a rejected submit, an expiry clock — would
 * be a second, disagreeing implementation of a decision that has already been
 * made somewhere authoritative.
 *
 * Two consequences of the surface, rather than of taste:
 *
 * - **Terminal means `COMPLETED`, and a failure is a completion.** The server
 *   reports a failed or cancelled request as `COMPLETED` carrying an
 *   `error_type`, so a `200` is not the same thing as a success. Every path
 *   that reads a completion runs it through `toRouterError` and rejects with
 *   the typed {@link RouterError} subclass, which is what keeps a failed
 *   generation from being handed back as a result. A status this release has
 *   never heard of is treated as NOT yet terminal — the set grows on the
 *   server's release cycle, and guessing that an unknown state is finished
 *   would collect a result that does not exist yet.
 *
 * - **There is no event stream.** {@link RequestHandle.events} is the poll
 *   loop with its updates exposed, not SSE — the queue's streaming surfaces
 *   are not part of this release. Polls are paced by the server's own
 *   `Retry-After` when it names one and by an adaptive backoff when it does
 *   not.
 *
 * # Which exception hierarchy this raises
 *
 * The queued surface raises `routerErrors.*` ({@link RouterError} and its
 * subclasses), NOT the `ComfyError` family `models.run` maps its failures
 * into. That is a deliberate difference inside this SDK, and it is the Python
 * SDK's shape: the queue's failures are reported as an `error_type` in a `200`
 * body, where there is no HTTP status to classify and the bucket is the only
 * thing there is — so the class keyed by that bucket is the only honest
 * answer, and `catch (err) { if (err instanceof routerErrors.NotEnabled) ... }`
 * is the same branch whether the bucket arrived on a `403` header or inside a
 * completion. `models.run` keeps its own mapping unchanged; see `./models.ts`.
 */

import { clampTimerMs, MAX_TIMER_MS, withInactivityLimits } from "../low/dispatcher.js";
import { buildUserAgent } from "../low/index.js";
import { abortableSleep } from "./abortable-sleep.js";
import { backoffSchedule, newIdempotencyKey } from "./core.js";
import { requireCredentials, resolveBaseUrl } from "./credentials.js";
import { ComfyError, stamping } from "./exceptions.js";
import { fillRoute, parseModelId, parseRequestId } from "./modelRoutes.js";
import {
  type BuiltRunResult,
  CONTENT_TYPE_HEADER,
  CREDITS_USED_HEADER,
  decodeUtf8,
  DROPPED_PARAMS_HEADER,
  FALLBACK_PROVIDER_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  isJsonMediaType,
  isTooLarge,
  mediaTypeOf,
  parseCreditsUsed,
  parseDroppedParams,
  parseReplayed,
  readBodyWithin,
  resolveMaxBytes,
  type RunResult,
  UTF8_STRICT,
} from "./models.js";
import {
  ERROR_TYPE_HEADER,
  errorFromCompletion,
  parseRetryAfter,
  REQUEST_ID_HEADER,
  RouterError,
  toRouterError,
} from "./routerErrors.js";
import { isRetryableStatus, nextAttemptDelayMs, resolveRetry, type RetryOptions } from "./retry.js";

/**
 * The queue's one terminal status.
 *
 * Deliberately a single value rather than a set: the server does not express a
 * cancel or a failure as its own status, it expresses them as this status plus
 * an `error_type`. Adding a `"CANCELED"` here on the assumption it exists would
 * strand a caller whose request really did reach `COMPLETED`.
 */
export const COMPLETED = "COMPLETED";

/**
 * Ceiling, in milliseconds, on a server-named `Retry-After` between two polls.
 *
 * The header is honoured because the server knows its own pace, but it is a
 * hint and not a bound: taking it verbatim would let one `Retry-After: 86400`
 * park a caller for a day. A minute is long enough that a request told to wait
 * longer is still polled rarely, and short enough that nothing is parked.
 */
export const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Default deadline for one {@link Models.submit} call, in milliseconds.
 *
 * A minute rather than `DEFAULT_RUN_TIMEOUT_MS`'s ten, because nothing here
 * waits on a generation: the call returns as soon as the request is accepted,
 * so a deadline sized for a model run would only ever be a deadline for a
 * broken connection.
 */
export const DEFAULT_SUBMIT_TIMEOUT_MS = 60_000;

/**
 * Deadline, in milliseconds, for the best-effort cancel `subscribe` issues
 * after its own timeout or an abort.
 *
 * Short, and under {@link RetryOptions} of `false`, because it runs inside the
 * handling of a failure the caller is about to see: a cancel that rode the
 * call's full retry budget would hold that caller for the whole of it after
 * they had already stopped waiting.
 */
export const CANCEL_TIMEOUT_MS = 10_000;

/** Separate payload-download allowance for opted-in terminal recovery. */
const RECOVERY_RESULT_TIMEOUT_MS = 60_000;

/**
 * Floor, in milliseconds, on the per-request deadline derived from what is
 * left of a caller's own.
 *
 * A sub-second bound cannot complete a TLS handshake, so without the floor the
 * last poll before a deadline would be a certain transport failure rather than
 * an answer — and `timeoutMs: 0`, which is documented as "look once", would
 * make no readable request at all. The loop is still bounded: past the
 * deadline no FURTHER request is started, so a wait overruns by at most one
 * request of this length. Matches the Python SDK's `_MIN_HTTP_TIMEOUT`.
 *
 * {@link Models.estimate} is exempt: it is one call rather than a poll loop,
 * so its `timeoutMs` is enforced as given.
 */
export const MIN_REQUEST_TIMEOUT_MS = 1_000;

/**
 * The most a queue envelope — the status and cancel answers — is read to, in
 * bytes, by default.
 *
 * Those answers are small JSON documents, and the status read repeats on every
 * poll, so an unbounded read would let one misbehaving response buffer without
 * limit once per poll. An error envelope past it is truncated rather than
 * refused (see `readBodyWithin`), so the typed error survives. The same size
 * as `MIN_ERROR_BODY_BYTES` in `./models.ts`.
 *
 * The status read inside `get()` and `subscribe()` is the one a caller can
 * raise, by passing `maxBytes` explicitly: that read is what stands between
 * the caller and a generation already accepted and billed, and a completion's
 * failure payload rides on it, so it needs the same way out a result past the
 * cap has. See {@link statusEnvelopeBytes}.
 */
const MAX_ENVELOPE_BYTES = 1_048_576;

/**
 * The most submit's 2xx acceptance is read to, in bytes.
 *
 * Larger than {@link MAX_ENVELOPE_BYTES} because the acceptance is read once
 * rather than once per poll, and it is the only place the new request's
 * `request_id` comes from, so refusing one strands a generation the server
 * has already accepted. Bounded all the same: an unbounded read would let a
 * declared-huge or endlessly streamed 2xx buffer in full, and `timeoutMs:
 * null` leaves no clock to stop it. The refusal carries the call's
 * `Idempotency-Key` (see `submit`), which is the only value that correlates
 * it to the server-side record.
 */
const MAX_ACCEPTANCE_BYTES = 16_777_216;

/**
 * The limit a status poll reads to on behalf of `get()` or `subscribe()`.
 *
 * {@link MAX_ENVELOPE_BYTES} unless the caller passed `maxBytes` explicitly —
 * the default 64 MiB result cap is not a reason to read 64 MiB on every poll —
 * and then never below it: `null` lifts the bound, as it does on the result.
 */
function statusEnvelopeBytes(explicit: boolean, maxBytes: number | null): number | null {
  if (!explicit) return MAX_ENVELOPE_BYTES;
  return maxBytes === null ? null : Math.max(MAX_ENVELOPE_BYTES, maxBytes);
}

/**
 * Was `exc` raised for a 2xx envelope past the limit {@link readEnvelope} read it to?
 *
 * Tested on `details.maxEnvelopeBytes`, which only {@link readEnvelope} sets,
 * as `isTooLarge` tests `details.maxBytes`: the code alone also names every
 * `invalid_response` `decode` raises about a body it did read.
 */
function isEnvelopeTooLarge(exc: unknown): boolean {
  return (
    exc instanceof ComfyError &&
    exc.code === "invalid_response" &&
    exc.details !== null &&
    "maxEnvelopeBytes" in exc.details
  );
}

/**
 * Routes for the queued form of a model request — submit, poll, collect,
 * cancel. They extend the run route with a `requests` collection under the
 * same model-ID-addressed prefix, because a queued request is the same
 * operation on the same model, reached without holding the connection open.
 *
 * **These four are not in the vendored contract yet.** The queue operations
 * are authored upstream but held, and the one-way sync into
 * `spec/router-openapi.yaml` strips a held operation — so unlike
 * `RUN_ROUTE_TEMPLATE`, which `router-spec-contract.test.ts` pins against the
 * vendored file, these are hand-bound with nothing in the spec to pin them to.
 * What pins them meanwhile is their RELATION to the run route, asserted in
 * that same test: each is `RUN_ROUTE_TEMPLATE` plus a fixed suffix, so a sync
 * that moves the run route reddens these too. That test also fails the moment
 * the vendored spec DOES declare them, which is the signal to replace the
 * relation assertion with a comparison against the spec.
 *
 * They are spelled as literals rather than derived from `RUN_ROUTE_TEMPLATE`
 * on purpose. `./models.ts` imports THIS module (to assemble the frozen
 * `models` namespace), and this module imports values back from it — the
 * header names, the body reader and the media-type helpers the result read
 * shares with `run`. That cycle is safe for one reason only: every one of
 * those imports is read inside a function that runs after both modules have
 * finished evaluating, never at this module's top level. A top-level read
 * (a `const` initialised from `RUN_ROUTE_TEMPLATE`, say) would be a TDZ
 * `ReferenceError` under one import order and fine under the other. So the
 * run path is spelled here rather than read, and `RUN_ROUTE_TEMPLATE` cannot
 * move out of `./models.ts` because `scripts/router-route-contract.mjs` reads
 * it out of that file's source text; the test is what keeps the two
 * spellings honest. Keep every import from `./models.js` out of top-level
 * initialisers.
 */
export const MODEL_REQUESTS_ROUTE_TEMPLATE = "/v2/models/{provider}/{model}/requests";
/** One queued request — the route its RESULT is collected from. */
export const MODEL_REQUEST_ROUTE_TEMPLATE = "/v2/models/{provider}/{model}/requests/{request_id}";
/** The authoritative status read for one queued request. */
export const MODEL_REQUEST_STATUS_ROUTE_TEMPLATE =
  "/v2/models/{provider}/{model}/requests/{request_id}/status";
/** The cancel request for one queued request. Sent as `PUT`. */
export const MODEL_REQUEST_CANCEL_ROUTE_TEMPLATE =
  "/v2/models/{provider}/{model}/requests/{request_id}/cancel";

/**
 * One observation of a queued request's place in the queue.
 *
 * What {@link RequestHandle.status} resolves to, what
 * {@link RequestHandle.events} yields, and what `subscribe`'s `onQueueUpdate`
 * callback is handed.
 */
export interface QueueUpdate {
  /**
   * The request id this update is about — the same id `comfy.models.handle`
   * rebuilds from. It is the id the call was ADDRESSED by, never the body's
   * own copy: that one is server-controlled and unvalidated, and an update
   * that named a different request from the one it was asked about would be
   * wrong in exactly the place a caller pastes into a support ticket.
   */
  requestId: string;
  /**
   * The server's status for the request, verbatim — `"IN_QUEUE"`,
   * `"IN_PROGRESS"`, `"COMPLETED"`, or whatever a newer server sends.
   *
   * An OPEN string, not a union: a status added server side has to reach the
   * caller as itself rather than as a decoding failure. Compare it against
   * {@link COMPLETED}, or read {@link completed}. `""` only when the response
   * named none at all, which a `204` answer to a cancel legitimately does.
   */
  status: string;
  /** Whether the request has reached the queue's one terminal status. */
  completed: boolean;
  /**
   * Position in the queue when the server reported one, else `null`. It is
   * the server's number, never computed here.
   */
  queuePosition: number | null;
  /**
   * The failure bucket a completion carries, when it carries one. Present here
   * as DATA; the raising is done by the methods that collect a result
   * ({@link RequestHandle.get} and `subscribe`), so that a caller who is only
   * looking can look.
   */
  errorType: string | null;
  /**
   * Milliseconds the server asked the caller to wait before polling again,
   * from `Retry-After` (which names seconds). `null` when it named no pace, in
   * which case the adaptive backoff decides. Reported UNCAPPED — the
   * {@link MAX_RETRY_AFTER_MS} ceiling is applied to what is slept on, not to
   * what the server is reported as having said.
   */
  retryAfterMs: number | null;
  /**
   * The decoded response body, unmodified — the escape hatch for a field this
   * interface does not model yet.
   */
  raw: Record<string, unknown>;
}

/**
 * What Comfy quoted for a queued request when it admitted it — the submit
 * response's `estimate` object, read into camelCase.
 *
 * Priced before dispatch in US dollars, at Comfy's standard list price — or,
 * for a model billed the cost its vendor reports, from the vendor's published
 * price list. It is a QUOTE, not the charge, in three ways:
 *
 * - it is not a price lock: the run is charged at the rates in force when it
 *   is rated, which can differ from those in force at {@link pricingAsOf};
 * - it does not reflect contract rates: a workspace with negotiated pricing is
 *   quoted the list price and charged its contract rate, so `exact` means
 *   exact at list price, not that workspace's charge;
 * - a vendor-reported model is billed the amount the vendor reports after the
 *   run, never the quoted figure verbatim.
 *
 * Read {@link source} first; it says which of the figures exist:
 *
 * - `exact` carries {@link amount} (and {@link amountCents}, {@link credits});
 * - `free` carries an {@link amount} of `"0"` — the rate card prices the
 *   request at zero;
 * - `estimated` carries {@link minAmount} and {@link maxAmount} and no amount;
 * - `unknown` carries no figure, and a {@link reason}.
 *
 * An absent amount never means free.
 */
export interface CostEstimate {
  /**
   * `"exact"`, `"estimated"`, `"free"` or `"unknown"`, verbatim — or whatever
   * a newer server sends. An OPEN string, like {@link QueueUpdate.status}: a
   * source added server side reaches the caller as itself. Branch on
   * {@link isExact} / {@link isEstimated} / {@link isFree} /
   * {@link isUnknown} rather than on
   * this, so an unrecognised value lands in `isUnknown` as the contract says
   * it must.
   */
  source: string;
  /** `source` is `"exact"`: {@link amount} is the figure. */
  isExact: boolean;
  /** `source` is `"estimated"`: the figure is the {@link minAmount}–{@link maxAmount} range. */
  isEstimated: boolean;
  /**
   * `source` is `"free"`: the rate card prices this request at zero, and
   * {@link amount} is `"0"`. The only case in which a quote says free.
   */
  isFree: boolean;
  /**
   * `source` is `"unknown"` OR a value this release does not recognise — no
   * figure can be relied on. Not a statement that the run is free.
   */
  isUnknown: boolean;
  /** Always `"USD"` today. */
  currency: string;
  /** The provider leg this quote is for — on a queued submit, the leg that will run. */
  provider: string;
  /** The `{provider}/{model}` id the quote prices. */
  model: string;
  /**
   * When the rate card this quote was priced from was fetched, as the
   * server's own ISO-8601 string (not parsed into a `Date`).
   */
  pricingAsOf: string;
  /**
   * Dollars as a decimal STRING (`"0.04"`), present on an exact quote, and
   * `"0"` on a free one. A
   * string on purpose: it is exact to eight decimals on the wire, and a
   * `number` would round it. `null` when the server sent none.
   */
  amount: string | null;
  /** Lower bound in dollars as a decimal string, on an estimated quote, else `null`. */
  minAmount: string | null;
  /** Upper bound in dollars as a decimal string, on an estimated quote, else `null`. */
  maxAmount: string | null;
  /** {@link amount} in US cents, unrounded, for arithmetic; `null` when absent. */
  amountCents: number | null;
  /** {@link minAmount} in US cents; `null` when absent. */
  minAmountCents: number | null;
  /** {@link maxAmount} in US cents; `null` when absent. */
  maxAmountCents: number | null;
  /** {@link amount} in Comfy credits, rounded to 2 decimals; `null` when absent. */
  credits: number | null;
  /**
   * Why there is no figure, on an unknown quote, verbatim; `null` when absent:
   *
   * - `"not_quotable"` — the call cannot be priced before it runs;
   * - `"unpriced_model"` — the rate card does not price this request;
   * - `"byok"` — the run uses your own provider key, so Comfy bills nothing
   *   for it;
   * - `"pricing_unavailable"` — the rate card could not be read when the
   *   request was admitted; transient, and the run is still charged as usual.
   *
   * The contract reads any other value as `"not_quotable"`, so branch on the
   * three specific values and treat everything else as `"not_quotable"`.
   */
  reason: string | null;
  /**
   * Non-blocking notes about how this request's inputs combine — a setting
   * conflict, an input folded into another — that never change the response
   * status and never repeat a value the request sent. `null` when the
   * response named none, which is the common case: Router omits this array
   * both when there is nothing to say and when the check itself is off, so
   * absence is not a statement that the inputs are free of notes. Also `null`
   * when what was sent is not an array: a note is advisory, so an unreadable
   * one never costs the caller the price. An entry missing its `code`, `field`
   * or `message` is left out; {@link raw} still has everything as sent.
   *
   * The vendored contract this SDK is checked against does not declare
   * `warnings` yet; `router-spec-contract.test.ts` checks this shape against
   * it once it does.
   *
   * Only {@link Models.estimate}'s own response sets this today: Router
   * carries `warnings` inside the quote itself there, while
   * a queued {@link Models.submit} admission reports warnings as a sibling of
   * its `estimate` object rather than inside it, so a submit's quote (read
   * through this same parser) never populates this field — read
   * `handle.get()`'s own disclosure for that surface once it carries one.
   *
   * Every quote this SDK returns sets it, to the notes or to `null`. It is
   * optional only so a `CostEstimate` built by hand (a test double, an
   * adapter) from before the field existed still compiles.
   */
  warnings?: readonly RouterWarning[] | null;
  /**
   * The decoded `estimate` object, unmodified — the escape hatch for a field
   * this interface does not model yet. A frozen copy, not the response body
   * itself; its `warnings` array and each record in it are frozen copies too.
   * Anything nested deeper, which the contract does not declare, is as decoded.
   */
  raw: Readonly<Record<string, unknown>>;
}

/**
 * One non-blocking note about a request that was accepted — Router's
 * `RouterWarning`. It never changes the response status and
 * never repeats a value the request sent.
 */
export interface RouterWarning {
  /**
   * A stable reason code (`setting_conflict`, `inputs_conflict`,
   * `too_few_items`, ...), verbatim. An open string: new codes can be added
   * server side, so treat one this release does not recognise as a generic
   * warning rather than refusing it.
   */
  readonly code: string;
  /** The request field this note is about, as a path such as `body.duration`. */
  readonly field: string;
  /** Human-readable explanation. Do not parse it. */
  readonly message: string;
}

/** Options accepted by {@link Models.submit}. */
export interface SubmitOptions {
  /**
   * Abort the submit. Composed with the deadline below, so whichever fires
   * first wins, and honoured between attempts as well as during one.
   */
  signal?: AbortSignal;
  /**
   * Deadline in milliseconds for the SUBMIT call, retries included. Omit for
   * {@link DEFAULT_SUBMIT_TIMEOUT_MS}; pass `null` to disable it. It does not
   * bound the generation — nothing about this call waits for one.
   */
  timeoutMs?: number | null;
  /**
   * `Idempotency-Key` for this submit. One is minted per CALL when omitted,
   * which is what makes two deliberate submits of the same input two requests
   * rather than one deduplicated request, while every retry inside this one
   * call reuses the one key and so replays the original rather than queueing a
   * second generation.
   *
   * Supply your own for the case that earns it: a lost response, where the
   * request may have been accepted and its id lost with the reply, and
   * resending under the same key is the only way back to it.
   */
  idempotencyKey?: string;
  /** Retry policy for the submit call. See `./retry.ts`; `false` for one attempt. */
  retry?: RetryOptions | false;
}

/** Options accepted by {@link RequestHandle.events}, and the base of {@link GetOptions}. */
export interface WaitOptions {
  /**
   * Abort the wait. Bounds the poll requests, their retries, the pauses
   * between them and the result fetch — not only the pauses. Rejects with the
   * caller's own abort reason, untouched.
   */
  signal?: AbortSignal;
  /**
   * Client-side bound in milliseconds on the WHOLE wait: every poll, every
   * retry of one, every pause between them, and the result fetch. `null` (the
   * default) waits until the server says the request is done.
   *
   * The first poll is always made, so `timeoutMs: 0` reads "look once". Past
   * the bound no further poll is started, and the last one in flight is held
   * to what is left of it, so the wait overruns by at most one such request.
   * Exceeding it rejects and leaves the request RUNNING — the queue is the
   * server's, and a local clock running out says nothing about it. Cancelling
   * on the way out is `subscribe`'s behaviour, deliberately not this one's.
   */
  timeoutMs?: number | null;
  /** Retry policy for each individual poll and for the result fetch. */
  retry?: RetryOptions | false;
}

/**
 * Options accepted by {@link RequestHandle.get}: the wait, plus the one knob
 * only the result fetch has. Not on {@link WaitOptions}, because `events`
 * fetches no result and a cap it silently ignored would read as enforced.
 */
export interface GetOptions extends WaitOptions {
  /**
   * Largest result body the collecting fetch will buffer, in bytes. Omit for
   * `DEFAULT_MAX_RESPONSE_BYTES` (64 MiB); pass `null` to disable the
   * cap. The same knob, and the same semantics, as `RunOptions.maxBytes` on
   * `comfy.models.run`: a result past it rejects with `response_too_large`
   * during ordinary collection; opted-in terminal recovery returns its handle instead.
   * (carrying `maxBytes`, and the queued request's id as `queuedRequestId`,
   * on `details`) and is not retried. The request stays collectable, so a
   * later call with a larger cap can still fetch it.
   *
   * It caps decoded bytes held, not time or bytes on the wire: a compressed
   * body that decodes to nothing never reaches it. Unlike `run`, this wait has
   * no deadline by default, so set `timeoutMs` or `signal` to bound that too.
   *
   * Passed explicitly, it also raises the 1 MiB limit each status poll reads
   * to (never lowers it; `null` lifts it), so a request whose status answer
   * is past that limit can still be collected.
   */
  maxBytes?: number | null;
}

/** Options accepted by {@link Models.subscribe}. */
export interface SubscribeOptions extends SubmitOptions {
  /**
   * Called with a {@link QueueUpdate} each time the queue moves — the first
   * observation, every change of status or queue position, and the completion.
   *
   * It is awaited if it returns a promise, so an `async` callback finishes
   * before the next poll. An exception it raises (or rejects with) propagates
   * and abandons the wait; the request keeps running server side, and NO
   * cancel is issued, because a bug in a progress renderer is not a reason to
   * throw away a generation that is already paid for.
   */
  onQueueUpdate?: (update: QueueUpdate) => void | Promise<void>;
  /**
   * Client-side bound in milliseconds on the whole call — the submit, then
   * every poll, retry and pause, and the result fetch. `null` (the default)
   * waits until the server says the request is done.
   *
   * When the wait expires, the SDK makes one bounded cancellation attempt.
   * The default timeout exposes the original ID in `details.queuedRequestId`.
   * Set `detachOnTimeout: true` to receive its handle when Router refuses
   * cancellation after dispatch. A verified terminal refusal also allows one
   * status read (10s) and result download (60s), then detaches if recovery fails.
   * Other cancellation errors still reject with the original timeout and ID.
   * Cancelling the calling task still rejects.
   */
  timeoutMs?: number | null;
  detachOnTimeout?: false;
  /**
   * Largest result body the collecting fetch will buffer, in bytes. Omit for
   * `DEFAULT_MAX_RESPONSE_BYTES` (64 MiB); pass `null` to disable the
   * cap. The same knob, and the same semantics, as `RunOptions.maxBytes` on
   * `comfy.models.run`: a result past it rejects with `response_too_large`
   * (carrying `maxBytes`, and the queued request's id as `queuedRequestId`,
   * on `details`) and is not retried. The request stays collectable, but this
   * call returns no handle, so collect it with
   * `comfy.models.handle(model, err.details?.queuedRequestId as string)
   * .get({ maxBytes })` and a larger cap. It is NOT cancelled: the generation is already paid for.
   *
   * As on {@link GetOptions.maxBytes}, it bounds neither time nor bytes on the
   * wire, and there is no default deadline: use `timeoutMs` or `signal`. And
   * as there, an explicit value also raises the status polls' 1 MiB limit.
   */
  maxBytes?: number | null;
}

/** Options for collecting a detached handle after a refused cancellation. */
export type DetachingSubscribeOptions = Omit<SubscribeOptions, "detachOnTimeout"> & {
  detachOnTimeout: true;
};

// -- wire reading ------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `Retry-After` as a positive whole number of milliseconds, or `null`.
 *
 * Delta-seconds only: the HTTP-date form the RFC also permits is treated as
 * absent rather than parsed, matching the Python SDK so one header has one
 * reading across the two. A non-positive or unparseable value names no pace
 * and is dropped — honouring a zero would turn a server that keeps answering
 * it into a zero-delay poll loop. */
function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get("Retry-After");
  if (raw === null) return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds * 1_000;
}

/** A body field as a non-empty, trimmed string, or `null`. */
function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** A Router dollar figure: `"0.04"`, `"12"` — digits, an optional fraction, nothing else. */
const DOLLARS = /^\d+(?:\.\d+)?$/;

/**
 * Parse one `RouterWarning` entry, keeping it only if all three required
 * fields are present, non-blank strings — the same rule {@link parseDetailEntry}
 * in `./routerErrors.ts` applies to a validation failure: a warning with no
 * `message` is worse than no warning at all. A malformed entry is DROPPED
 * rather than failing the whole `warnings` array, since the array itself is
 * advisory and one bad entry should not cost a caller every other note.
 */
function parseWarningEntry(raw: unknown): RouterWarning | null {
  if (!isRecord(raw)) return null;
  const code = text(raw.code);
  const field = text(raw.field);
  const message = text(raw.message);
  if (code === null || field === null || message === null) return null;
  return Object.freeze({ code, field, message });
}

/** A frozen shallow copy of a record; anything else is returned as it is. */
function frozenRecord(value: unknown): unknown {
  return isRecord(value) ? Object.freeze({ ...value }) : value;
}

/**
 * Compare two {@link DOLLARS} figures exactly: negative, zero or positive as
 * `a` is below, equal to or above `b`. On the digits, not through `Number`,
 * which would round two figures that differ past its precision into equal.
 */
function compareDollars(a: string, b: string): number {
  const split = (figure: string): [string, string] => {
    const [whole = "", fraction = ""] = figure.split(".");
    // An index scan, not `/0+$/`: an unanchored trailing strip backtracks
    // quadratically on a long run of zeros, and the figure is server-sent.
    let end = fraction.length;
    while (end > 0 && fraction[end - 1] === "0") end--;
    return [whole.replace(/^0+/, ""), fraction.slice(0, end)];
  };
  const [aWhole, aFraction] = split(a);
  const [bWhole, bFraction] = split(b);
  if (aWhole.length !== bWhole.length) return aWhole.length - bWhole.length;
  if (aWhole !== bWhole) return aWhole < bWhole ? -1 : 1;
  const width = Math.max(aFraction.length, bFraction.length);
  const aPadded = aFraction.padEnd(width, "0");
  const bPadded = bFraction.padEnd(width, "0");
  return aPadded === bPadded ? 0 : aPadded < bPadded ? -1 : 1;
}

/** The decimals Router rounds a dollar figure to before dropping trailing zeros. */
const ROUTER_DOLLAR_DECIMALS = 8;

/**
 * Whether a cents figure restates a {@link DOLLARS} figure. The cents are
 * unrounded while Router rounds the dollar string to
 * {@link ROUTER_DOLLAR_DECIMALS} decimals and then drops trailing zeros, so
 * they may differ by up to one unit at that eighth decimal — a sub-cent charge
 * below it is rounded up rather than rendered as "0" — plus a `number`'s own
 * rounding. The tolerance is that fixed precision, not the digits written: a
 * `"1"` is `1.00000000` with its zeros dropped, not a figure rounded to the
 * dollar. Anything further apart is two different figures.
 */
function centsRestate(dollars: string, cents: number): boolean {
  const expected = Number(dollars) * 100;
  const slack = 100 * 10 ** -ROUTER_DOLLAR_DECIMALS + Math.abs(expected) * Number.EPSILON * 4;
  return Math.abs(cents - expected) <= slack;
}

function invalidResponse(
  message: string,
  requestId: string | null,
  httpStatus?: number,
  cause?: unknown,
  details: Record<string, unknown> | null = null,
) {
  return new ComfyError(message, {
    code: "invalid_response",
    httpStatus,
    requestId,
    // Spread only when given: `ComfyError` tests `"cause" in options`, and an
    // own `cause: undefined` on every other `invalid_response` reads as one.
    ...(cause === undefined ? {} : { cause }),
    details,
  });
}

/**
 * Build a {@link QueueUpdate} from one response.
 *
 * `requireStatus` is set by the authoritative status read, where a body naming
 * no status is not a state to poll again but a response this SDK cannot act
 * on — treating it as "not yet terminal" would poll a `200 {}` forever. It
 * stays off for the cancel, whose `204` legitimately names none.
 */
function updateFrom(
  body: unknown,
  response: QueueResponse,
  requestId: string,
  requireStatus: boolean,
): QueueUpdate {
  const httpRequestId = response.headers.get(REQUEST_ID_HEADER);
  if (!isRecord(body)) {
    throw invalidResponse(
      "the queue answered with a body that is not a JSON object, so the request's state " +
        "cannot be read from it",
      httpRequestId,
      response.status,
    );
  }
  const status = typeof body.status === "string" ? body.status : "";
  if (requireStatus && status.trim() === "") {
    throw invalidResponse(
      "the status read answered without naming a status, so the request's state is unknown",
      httpRequestId,
      response.status,
    );
  }
  const position = body.queue_position;
  return {
    requestId,
    status,
    completed: status === COMPLETED,
    queuePosition: typeof position === "number" && Number.isInteger(position) ? position : null,
    errorType: text(body.error_type),
    retryAfterMs: retryAfterMs(response.headers),
    raw: body,
  };
}

/**
 * The request id a submit response names, or a {@link ComfyError}.
 *
 * A submit whose response carries no usable id is unusable in the specific way
 * that matters here: the work may well have been accepted and billed, and the
 * caller has been left with no way to reach it. That is a failure of the call,
 * so it rejects rather than being papered over with a placeholder id that
 * would 404 on the first poll.
 */
function requestIdOf(body: unknown, response: QueueResponse): string {
  const httpRequestId = response.headers.get(REQUEST_ID_HEADER);
  if (!isRecord(body)) {
    throw invalidResponse(
      "the queue accepted the request but answered with a body that is not a JSON object, " +
        "so no request_id could be read from it",
      httpRequestId,
      response.status,
    );
  }
  const raw = body.request_id;
  if (typeof raw !== "string" || raw === "") {
    throw invalidResponse(
      "the queue accepted the request but its response named no request_id, so the request " +
        "cannot be polled, collected or cancelled",
      httpRequestId,
      response.status,
    );
  }
  try {
    // The id becomes a path segment on every later call, so it is held to the
    // same rule a caller-supplied one is. Failing here rather than on the
    // first poll keeps the failure next to the response that caused it — and
    // next to the `Idempotency-Key` that can recover the request.
    return parseRequestId(raw, "the request_id the queue named");
  } catch (exc) {
    throw invalidResponse(
      `the queue named a request_id that cannot address a route: ${String(exc)}`,
      httpRequestId,
      response.status,
    );
  }
}

/**
 * Read a Router cost estimate object into a {@link CostEstimate}, or `null`.
 *
 * Lenient by design, and it NEVER throws: it is read off a submit the server
 * has already accepted, so a quote this SDK cannot read must not turn a
 * queued (and possibly billed) request into a failed call that lost its
 * handle. Any malformed shape — not an object, a required field missing or
 * not a non-empty string, an optional field present with the wrong type, a
 * dollar figure that is not a decimal numeral, a negative cents or credits
 * figure, a cents figure that does not restate the dollar figure beside it,
 * an `exact` quote with no `amount`, an `estimated` one missing a bound or
 * whose lower bound (in dollars or in cents) is above its upper one — reads
 * as `null`, "no quote available", rather than as a partial quote whose
 * missing figure a caller could mistake for zero.
 */
export function costEstimateOf(value: unknown): CostEstimate | null {
  if (!isRecord(value)) return null;
  // Verbatim, NOT through `text()`: trimming would read `" exact "` as a
  // trusted exact quote, where the contract says an unrecognised spelling is
  // `unknown`.
  const source =
    typeof value.source === "string" && value.source.trim() !== "" ? value.source : null;
  const currency = text(value.currency);
  const provider = text(value.provider);
  const model = text(value.model);
  const pricingAsOf = text(value.pricing_as_of);
  if (
    source === null ||
    currency === null ||
    provider === null ||
    model === null ||
    pricingAsOf === null
  ) {
    return null;
  }
  // `undefined` marks a field present with the wrong type; one of those makes
  // the whole object malformed.
  const optionalText = (field: unknown): string | null | undefined =>
    field === undefined || field === null ? null : typeof field === "string" ? field : undefined;
  // A cost is never negative: `DOLLARS` refuses a sign, so the cents and
  // credits figures restating it must not carry one either.
  const optionalNumber = (field: unknown): number | null | undefined =>
    field === undefined || field === null
      ? null
      : typeof field === "number" && Number.isFinite(field) && field >= 0
        ? field
        : undefined;
  // The contract's dollar string: a plain decimal, no sign and no exponent. An
  // empty or non-numeric one would print as a bare `$`, or as `0` through
  // `Number("")`.
  const optionalDollars = (field: unknown): string | null | undefined => {
    const read = optionalText(field);
    return typeof read === "string" && !DOLLARS.test(read) ? undefined : read;
  };
  const amount = optionalDollars(value.amount);
  const minAmount = optionalDollars(value.min_amount);
  const maxAmount = optionalDollars(value.max_amount);
  const reason = optionalText(value.reason);
  const amountCents = optionalNumber(value.amount_cents);
  const minAmountCents = optionalNumber(value.min_amount_cents);
  const maxAmountCents = optionalNumber(value.max_amount_cents);
  const credits = optionalNumber(value.credits);
  // Unlike the figures above, an unreadable `warnings` never makes the quote
  // malformed: it is advisory, so losing it must not lose the price. A value
  // that is not an array reads as `null`, and a malformed ENTRY is dropped
  // (see `parseWarningEntry`); `raw` keeps both as sent.
  const warnings: readonly RouterWarning[] | null = Array.isArray(value.warnings)
    ? Object.freeze(
        value.warnings.map(parseWarningEntry).filter((w): w is RouterWarning => w !== null),
      )
    : null;
  if (
    amount === undefined ||
    minAmount === undefined ||
    maxAmount === undefined ||
    reason === undefined ||
    amountCents === undefined ||
    minAmountCents === undefined ||
    maxAmountCents === undefined ||
    credits === undefined
  ) {
    return null;
  }
  // Each cents figure is its dollar figure again, for arithmetic. Ordering
  // the two pairs separately is not enough: a quote whose cents describe a
  // different figure from its dollars would hand a budget check the wrong one.
  if (
    (amount !== null && amountCents !== null && !centsRestate(amount, amountCents)) ||
    (minAmount !== null && minAmountCents !== null && !centsRestate(minAmount, minAmountCents)) ||
    (maxAmount !== null && maxAmountCents !== null && !centsRestate(maxAmount, maxAmountCents))
  ) {
    return null;
  }
  const isExact = source === "exact";
  const isEstimated = source === "estimated";
  const isFree = source === "free";
  // The figure the source promises must be there: an `exact` quote without its
  // `amount`, or a range missing a bound, is the partial quote rejected above.
  if (isExact && amount === null) return null;
  // A `free` quote's amount is the contract's "0"; one carrying a charge is a
  // contradiction, and reading it as free would under-report a real cost.
  // The cents and credits figures are checked too, so a quote whose dollar
  // string says "0" while its cents say otherwise is not booked as free.
  if (
    isFree &&
    (amount === null ||
      Number(amount) !== 0 ||
      (amountCents !== null && amountCents !== 0) ||
      (credits !== null && credits !== 0))
  ) {
    return null;
  }
  if (isEstimated && (minAmount === null || maxAmount === null)) return null;
  // A reversed range is a quote nobody can act on: neither bound can be
  // trusted as the floor or the ceiling. The cents bounds are checked too,
  // since they are the pair a caller does arithmetic on.
  if (
    isEstimated &&
    ((minAmount !== null && maxAmount !== null && compareDollars(minAmount, maxAmount) > 0) ||
      (minAmountCents !== null && maxAmountCents !== null && minAmountCents > maxAmountCents))
  ) {
    return null;
  }
  return Object.freeze({
    source,
    isExact,
    isEstimated,
    isFree,
    // The contract: "read any other value as `unknown`".
    isUnknown: !isExact && !isEstimated && !isFree,
    currency,
    provider,
    model,
    pricingAsOf,
    amount,
    minAmount,
    maxAmount,
    amountCents,
    minAmountCents,
    maxAmountCents,
    credits,
    reason,
    warnings,
    // A copy, so freezing it does not freeze the caller's decoded body and
    // nothing holding the estimate can change what it reports. `warnings` is
    // the one declared field that is not a scalar, so its array and records
    // are copied and frozen too; an entry `warnings` above dropped as
    // malformed is still here as the server sent it.
    raw: Object.freeze(
      "warnings" in value
        ? {
            ...value,
            warnings: Array.isArray(value.warnings)
              ? Object.freeze(value.warnings.map(frozenRecord))
              : frozenRecord(value.warnings),
          }
        : { ...value },
    ),
  });
}

/**
 * The quote a submit response carries, or `null`.
 *
 * `null` on an idempotent replay even if the body somehow carried one: the
 * server does not store the original quote, so whatever a replayed body held
 * is not the quote the request was admitted under.
 */
function submitEstimateOf(body: unknown, response: QueueResponse): CostEstimate | null {
  if (parseReplayed(response.headers.get(IDEMPOTENT_REPLAYED_HEADER))) return null;
  return isRecord(body) ? costEstimateOf(body.estimate) : null;
}

/**
 * Throw the typed router exception a COMPLETED request reports, if it reports
 * one.
 *
 * The gate behind "a `200` with an error payload is never returned as
 * success". It runs on the terminal status read AND on the collected result,
 * because either can be the response that carries the `error_type`, and
 * checking only one leaves the other handing a failure back as data.
 *
 * `envelopeOnly` is for the result route, and it is a deliberate narrowing
 * rather than caution. That route's body is the PROVIDER'S OWN payload,
 * forwarded verbatim — a partner model is free to have a field called
 * `error_type` in its native output, and turning one of those into a rejection
 * would fail a generation that succeeded. So on that body an `error_type` only
 * counts when it arrives inside the queue's own envelope, which is what a
 * `COMPLETED` status alongside it identifies. The status read has no such
 * ambiguity and is checked unconditionally, so the failure the server reports
 * where it is authoritative is never the one that gets missed.
 */
function raiseForCompletion(body: unknown, requestId: string, envelopeOnly = false): void {
  // A partner's native output is whatever JSON document the partner answers
  // with — an array or a bare value is a result, not an envelope, and there is
  // nothing in it the queue could have reported.
  if (!isRecord(body)) return;
  if (envelopeOnly && body.status !== COMPLETED) return;
  const error = errorFromCompletion(body, requestId);
  if (error !== null) throw error;
}

/** Whether `current` is worth reporting given `previous`.
 *
 * The first observation always is. After that, only a change in the two fields
 * a caller renders — the status and the queue position — counts, so a progress
 * bar is not redrawn once a second for a request that has not moved. */
function changed(previous: QueueUpdate | null, current: QueueUpdate): boolean {
  if (previous === null) return true;
  return previous.status !== current.status || previous.queuePosition !== current.queuePosition;
}

/**
 * Milliseconds to wait before the next poll.
 *
 * A pace the server named beats the schedule guessed here — that is the whole
 * point of `Retry-After` — and the adaptive backoff carries the interval when
 * it named none. The backoff is advanced either way, so the schedule does not
 * restart from its floor the moment the server stops naming a pace. The named
 * pace is capped at {@link MAX_RETRY_AFTER_MS}: a hint, honoured, but not a
 * bound a single header can park the caller behind.
 */
function pace(update: QueueUpdate, backoff: Generator<number, never, void>): number {
  return nextPollDelayMs(update.retryAfterMs, backoff.next().value);
}

/**
 * The pacing decision itself, with the clock and the schedule taken out of it:
 * `retryAfterMs` is what the server named (`null` when it named nothing) and
 * `scheduledMs` is what the adaptive backoff would have chosen.
 *
 * Exported because the cap is the part worth asserting directly — proving that
 * a `Retry-After: 86400` is slept on as a minute needs either this or a test
 * that actually waits a day.
 */
export function nextPollDelayMs(retryAfterMs: number | null, scheduledMs: number): number {
  if (retryAfterMs === null) return scheduledMs;
  return Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
}

// -- HTTP --------------------------------------------------------------------

interface QueueResponse {
  status: number;
  headers: Headers;
  /**
   * The body as text. For a call that read {@link QueueCall.bytes} this is a
   * lossy UTF-8 decode of {@link body} on a non-2xx only — there for the error
   * envelope — and `""` otherwise, so a binary result is not decoded for nothing.
   */
  text: string;
  /** The raw body, set only for a call that asked for {@link QueueCall.bytes}. */
  body?: Uint8Array;
}

interface QueueCall {
  method: "GET" | "POST" | "PUT";
  url: string;
  body?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** What is left of the caller's deadline, or `null` for none. */
  budgetMs: number | null;
  /**
   * Hold each request to exactly what is left of {@link budgetMs}, without the
   * {@link MIN_REQUEST_TIMEOUT_MS} floor. For a call that is not a step of a
   * poll loop, whose `timeoutMs` is documented as its whole deadline.
   *
   * Without the floor a late retry could start with too little left to be
   * answered, and its timeout would replace the failure the server gave. So a
   * retry is scheduled only if it would leave {@link MIN_REQUEST_TIMEOUT_MS},
   * and a deadline already spent is raised without sending anything.
   */
  exactDeadline?: boolean;
  retry: RetryOptions | false;
  /** Names the call in a deadline message: `submit`, `status`, ... */
  what: string;
  /**
   * Wait out a `503`'s own `Retry-After` before asking again, instead of the
   * jittered backoff, and raise the `503` when that wait does not fit the
   * budget. For the routes whose contract paces a capacity refusal.
   */
  paced503?: boolean;
  /** The `Accept` header; `application/json` when unset. */
  accept?: string;
  /**
   * Read the body as bytes within `maxBytes`, rather than as text — for the
   * result call, whose 200 may be the partner's own media type. `subject`
   * names the call in a cap-breach message, and `details` is merged into that
   * error's `details`.
   */
  bytes?: { maxBytes: number | null; subject: string; details?: Record<string, unknown> };
  /**
   * For an envelope read (`bytes` unset): merged into the `details` of the
   * error a 2xx past its limit, or a deadline, raises, so a `subscribe`
   * caller, who holds no handle, can still find the request.
   */
  envelopeDetails?: Record<string, unknown>;
  /**
   * For an envelope read: the most a 2xx is read to. Omit for
   * {@link MAX_ENVELOPE_BYTES}; `null` lifts it, which only a caller's own
   * `maxBytes: null` reaches (see {@link statusEnvelopeBytes}).
   */
  envelopeBytes?: number | null;
  /** For an envelope read: how a caller raises {@link envelopeBytes}, if one can. */
  envelopeHint?: string;
}

/** How an error message names this call. `estimate` queues nothing. */
function callName(call: QueueCall): string {
  return call.what === "estimate"
    ? "the models.estimate call"
    : `the model queue's ${call.what} call`;
}

/** The deadline error for this call, with the caller's identifiers when it has any. */
function deadlineError(call: QueueCall, cause?: unknown): ComfyError {
  return new ComfyError(`${callName(call)} exceeded the deadline left for it`, {
    code: "request_timeout",
    // Spread only when given, as in `invalidResponse`.
    ...(cause === undefined ? {} : { cause }),
    idempotencyKey: call.idempotencyKey ?? null,
    details: call.bytes?.details ?? call.envelopeDetails ?? null,
  });
}

/**
 * Compose the caller's signal with what is left of this call's budget.
 * `undefined` means "no deadline and no caller signal", which is the only case
 * where the request runs unbounded.
 */
function composeSignal(
  callerSignal: AbortSignal | undefined,
  remainingMs: number | null,
): AbortSignal | undefined {
  if (remainingMs === null) return callerSignal;
  // Clamped, not just floored at 0: past ~25 days `AbortSignal.timeout`
  // schedules a delay `setTimeout` folds to 1 ms, aborting at once.
  const timeoutSignal = AbortSignal.timeout(clampTimerMs(remainingMs));
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

/**
 * Did `signal` abort because a deadline elapsed, rather than because the
 * caller aborted it?
 *
 * A caller's abort is theirs and is re-thrown untouched — swallowing it into
 * an SDK error would make `AbortController` behave differently here than
 * everywhere else in the language.
 */
function isTimeout(exc: unknown, callerSignal: AbortSignal | undefined): boolean {
  if (callerSignal?.aborted) return false;
  return exc instanceof Error && exc.name === "TimeoutError";
}

/**
 * Send one queue call, retrying transport failures and retryable statuses
 * inside the budget it was given.
 *
 * The budget covers the whole call — the request, its retries and the pauses
 * between them — which is what makes a caller's `timeoutMs` a bound on the
 * poll loop and not only on the pauses in it.
 */
async function send(call: QueueCall): Promise<QueueResponse> {
  const credentials = requireCredentials();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credentials}`,
    Accept: call.accept ?? "application/json",
    "User-Agent": buildUserAgent(),
  };
  if (call.body !== undefined) headers["Content-Type"] = "application/json";
  if (call.idempotencyKey !== undefined) headers["Idempotency-Key"] = call.idempotencyKey;

  const retry = resolveRetry(call.retry);
  const startedAt = Date.now();
  const deadlineAt = call.budgetMs === null ? null : startedAt + call.budgetMs;
  const clock = () => ({
    elapsedMs: Date.now() - startedAt,
    remainingMs: deadlineAt === null ? null : deadlineAt - Date.now(),
  });
  // The clock a RETRY is scheduled against: for an exact deadline, short of the
  // least a request can be answered in. See QueueCall.exactDeadline.
  const retryClock = () => {
    const now = clock();
    return call.exactDeadline === true && now.remainingMs !== null
      ? { ...now, remainingMs: now.remainingMs - MIN_REQUEST_TIMEOUT_MS }
      : now;
  };

  let attempt = 0;
  for (;;) {
    const remainingMs = clock().remainingMs;
    if (call.exactDeadline === true && remainingMs !== null && remainingMs <= 0) {
      // A timer signal of 0 ms is not aborted yet, so `fetch` would still send.
      call.signal?.throwIfAborted();
      throw deadlineError(call);
    }
    // Floored for this ONE request, unless the call asked for its exact
    // deadline; the loop's own bound is unfloored, so a spent budget still
    // stops the next attempt. See MIN_REQUEST_TIMEOUT_MS.
    const requestMs =
      remainingMs === null || call.exactDeadline === true
        ? remainingMs
        : Math.max(remainingMs, MIN_REQUEST_TIMEOUT_MS);
    const signal = composeSignal(call.signal, requestMs);
    let response: Response;
    let bodyText: string;
    let bodyBytes: Uint8Array | undefined;
    // Non-null once this response has been classified as one to ask again
    // about, and is then the backoff before that re-ask.
    let repeatAfterMs: number | null = null;
    try {
      response = await fetch(
        call.url,
        withInactivityLimits({ method: call.method, headers, body: call.body, signal }, requestMs),
      );
      // Classified from the status line BEFORE the body is touched, as `run`
      // does: the content of a response this call is going to ask again about
      // is "ask again", so it is dropped rather than downloaded (and, on the
      // capped path, buffered) once per attempt. Out of budget leaves this
      // `null` and falls through to raise the failure the server actually
      // gave, rather than a synthetic "retries exhausted".
      if (isRetryableStatus(response.status, response.headers.get(ERROR_TYPE_HEADER))) {
        const pace =
          call.paced503 === true && response.status === 503
            ? parseRetryAfter(response.headers)
            : null;
        if (pace !== null && pace > 0) {
          const delay = pace * 1000;
          const now = retryClock();
          if (
            retry.budgetMs > 0 &&
            delay <= MAX_TIMER_MS &&
            now.elapsedMs + delay < retry.budgetMs &&
            (now.remainingMs === null || delay < now.remainingMs)
          ) {
            repeatAfterMs = delay;
          }
        } else {
          repeatAfterMs = nextAttemptDelayMs(attempt, retry, retryClock());
        }
      }
      // Inside the same `try` as the fetch on purpose: the deadline covers
      // body consumption too, so a signal that fires while the body is still
      // streaming rejects HERE, and translating it in only one of the two
      // places would leak a bare DOMException out of the other.
      if (repeatAfterMs !== null) {
        await response.body?.cancel().catch(() => undefined);
        bodyText = "";
      } else if (call.bytes === undefined) {
        bodyText = await readEnvelope(response, call);
      } else if (response.ok && response.status !== 200) {
        // Only a 200 is a result. Any other 2xx — a 202 control answer — is
        // diagnosed from its status line alone, so its body is dropped unread
        // rather than downloaded, or refused with advice to raise a cap its
        // result never reached.
        await response.body?.cancel().catch(() => undefined);
        bodyText = "";
        bodyBytes = new Uint8Array(0);
      } else {
        // An error envelope is truncated rather than refused (see
        // `readBodyWithin`), so it still raises the typed error it carries.
        bodyBytes = await readBodyWithin(
          response,
          call.bytes.maxBytes,
          call.bytes.subject,
          call.idempotencyKey ?? null,
          { details: call.bytes.details },
        );
        // Decoded after this `try`, not in it: a decode failure is a fact
        // about the body, not a transport failure to retry.
        bodyText = "";
      }
    } catch (exc) {
      // A body this call would not buffer is a verdict about the response,
      // not a transport failure: retrying would re-download it every attempt.
      if (isTooLarge(exc)) throw exc;
      // Nor is an envelope past its limit, for the same reason.
      if (isEnvelopeTooLarge(exc)) throw exc;
      // A caller's abort is theirs: never retried, never re-dressed.
      if (call.signal?.aborted) throw exc;
      if (isTimeout(exc, call.signal)) {
        // With the caller's identifiers when the call has any: a deadline
        // that expires while a COMPLETED result is streaming leaves a
        // `subscribe` caller, who holds no handle, only this error to find
        // the finished generation by.
        throw deadlineError(call, exc);
      }
      const delay = nextAttemptDelayMs(attempt, retry, retryClock());
      if (delay === null) throw exc;
      await abortableSleep(delay, call.signal);
      attempt += 1;
      continue;
    }

    if (repeatAfterMs !== null) {
      await abortableSleep(repeatAfterMs, call.signal);
      attempt += 1;
      continue;
    }
    if (bodyBytes !== undefined && !response.ok) {
      try {
        bodyText = decodeUtf8(bodyBytes);
      } catch {
        // An error page too long to hold as a string — reachable with
        // `maxBytes: null`, or a cap past V8's string limit. Its envelope is
        // out of reach, so the typed error is diagnosed from the status line
        // and `X-Comfy-Error-Type` alone, as for an empty error body.
        bodyText = "";
      }
    }
    return { status: response.status, headers: response.headers, text: bodyText, body: bodyBytes };
  }
}

/**
 * Read a status, submit or cancel answer as text, within its limit.
 *
 * An error envelope is truncated at the cap by `readBodyWithin`; a truncated
 * one fails to parse in `decode`, which then types the error from the status
 * line and `X-Comfy-Error-Type` alone. A 2xx past {@link QueueCall.envelopeBytes}
 * is refused, as `invalid_response`, not `response_too_large`, whose
 * `details.maxBytes` would mark it as the result cap. So is a 2xx the runtime
 * cannot hold at all — a bare `RangeError` from buffering or decoding it,
 * reachable once the limit is lifted — which would otherwise read as a
 * transport failure and be re-sent and re-downloaded on every attempt.
 */
async function readEnvelope(response: Response, call: QueueCall): Promise<string> {
  const limit = response.ok
    ? call.envelopeBytes === undefined
      ? MAX_ENVELOPE_BYTES
      : call.envelopeBytes
    : MAX_ENVELOPE_BYTES;
  try {
    return decodeUtf8(
      await readBodyWithin(response, limit, callName(call), call.idempotencyKey ?? null),
    );
  } catch (exc) {
    // A caller's abort is theirs, whatever its reason: an abort with a
    // `RangeError` reason rejects the read with that reason, and classifying
    // it below would re-dress it as a failed allocation.
    if (call.signal?.aborted) throw exc;
    // On an exact-deadline call, an error body that stalls past the deadline or
    // loses its connection does not undo the answer: the status line and headers
    // already name the failure and its `Retry-After`. Decoded as empty, as below,
    // rather than traded for a timeout or re-sent as a transport failure.
    if (call.exactDeadline === true && !response.ok) return "";
    const unholdable = exc instanceof RangeError;
    if (!unholdable && !isTooLarge(exc)) throw exc;
    // An error envelope is truncated, not refused, so the only breach one
    // raises is a failed allocation under the cap. The typed error comes from
    // the status line and `X-Comfy-Error-Type`, which do not need the body:
    // decode it as empty rather than trade that error for this one.
    if (!response.ok) return "";
    const breach = unholdable ? {} : ((exc as ComfyError).details ?? {});
    const measured: Record<string, unknown> = {};
    for (const key of ["contentLength", "bytesRead", "allocationFailedAt"]) {
      if (key in breach) measured[key] = breach[key];
    }
    const bound =
      limit === null ? "with no envelope limit" : `under the ${String(limit)}-byte envelope limit`;
    const unbuffered = unholdable || "allocationFailedAt" in breach;
    const what = unbuffered
      ? `a body that could not be buffered ${bound} (see cause)`
      : `a body past the ${String(limit)}-byte envelope limit`;
    // Raising the limit is advice only for a body that crossed it: one the
    // runtime could not hold is not fixed by a larger (or a lifted) limit.
    const hint = unbuffered || call.envelopeHint === undefined ? "" : `; ${call.envelopeHint}`;
    throw invalidResponse(
      `${callName(call)} answered ${String(response.status)} with ${what}${hint}`,
      response.headers.get(REQUEST_ID_HEADER),
      response.status,
      exc,
      { ...call.envelopeDetails, maxEnvelopeBytes: limit, ...measured },
    );
  }
}

/**
 * Decode a response, raising the typed router error for a non-2xx. `subject`
 * names what answered in an error message.
 */
function decode(
  response: QueueResponse,
  accepted: readonly number[],
  subject = "the queue",
): unknown {
  let body: unknown;
  let parsed = true;
  let parseError: unknown;
  if (response.text === "") {
    // A `204` (and a `202` with no body) is a legitimate answer to a cancel.
    body = {};
  } else {
    try {
      body = JSON.parse(response.text);
    } catch (exc) {
      parseError = exc;
      parsed = false;
      body = null;
    }
  }

  if (response.status < 200 || response.status >= 300) {
    throw toRouterError(response.status, response.headers, body);
  }
  if (!parsed) {
    // Blamed on the body only for a `SyntaxError`, as the result read does: a
    // `RangeError` here is this process running out of room on a body that
    // may well be valid JSON.
    throw invalidResponse(
      parseError instanceof SyntaxError
        ? `${subject} answered ${String(response.status)} with a body that is not JSON`
        : `${subject} answered ${String(response.status)} with a body this process ran out ` +
            "of resources parsing (see cause); the body itself may be valid JSON",
      response.headers.get(REQUEST_ID_HEADER),
      response.status,
      parseError,
    );
  }
  if (!accepted.includes(response.status)) {
    throw invalidResponse(
      `${subject} answered ${String(response.status)} where one of ` +
        `${accepted.join(", ")} was expected`,
      response.headers.get(REQUEST_ID_HEADER),
      response.status,
    );
  }
  return body;
}

/** Match a cancellation refusal to the request it is about. */
function cancelRefusal(
  response: QueueResponse,
  requestId: string,
): "IN_FLIGHT" | "ALREADY_COMPLETED" | undefined {
  const status =
    response.status === 409
      ? "ALREADY_COMPLETED"
      : response.status === 422
        ? "IN_FLIGHT"
        : undefined;
  if (!status || response.headers.has(ERROR_TYPE_HEADER)) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(response.text);
  } catch {
    return undefined;
  }
  if (
    !isRecord(body) ||
    typeof body.request_id !== "string" ||
    body.status !== status ||
    "error" in body ||
    "error_type" in body
  )
    return undefined;
  return matchesRequestId(body.request_id, requestId) ? status : undefined;
}

function matchesRequestId(returnedId: unknown, requestId: string): boolean {
  if (typeof returnedId !== "string") return false;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return (
    returnedId === requestId ||
    (uuid.test(requestId) && returnedId.toLowerCase() === requestId.toLowerCase())
  );
}

/** Decode a cancel acceptance; the reserved refusal values require verification. */
function decodeCancelResponse(response: QueueResponse): unknown {
  try {
    return decode(response, [200, 202, 204]);
  } catch (error) {
    if (
      error instanceof RouterError &&
      (error.errorType === "in_flight" || error.errorType === "already_completed")
    ) {
      throw new RouterError(`HTTP ${response.status}: unverified cancellation response`, {
        httpStatus: response.status,
        requestId: response.headers.get(REQUEST_ID_HEADER),
      });
    }
    throw error;
  }
}

function queueUrl(
  template: string,
  model: string,
  requestId: string | null,
  method: string,
): string {
  const id = parseModelId(model, method);
  const values: Record<string, string> = { ...id };
  if (requestId !== null) values.request_id = requestId;
  return `${resolveBaseUrl()}${fillRoute(template, values)}`;
}

function remainingMs(deadlineAt: number | null): number | null {
  return deadlineAt === null ? null : deadlineAt - Date.now();
}

function timedOut(requestId: string, timeoutMs: number, update: QueueUpdate | null): ComfyError {
  const status = update === null ? "unknown" : update.status;
  return new ComfyError(
    `model request ${requestId} was not complete after ${String(timeoutMs)}ms ` +
      `(status: ${status}); check the request with comfy.models.handle() before collecting it later`,
    { code: "request_timeout", requestId: null, details: { queuedRequestId: requestId } },
  );
}

// -- the handle --------------------------------------------------------------

/**
 * A queued model request.
 *
 * Built by `comfy.models.submit` and by `comfy.models.handle`; there is
 * nothing to construct by hand, and nothing in it a second process cannot
 * rebuild from {@link model} and {@link requestId}.
 *
 * `TData` is the provider's payload shape, as on `run` — supply the type you
 * have (`comfy.models.submit<FluxOutput>(...)`) and {@link get} resolves to
 * `RunResult<FluxOutput>`; supply nothing and the compiler makes you narrow it
 * before use.
 */
export class RequestHandle<TData = unknown> {
  /**
   * The canonical `{provider}/{model}` id this request was submitted to.
   *
   * Part of the handle's identity rather than a convenience: every route in
   * this family is addressed by the model id AND the request id, which is why
   * `comfy.models.handle` takes both.
   */
  readonly model: string;

  /**
   * The server-minted id for this queued request — all a rehydration needs.
   *
   * Distinct from `RunResult.requestId`, which is the per-HTTP-call
   * `X-Comfy-Request-Id` of whichever request produced that result. This one
   * identifies the QUEUED REQUEST across every call made about it.
   */
  readonly requestId: string;

  /**
   * What Comfy quoted for this request when it admitted it, or `null`.
   *
   * `null` means NO QUOTE IS AVAILABLE — never "no charge". It is `null` on a
   * handle rebuilt by `comfy.models.handle` (the quote is not stored anywhere
   * a later process could fetch it), on an idempotent replay of a submit (the
   * server does not keep the original quote either), when the server did not
   * send one, and when the one it sent could not be read. See
   * {@link CostEstimate} for how far to trust a quote that is present.
   */
  readonly estimate: CostEstimate | null;

  /**
   * The native input fields Router said the `model_provider` leg will drop,
   * off the submit response's `X-Comfy-Router-Dropped-Params` — read exactly as
   * `RunJsonResult.droppedParams` is on `run`, one entry per field and why.
   *
   * `null` means NOTHING WAS SAID, not "nothing dropped": the header is absent
   * when no translation ran or nothing was dropped, and it is also not stored
   * anywhere a later process could fetch it, so a handle rebuilt by
   * `comfy.models.handle` is always `null` here. It is the disclosure THIS
   * submit response carried, not a guarantee about the original submission:
   * unlike {@link estimate} an idempotent replay still carries one, but Router
   * may recompute it on replay, so after a translator update a replay can
   * report what the leg drops now rather than what it dropped when the
   * request was first queued. The queued status and
   * result routes never carry it, so {@link collect} copies it onto the
   * result's own `droppedParams` — which is how `comfy.models.subscribe`,
   * which returns that result rather than the handle, still reports it.
   */
  readonly droppedParams: readonly string[] | null;

  readonly #retry: RetryOptions | false;

  /** @internal — built by `comfy.models.submit` / `comfy.models.handle`. */
  constructor(
    model: string,
    requestId: string,
    retry: RetryOptions | false = {},
    estimate: CostEstimate | null = null,
    droppedParams: readonly string[] | null = null,
  ) {
    this.model = model;
    this.requestId = requestId;
    this.estimate = estimate;
    this.droppedParams = droppedParams === null ? null : Object.freeze([...droppedParams]);
    this.#retry = retry;
    Object.freeze(this);
  }

  /**
   * Poll the queue once and resolve to what it said.
   *
   * One request, no waiting. It reports a completion carrying an `error_type`
   * as data on {@link QueueUpdate.errorType} rather than rejecting: this is
   * the read a caller uses to LOOK, and the raising belongs to {@link get},
   * which is the one that hands back a result.
   */
  async status(
    options: { signal?: AbortSignal; timeoutMs?: number | null; retry?: RetryOptions | false } = {},
  ) {
    return await this.#poll({
      signal: options.signal,
      budgetMs: options.timeoutMs === undefined ? null : options.timeoutMs,
      retry: options.retry ?? this.#retry,
    });
  }

  async #poll(options: {
    signal?: AbortSignal;
    budgetMs: number | null;
    retry: RetryOptions | false;
    envelopeBytes?: number | null;
    verifyIdentity?: boolean;
  }): Promise<QueueUpdate> {
    const response = await send({
      method: "GET",
      url: queueUrl(MODEL_REQUEST_STATUS_ROUTE_TEMPLATE, this.model, this.requestId, "handle"),
      signal: options.signal,
      budgetMs: options.budgetMs,
      retry: options.retry,
      what: "status",
      // `subscribe` hands back no handle when this poll fails.
      envelopeDetails: { queuedRequestId: this.requestId },
      envelopeBytes: options.envelopeBytes,
      // Point at the handle, not `subscribe`: a second `subscribe` submits a
      // second (billable) generation unless the caller pinned its key.
      envelopeHint:
        "collect this request with comfy.models.handle(model, details.queuedRequestId)" +
        ".get({ maxBytes }) and a larger maxBytes to read a status answer up to it",
    });
    const update = updateFrom(decode(response, [200]), response, this.requestId, true);
    if (
      options.verifyIdentity &&
      (!matchesRequestId(update.raw.request_id, this.requestId) ||
        update.raw.error != null ||
        response.headers.has(ERROR_TYPE_HEADER))
    ) {
      throw invalidResponse(
        "unverified recovery status",
        response.headers.get(REQUEST_ID_HEADER),
        response.status,
      );
    }
    return update;
  }

  /**
   * Poll to completion, yielding an update whenever the queue moves.
   *
   * The first observation is always yielded; after that only a change in
   * status or queue position is. The final yield is the completion itself,
   * after which the iterator stops — it does NOT reject for a completion
   * carrying an `error_type`, because this is a view of the queue's progress
   * and a caller who wants the result calls {@link get}, which does.
   *
   * The TypeScript spelling of the Python SDK's `iter_events`.
   *
   * ```ts
   * for await (const update of handle.events()) {
   *   console.log(update.status, update.queuePosition);
   * }
   * ```
   *
   * See {@link WaitOptions.timeoutMs} for what the bound covers. Breaking out
   * of the loop stops the polling and leaves the request running: an iterator
   * that cancelled the work it was iterating would make a `break` destructive.
   */
  async *events(options: WaitOptions = {}): AsyncGenerator<QueueUpdate, void, void> {
    yield* this.follow(options, MAX_ENVELOPE_BYTES);
  }

  /**
   * {@link events}, with each status poll read to `envelopeBytes` — the limit
   * `get` and `subscribe` raise with an explicit `maxBytes` (see
   * {@link statusEnvelopeBytes}). `events` itself takes no `maxBytes`.
   *
   * @internal
   */
  async *follow(
    options: WaitOptions,
    envelopeBytes: number | null,
  ): AsyncGenerator<QueueUpdate, void, void> {
    const timeoutMs = options.timeoutMs ?? null;
    const retry = options.retry ?? this.#retry;
    const deadlineAt = timeoutMs === null ? null : Date.now() + timeoutMs;
    const backoff = backoffSchedule();
    let previous: QueueUpdate | null = null;
    for (;;) {
      let left = remainingMs(deadlineAt);
      // `previous !== null` is what makes the FIRST poll unconditional, so
      // `timeoutMs: 0` reads "look once" rather than "do nothing".
      if (previous !== null && left !== null && left <= 0) {
        throw timedOut(this.requestId, timeoutMs ?? 0, previous);
      }
      const update = await this.#poll({
        signal: options.signal,
        budgetMs: left,
        retry,
        envelopeBytes,
      });
      if (changed(previous, update)) yield update;
      previous = update;
      if (update.completed) return;
      left = remainingMs(deadlineAt);
      if (left !== null && left <= 0) throw timedOut(this.requestId, timeoutMs ?? 0, update);
      const delay = pace(update, backoff);
      await abortableSleep(left === null ? delay : Math.min(delay, left), options.signal);
    }
  }

  /**
   * Wait for the request to complete and resolve to the provider's payload.
   *
   * The result is `{ data, requestId }` exactly as `comfy.models.run` returns
   * it for the same model and input — `data` is the partner model's own
   * output, forwarded unchanged, and `requestId` is the `X-Comfy-Request-Id`
   * of the fetch that collected it (not {@link RequestHandle.requestId}, which
   * identifies the queued request itself).
   *
   * A model whose partner answers with its own media type resolves to the
   * `binary` arm (`data` is a `Uint8Array`, `contentType` the partner's type),
   * same as `run`. The result body is read within {@link GetOptions.maxBytes}
   * (`DEFAULT_MAX_RESPONSE_BYTES` by default); a larger one rejects with
   * `response_too_large`.
   *
   * Rejects with the typed exception from `routerErrors` when the completion
   * carries an `error_type`, which is how the server reports a failed OR
   * cancelled request. `timeoutMs` bounds the wait exactly as it does on
   * {@link events}, the result fetch included, and rejects WITHOUT cancelling.
   *
   * Calling it on a request that has already completed is one status poll and
   * one fetch, so collecting a result twice — or from a second process — costs
   * no more than the first time. The second collection carries `replayed:
   * false` — this route has no replay marker — so deduplicate spend by
   * {@link RequestHandle.requestId}, not by `replayed`.
   */
  async get(options: GetOptions = {}): Promise<RunResult<TData>> {
    // Before the first poll, so a bad cap is reported without spending a wait.
    const maxBytes = resolveMaxBytes(options.maxBytes, "RequestHandle.get");
    const timeoutMs = options.timeoutMs ?? null;
    const deadlineAt = timeoutMs === null ? null : Date.now() + timeoutMs;
    let completion: QueueUpdate | null = null;
    const envelopeBytes = statusEnvelopeBytes(options.maxBytes !== undefined, maxBytes);
    for await (const update of this.follow(options, envelopeBytes)) completion = update;
    return await this.collect(completion, {
      signal: options.signal,
      budgetMs: remainingMs(deadlineAt),
      retry: options.retry ?? this.#retry,
      maxBytes,
    });
  }

  /**
   * Turn an observed completion into a result, or into the typed error.
   *
   * Split out of {@link get} so `subscribe` — which has already polled its way
   * to the completion — can collect from the update it is holding instead of
   * spending one more status request rediscovering it.
   *
   * @internal
   */
  async collect(
    completion: QueueUpdate | null,
    options: {
      signal?: AbortSignal;
      budgetMs: number | null;
      retry: RetryOptions | false;
      maxBytes?: number | null;
    },
  ): Promise<RunResult<TData>> {
    // Resolved here too, not only by `get` and `subscribe`: this method is
    // reachable on the exported class, and an unresolved `undefined` or `NaN`
    // would read as "no cap". Idempotent on a value either of them resolved.
    const maxBytes = resolveMaxBytes(options.maxBytes, "RequestHandle.collect");
    if (completion === null) {
      // Unreachable while `events` always yields the completion it stops on;
      // checked anyway, because the alternative is a null dereference in the
      // middle of collecting a result if that ever stops being true.
      throw invalidResponse("the poll loop ended without observing a completion", null);
    }
    raiseForCompletion(completion.raw, this.requestId);
    const response = await send({
      method: "GET",
      url: queueUrl(MODEL_REQUEST_ROUTE_TEMPLATE, this.model, this.requestId, "handle"),
      signal: options.signal,
      budgetMs: options.budgetMs,
      retry: options.retry,
      what: "result",
      paced503: true,
      // Same string and reason as `run`: the result 200 declares a `*/*`
      // binary arm alongside the JSON one, and this call now handles both.
      accept: "application/json, */*;q=0.9",
      bytes: {
        maxBytes,
        subject: `the result of model request ${this.requestId}`,
        // `subscribe` hands back no handle when the cap rejects, so the
        // error carries the id `models.handle(model, id).get` needs to retry.
        details: { queuedRequestId: this.requestId },
      },
    });
    // On every `invalid_response` built below too: the request may well still
    // be collectable later, and a `subscribe` caller has no handle to do it
    // with. Not on the typed `RouterError` a non-2xx raises through `decode`:
    // that class has no `details` to carry it on.
    const queued = { queuedRequestId: this.requestId };
    if (response.status === 202) {
      // The status read said COMPLETED and the result route says otherwise.
      // Reporting it is the point: returning the 202's status body typed as a
      // result would be a silent failure a caller only discovers downstream.
      throw invalidResponse(
        `the queue reported request ${this.requestId} as ${COMPLETED} but its result route ` +
          "answered 202 (accepted, not finished)",
        response.headers.get(REQUEST_ID_HEADER),
        202,
        undefined,
        queued,
      );
    }
    const requestId = response.headers.get(REQUEST_ID_HEADER);
    const servingProvider = response.headers.get(FALLBACK_PROVIDER_HEADER);
    // The result route does not carry the dropped-params header, so a `null`
    // there is its silence: fall back to the acceptance's disclosure, as
    // `run`'s queued handoff does, or `subscribe` would always report `null`.
    const droppedParams =
      parseDroppedParams(response.headers.get(DROPPED_PARAMS_HEADER)) ?? this.droppedParams;
    const replayed = parseReplayed(response.headers.get(IDEMPOTENT_REPLAYED_HEADER));
    const creditsUsed = parseCreditsUsed(response.headers.get(CREDITS_USED_HEADER));
    if (response.status !== 200) {
      // A non-2xx raises the typed router error from its (UTF-8-decoded)
      // envelope; any other 2xx is not the result the contract promises.
      // `decode` always throws for a non-2xx today; falling through to the
      // throw below makes that an enforced invariant rather than an incidental
      // one, so a change there cannot reach code that reports `httpStatus: 200`.
      if (!(response.status >= 200 && response.status < 300)) decode(response, [200]);
      throw invalidResponse(
        `the result route for request ${this.requestId} answered ${String(response.status)} ` +
          "where 200 was expected",
        requestId,
        response.status,
        undefined,
        queued,
      );
    }
    const bytes = response.body ?? new Uint8Array(0);
    if (bytes.byteLength === 0) {
      // Not `Uint8Array(0)` handed back as a result: an empty 200 is a
      // truncated or malformed response, not a zero-byte generation.
      throw invalidResponse(
        `the result route for request ${this.requestId} answered 200 with an empty body`,
        requestId,
        200,
        undefined,
        queued,
      );
    }

    // The spec declares this 200 as `application/json` OR `*/*` bytes and
    // tells clients to branch on `Content-Type` — the same two arms `finish`
    // in models.ts handles for `run`, and branched the same way. Router
    // refuses binary models at submit until its binary result spill lands, so
    // the bytes arm is forward-compatible rather than reachable today.
    const contentType = response.headers.get(CONTENT_TYPE_HEADER)?.trim() ?? "";
    const mediaType = mediaTypeOf(contentType);
    if (mediaType !== "" && !isJsonMediaType(mediaType)) {
      const binary: BuiltRunResult<TData> = {
        kind: "binary",
        data: bytes,
        contentType,
        requestId,
        servingProvider,
        droppedParams,
        replayed,
        creditsUsed,
      };
      return binary;
    }
    let body: unknown;
    // Set once the body is a string: a throw before that is the decode's.
    let decoded = false;
    try {
      // Strict when nothing declared a type, as in `finish`: a lossy decode
      // could turn bytes into a JSON string of U+FFFDs.
      const text = mediaType === "" ? UTF8_STRICT.decode(bytes) : decodeUtf8(bytes);
      decoded = true;
      body = JSON.parse(text);
    } catch (exc) {
      // No `Content-Type` and not JSON: nothing claimed a document, so it is
      // the bytes arm with no media type to report. A declared JSON body that
      // does not parse is the server contradicting its own header.
      //
      // As in `finish`: with no type declared ANY throw is "not JSON" —
      // invalid UTF-8, a body too long to hold as a string, a nesting too deep
      // for the parser — since nothing claimed a document and a re-collect
      // fails the same way. A declared-JSON body that fails without a
      // `SyntaxError` is this process out of room, and says so.
      if (mediaType === "") {
        const binary: BuiltRunResult<TData> = {
          kind: "binary",
          data: bytes,
          contentType: "",
          requestId,
          servingProvider,
          droppedParams,
          replayed,
          creditsUsed,
        };
        return binary;
      }
      throw invalidResponse(
        exc instanceof SyntaxError
          ? "the queue answered 200 with a body that is not JSON"
          : `the queue answered 200 with a body this process ran out of resources ${
              decoded ? "parsing" : "decoding"
            } (see cause); the body itself may be valid JSON`,
        requestId,
        200,
        exc,
        queued,
      );
    }
    // Checked again on the result body: which of the two responses carries the
    // `error_type` is the server's choice, and reading only one of them is how
    // a failure gets returned as a result.
    raiseForCompletion(body, this.requestId, true);
    // A body that is not a JSON object is returned UNCHANGED: the payload is
    // the partner's, and a model whose native output is an array or a bare
    // value is not a malformed response.
    //
    // The two alt-provider disclosure headers are read for the same reason the
    // discriminant is written rather than inferred: one union, both paths,
    // narrowed the same way. They are expected to be absent on this route —
    // `submitRouterModelRequest` takes neither `model_provider` nor
    // `fallback_provider`, and `getRouterModelRequestResult`'s `200` declares
    // neither header, so the contract gives a queued run nothing to disclose
    // — but reading them keeps the two result shapes identical and means this
    // path needs no edit on the day that route does gain them.
    //
    // `Idempotent-Replayed` is read rather than hard-coded `false` for that
    // same reason. It reads `false` on every real response — the queued result
    // route carries no replay marker, and this route's own re-collection is
    // deduplicated by `requestId` rather than by a header — but writing the
    // literal would bake that in where a header read simply stays correct.
    //
    // `X-Comfy-Credits-Used` is read from the same place the synchronous route
    // reads it, and `getRouterModelRequestResult`'s `200` declares it too
    // (`router-spec-contract.test.ts` pins its spelling there). It is absent
    // whenever Router reported no cost, so expect `null` ("not reported",
    // never "free") on a run that was not priced. Reached by `get()` and
    // therefore by `Models.subscribe`.
    //
    // Typed as the internal `BuiltRunResult` so omitting a field here fails
    // `tsc`; returned as the public `RunResult`, the same type `run` returns.
    const result: BuiltRunResult<TData> = {
      kind: "json",
      data: body as TData,
      requestId,
      servingProvider,
      droppedParams,
      replayed,
      creditsUsed,
    };
    return result;
  }

  /**
   * Ask the server to cancel this request. Sent as `PUT`.
   *
   * A request, not a guarantee. A request that has already completed stays
   * completed, so read the returned update's {@link QueueUpdate.status}, or
   * poll {@link status}, rather than assuming the work stopped. A deployment
   * that answers with no body gives an update whose `status` is `""`; the
   * authoritative state is the next {@link status}.
   */
  async cancel(
    options: { signal?: AbortSignal; timeoutMs?: number | null; retry?: RetryOptions | false } = {},
  ) {
    const response = await this.#requestCancel(options);
    const refusal = cancelRefusal(response, this.requestId);
    if (refusal) {
      throw new RouterError(`HTTP ${response.status}: ${refusal}`, {
        errorType: refusal.toLowerCase(),
        httpStatus: response.status,
        requestId: response.headers.get(REQUEST_ID_HEADER),
      });
    }
    return updateFrom(decodeCancelResponse(response), response, this.requestId, false);
  }

  #requestCancel(options: {
    signal?: AbortSignal;
    timeoutMs?: number | null;
    retry?: RetryOptions | false;
  }) {
    return send({
      method: "PUT",
      url: queueUrl(MODEL_REQUEST_CANCEL_ROUTE_TEMPLATE, this.model, this.requestId, "handle"),
      signal: options.signal,
      budgetMs: options.timeoutMs === undefined ? null : options.timeoutMs,
      retry: options.retry ?? this.#retry,
      what: "cancel",
      envelopeDetails: { queuedRequestId: this.requestId },
    });
  }

  /**
   * Cancel once after a wait has ended and report a recognized refusal.
   *
   * One attempt, no retries, a short bound of its own, and NOT the caller's
   * signal — which is already aborted on the abort path, and would make this
   * cancel fail before it was sent.
   *
   * @internal
   */
  async cancelAfterWait(): Promise<"IN_FLIGHT" | "ALREADY_COMPLETED" | undefined> {
    const response = await this.#requestCancel({ timeoutMs: CANCEL_TIMEOUT_MS, retry: false });
    const refusal = cancelRefusal(response, this.requestId);
    if (refusal) return refusal;
    const body = decodeCancelResponse(response);
    if (
      response.status === 200 &&
      isRecord(body) &&
      body.status === COMPLETED &&
      matchesRequestId(body.request_id, this.requestId) &&
      body.error == null &&
      body.error_type == null &&
      !response.headers.has(ERROR_TYPE_HEADER)
    ) {
      return "ALREADY_COMPLETED";
    }
    return undefined;
  }

  /** @internal Verify terminal state once, then collect within a separate download allowance. */
  async recoverTerminal(
    options: GetOptions,
    onCompleted?: SubscribeOptions["onQueueUpdate"],
  ): Promise<RunResult<TData> | undefined> {
    const maxBytes = resolveMaxBytes(options.maxBytes, "RequestHandle.get");
    let completion: QueueUpdate;
    try {
      completion = await this.#poll({
        signal: options.signal,
        budgetMs: CANCEL_TIMEOUT_MS,
        retry: options.retry ?? this.#retry,
        envelopeBytes: statusEnvelopeBytes(options.maxBytes !== undefined, maxBytes),
        verifyIdentity: true,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return undefined;
    }
    options.signal?.throwIfAborted();
    if (!completion.completed) return undefined;
    await onCompleted?.(completion);
    options.signal?.throwIfAborted();
    const errorType = completion.raw.error_type;
    if (errorType != null && errorType !== "") return undefined;
    try {
      return await this.collect(completion, {
        signal: options.signal,
        budgetMs: RECOVERY_RESULT_TIMEOUT_MS,
        retry: options.retry ?? this.#retry,
        maxBytes,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return undefined;
    }
  }

  /** @internal */
  async cancelBestEffort(): Promise<void> {
    try {
      await this.cancelAfterWait();
    } catch {
      // The caller is already reporting a failure from the request wait.
    }
  }
}

export interface DetachedRequest<TData = unknown> {
  kind: "detached";
  model: string;
  requestId: string;
  handle: RequestHandle<TData>;
}

// -- the namespace methods ---------------------------------------------------

/**
 * Queue `model` with `input` and resolve to a handle on the request.
 *
 * Declared as a hoisted `function` rather than a `const`, like its two
 * siblings below. `./models.ts` reads these three at module-EVALUATION time to
 * assemble the frozen `models` namespace, so the form matters the moment
 * anything reintroduces an import cycle between the two files: a hoisted
 * function is initialized at instantiation and readable from either order,
 * where a `const` would be in its temporal dead zone in one of them.
 *
 * See {@link Models.submit} in `./models.ts` for the documented surface.
 */
export async function submit<TData = unknown>(
  model: string,
  input: Record<string, unknown>,
  options: SubmitOptions = {},
): Promise<RequestHandle<TData>> {
  // Credentials first: the whole point of this gate is that a process with
  // none fails at the call site rather than on a round trip.
  requireCredentials();
  parseModelId(model, "submit");
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(
      `models.submit(model, input): input must be the model's native JSON input object, got ${
        Array.isArray(input) ? "array" : String(input === null ? "null" : typeof input)
      }`,
    );
  }
  // Minted once, OUTSIDE the retry loop inside `send`: every attempt of this
  // one logical call sends the SAME key, so a retry after a lost or 5xx-ed
  // response replays the original acceptance rather than queueing — and
  // billing — a second generation. A fresh `submit` mints a fresh key.
  const idempotencyKey = options.idempotencyKey ?? newIdempotencyKey();
  // Everything from here leaves stamped with the key: `send`'s raw transport
  // re-throw carries no request id (comfy-api never minted one for a call that
  // never landed), and the `RouterError` `decode` raises on a non-2xx is a bare
  // `Error` subclass with no `idempotencyKey` of its own — the key is the only
  // value that correlates either failure to the server-side record. `subscribe`
  // reaches this through its own `submit` call and inherits the stamp.
  return stamping(
    idempotencyKey,
    async () => {
      const response = await send({
        method: "POST",
        url: queueUrl(MODEL_REQUESTS_ROUTE_TEMPLATE, model, null, "submit"),
        body: JSON.stringify(input),
        idempotencyKey,
        signal: options.signal,
        budgetMs: options.timeoutMs === undefined ? DEFAULT_SUBMIT_TIMEOUT_MS : options.timeoutMs,
        retry: options.retry ?? {},
        what: "submit",
        envelopeBytes: MAX_ACCEPTANCE_BYTES,
      });
      const body = decode(response, [200, 201, 202]);
      return new RequestHandle<TData>(
        model,
        requestIdOf(body, response),
        options.retry ?? {},
        submitEstimateOf(body, response),
        parseDroppedParams(response.headers.get(DROPPED_PARAMS_HEADER)),
      );
    },
    {
      // See `models.run`: one `AbortController` shared across concurrent calls
      // rejects every one of them with the SAME `signal.reason`, so the stamp
      // gives this call a private stand-in rather than writing our key onto it.
      callerSignal: options.signal,
    },
  );
}

/**
 * Submit, follow the queue to completion, and resolve to the result.
 *
 * See {@link Models.subscribe} in `./models.ts` for the documented surface.
 */
export function subscribe<TData = unknown>(
  model: string,
  input: Record<string, unknown>,
  options?: SubscribeOptions,
): Promise<RunResult<TData>>;
export function subscribe<TData = unknown>(
  model: string,
  input: Record<string, unknown>,
  options: DetachingSubscribeOptions,
): Promise<RunResult<TData> | DetachedRequest<TData>>;
export async function subscribe<TData = unknown>(
  model: string,
  input: Record<string, unknown>,
  options: SubscribeOptions | DetachingSubscribeOptions = {},
): Promise<RunResult<TData> | DetachedRequest<TData>> {
  // Before the submit: a cap this call cannot have should not cost a generation.
  const maxBytes = resolveMaxBytes(options.maxBytes, "models.subscribe");
  const timeoutMs = options.timeoutMs ?? null;
  // The clock starts HERE, before the submit, so `timeoutMs` bounds the whole
  // call as documented and not only the polling after it.
  const deadlineAt = timeoutMs === null ? null : Date.now() + timeoutMs;
  const handle = await submit<TData>(model, input, {
    signal: options.signal,
    idempotencyKey: options.idempotencyKey,
    retry: options.retry,
    // `undefined` rather than `null` when this call has no deadline of its
    // own, so the submit keeps DEFAULT_SUBMIT_TIMEOUT_MS: `subscribe` with no
    // `timeoutMs` waits as long as the queue takes, but a submit that never
    // gets an answer at all is still a broken connection, not a slow queue.
    timeoutMs: deadlineAt === null ? undefined : remainingMs(deadlineAt),
  });

  const iterator = handle.follow(
    { signal: options.signal, timeoutMs: remainingMs(deadlineAt), retry: options.retry },
    statusEnvelopeBytes(options.maxBytes !== undefined, maxBytes),
  );
  let completion: QueueUpdate | null = null;
  try {
    for (;;) {
      let step: IteratorResult<QueueUpdate, void>;
      // ONLY the iteration is inside this `catch`. A callback is the caller's
      // own code and may fail for reasons that have nothing to do with the
      // wait; cancelling a healthy request on the strength of one would be
      // destructive.
      try {
        step = await iterator.next();
      } catch (exc) {
        if (isWaitEnded(exc, options.signal)) {
          let outcome: Awaited<ReturnType<RequestHandle<TData>["cancelAfterWait"]>>;
          try {
            outcome = await handle.cancelAfterWait();
          } catch (cancelError) {
            if (options.signal?.aborted) throw options.signal.reason;
            if (exc instanceof ComfyError && exc.code === "request_timeout") {
              throw new ComfyError(exc.message, {
                code: exc.code,
                requestId: exc.requestId,
                httpStatus: exc.httpStatus,
                idempotencyKey: exc.idempotencyKey,
                retryAfter: exc.retryAfter,
                refusalSubject: exc.refusalSubject,
                details: {
                  ...exc.details,
                  queuedRequestId: handle.requestId,
                  cancellationError: cancelError,
                },
                cause: exc,
              });
            }
            throw exc;
          }
          if (options.signal?.aborted) throw options.signal.reason;
          if (options.detachOnTimeout === true && outcome !== undefined) {
            if (outcome === "ALREADY_COMPLETED") {
              const result = await handle.recoverTerminal(
                { signal: options.signal, retry: options.retry, maxBytes: options.maxBytes },
                async (update) => {
                  if (changed(completion, update)) await options.onQueueUpdate?.(update);
                },
              );
              options.signal?.throwIfAborted();
              if (result !== undefined) return result;
            }
            options.signal?.throwIfAborted();
            return { kind: "detached", model, requestId: handle.requestId, handle };
          }
        }
        throw exc;
      }
      if (step.done === true) break;
      completion = step.value;
      await options.onQueueUpdate?.(completion);
    }
  } finally {
    // Finalise the generator on every exit — above all the one where the
    // callback threw, which otherwise leaves it suspended. Swallowed for the
    // same reason the cleanup cancel is: this runs while an exception is
    // already on its way out, and a failure here would replace the one the
    // caller needs to see.
    try {
      await iterator.return(undefined);
    } catch {
      // Deliberately ignored — see above.
    }
  }

  return await handle.collect(completion, {
    signal: options.signal,
    budgetMs: remainingMs(deadlineAt),
    retry: options.retry ?? {},
    maxBytes,
  });
}

/**
 * Did the wait end because `subscribe`'s own deadline ran out, or because the
 * caller aborted it? Those are the two exits that earn a best-effort cancel —
 * a transport failure or a typed router error is not one, since the request
 * may be perfectly healthy and the caller can still reach it by its id.
 */
export function isWaitEnded(exc: unknown, callerSignal: AbortSignal | undefined): boolean {
  if (callerSignal?.aborted) return true;
  if (exc instanceof ComfyError && exc.code === "request_timeout") return true;
  return exc instanceof Error && (exc.name === "AbortError" || exc.name === "TimeoutError");
}

/**
 * Rebuild the handle for a request submitted anywhere. Makes NO request.
 *
 * See {@link Models.handle} in `./models.ts` for the documented surface.
 */
export function handle<TData = unknown>(model: string, requestId: string): RequestHandle<TData> {
  parseModelId(model, "handle");
  parseRequestId(requestId, "handle");
  return new RequestHandle<TData>(model, requestId);
}

/**
 * Route `comfy.models.estimate` posts to — Router's pre-run cost-estimate
 * endpoint. Pinned against the vendored contract's `estimateRouterModelCost`
 * path in both `router-spec-contract.test.ts` and `pnpm check:spec-drift`, the
 * same way `RUN_ROUTE_TEMPLATE` is pinned against `runRouterModel`: a sync that
 * moves this route should redden them rather than leaving `estimate` posting
 * into a 404.
 */
export const ESTIMATE_ROUTE_TEMPLATE = "/v2/models/{provider}/{model}/estimate";

/**
 * Default deadline for one {@link Models.estimate} call, in milliseconds.
 *
 * Nothing here waits on a generation — the route prices the body without
 * dispatching it, and nothing is charged — so it is sized like
 * {@link DEFAULT_SUBMIT_TIMEOUT_MS} rather than {@link DEFAULT_RUN_TIMEOUT_MS}:
 * long enough for an ordinary round trip, short enough that a broken
 * connection does not park a caller who only asked for a price.
 */
export const DEFAULT_ESTIMATE_TIMEOUT_MS = 60_000;

/** Options accepted by {@link Models.estimate}. */
export interface EstimateOptions {
  /**
   * Abort the call. Honoured between retries as well as during one, the same
   * as {@link SubmitOptions.signal}.
   */
  signal?: AbortSignal;
  /**
   * Per-call deadline in milliseconds, covering every attempt. Omit for
   * {@link DEFAULT_ESTIMATE_TIMEOUT_MS}; pass `null` to disable it. Enforced
   * as given: `0` rejects without sending anything, and a retry that would
   * leave under a second is not made, so the failure the server gave is raised
   * rather than a timeout.
   */
  timeoutMs?: number | null;
  /**
   * Retry policy for this call. Omit for the defaults in `./retry.ts`
   * (ordinary jittered backoff on a transport failure or a 5xx), or pass
   * `false` for a single attempt. A `503` that names a `Retry-After` is Router
   * refusing for capacity: it is asked again after exactly that wait, or
   * raised at once when the wait does not fit the retry budget and
   * {@link timeoutMs}.
   *
   * Safe to retry, unlike `run` or `submit`: the route only prices the
   * body, it never dispatches it, so nothing is running and nothing is
   * charged either way — a retried estimate cannot price or bill the same
   * call twice. There is accordingly no `Idempotency-Key` on this call at
   * all: the contract reserves none for it, so a resend is simply a fresh
   * price request rather than a collect of one already in flight.
   */
  retry?: RetryOptions | false;
  /**
   * `model_provider` — price the body as Router would dispatch it to this
   * alternate serving provider, instead of the model's own. Omitted, the
   * quote is for the model's own provider: this route serves no call, so,
   * unlike `run`, it has no dispatch-time provider choice of Router's own to
   * quote instead.
   */
  modelProvider?: string;
}

/**
 * Price `model` with `input` before running it, without running it.
 *
 * See {@link Models.estimate} in `./models.ts` for the documented surface.
 */
export async function estimate(
  model: string,
  input: Record<string, unknown>,
  options: EstimateOptions = {},
): Promise<CostEstimate> {
  // Credentials and the model id first, same as `submit`: a process with
  // neither should fail at the call site rather than on a round trip.
  requireCredentials();
  const id = parseModelId(model, "estimate");
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(
      `models.estimate(model, input): input must be the model's native JSON input object, got ${
        Array.isArray(input) ? "array" : String(input === null ? "null" : typeof input)
      }`,
    );
  }
  const url = new URL(`${resolveBaseUrl()}${fillRoute(ESTIMATE_ROUTE_TEMPLATE, id)}`);
  if (options.modelProvider !== undefined) {
    url.searchParams.set("model_provider", options.modelProvider);
  }

  const response = await send({
    method: "POST",
    url: url.toString(),
    body: JSON.stringify(input),
    // No `idempotencyKey`: the route reserves none, so `send` sends no
    // `Idempotency-Key` header at all — see `EstimateOptions.retry`.
    signal: options.signal,
    budgetMs: options.timeoutMs === undefined ? DEFAULT_ESTIMATE_TIMEOUT_MS : options.timeoutMs,
    exactDeadline: true,
    retry: options.retry ?? {},
    what: "estimate",
    paced503: true,
  });
  const body = decode(response, [200], "the models.estimate call");
  const quote = costEstimateOf(body);
  if (quote === null) {
    // The one failure that is this SDK's own rather than the server's: a 200
    // this SDK cannot read as a quote is reported as such rather than handed
    // back as a fabricated zero-cost estimate.
    throw invalidResponse(
      `models.estimate(${JSON.stringify(model)}) answered 200 with a body that is not a readable cost quote`,
      response.headers.get(REQUEST_ID_HEADER),
      response.status,
    );
  }
  return quote;
}
