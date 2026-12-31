/**
 * `comfy.models.submit` / `subscribe` / `handle` against a stubbed router: the
 * four routes they call, the handle's operations, the poll loop's pacing and
 * bounds, and the completion-carries-a-failure rule.
 *
 * This file imports `./modelRequests.js` FIRST, before `./index.js`, on
 * purpose: `./models.ts` reads this module's three namespace functions at
 * module-evaluation time, so this import order is the one that would surface a
 * temporal-dead-zone regression if either side grew a `const` the other reads.
 */
import {
  costEstimateOf,
  RequestHandle,
  nextPollDelayMs,
  MAX_RETRY_AFTER_MS,
} from "./modelRequests.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type RecordedRequest,
  RouterStubServer,
  withRouterStub,
} from "../../test/support/router-stub-server.js";
import {
  comfy,
  ComfyError,
  config,
  CREDENTIALS_ENV_VAR,
  DEFAULT_MAX_RESPONSE_BYTES,
  MissingCredentials,
  type RunResult,
  type QueueUpdate,
  type SubscribeOptions,
} from "./index.js";
import * as routerErrors from "./routerErrors.js";

const CREDENTIAL = "comfyui-test-credential";
const MODEL = "bfl/flux-2-pro";
const REQUEST_ID = "6f1a1a6e-6a53-4a5f-9d3a-2b3b0a1f9c21";
const SUBMIT_PATH = "/v2/models/bfl/flux-2-pro/requests";
const REQUEST_PATH = `${SUBMIT_PATH}/${REQUEST_ID}`;
const STATUS_PATH = `${REQUEST_PATH}/status`;
const CANCEL_PATH = `${REQUEST_PATH}/cancel`;
const ESTIMATE_PATH = "/v2/models/bfl/flux-2-pro/estimate";

/** The provider payload the result route hands back. */
const PAYLOAD = { images: [{ url: "https://example.invalid/out.png" }], seed: 7 };

/** Any socket attempt at all fails the test that made it. */
function forbidNetwork(): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.reject(new Error("network call attempted")));
  vi.stubGlobal("fetch", spy);
  return spy;
}

function useStub(server: RouterStubServer): void {
  config({ credentials: CREDENTIAL, baseUrl: server.baseUrl });
}

/**
 * Script the four queue routes from a list of status bodies.
 *
 * The submit is answered `201` with `REQUEST_ID`; each status read consumes
 * the next entry of `statuses` and repeats the last one once they run out; the
 * result route answers `result`; the cancel answers `202`. `extra` overrides
 * any of that per request.
 *
 * `estimate` is the submit acceptance's cost quote, sent verbatim when given
 * and OMITTED by default — a server with the estimate switched off sends no
 * key at all, which is the shape every other test here wants.
 * `submitHeaders` rides on that same acceptance.
 */
function queueScript(options: {
  statuses: Record<string, unknown>[];
  result?: unknown;
  statusHeaders?: Record<string, string>;
  resultHeaders?: Record<string, string>;
  estimate?: unknown;
  submitHeaders?: Record<string, string>;
}) {
  let polls = 0;
  return (request: RecordedRequest) => {
    if (request.method === "POST" && request.path === SUBMIT_PATH) {
      const body: Record<string, unknown> = { request_id: REQUEST_ID, status: "IN_QUEUE" };
      if ("estimate" in options) body.estimate = options.estimate;
      return { status: 201, body, headers: options.submitHeaders };
    }
    if (request.method === "GET" && request.path === STATUS_PATH) {
      const index = Math.min(polls, options.statuses.length - 1);
      polls += 1;
      return {
        status: 200,
        body: options.statuses[index],
        headers: options.statusHeaders,
      };
    }
    if (request.method === "GET" && request.path === REQUEST_PATH) {
      return { status: 200, body: options.result ?? PAYLOAD, headers: options.resultHeaders };
    }
    if (request.method === "PUT" && request.path === CANCEL_PATH) {
      return { status: 202, body: { request_id: REQUEST_ID, status: "CANCELLATION_REQUESTED" } };
    }
    return { status: 404, body: { detail: `unscripted ${request.method} ${request.path}` } };
  };
}

const IN_QUEUE = { request_id: REQUEST_ID, status: "IN_QUEUE", queue_position: 3 };
const IN_PROGRESS = { request_id: REQUEST_ID, status: "IN_PROGRESS" };
const DONE = { request_id: REQUEST_ID, status: "COMPLETED" };

beforeEach(() => {
  vi.stubEnv(CREDENTIALS_ENV_VAR, undefined);
  config({ credentials: undefined, baseUrl: undefined });
});

afterEach(() => {
  config({ credentials: undefined, baseUrl: undefined });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the queued surface on the comfy.models namespace", () => {
  it("exposes submit, subscribe and handle beside run, all frozen", () => {
    expect(comfy.models.submit).toBeTypeOf("function");
    expect(comfy.models.subscribe).toBeTypeOf("function");
    expect(comfy.models.handle).toBeTypeOf("function");
    expect(Object.isFrozen(comfy.models)).toBe(true);
  });

  it("rejects with MissingCredentials before any request", async () => {
    const fetchSpy = forbidNetwork();
    await expect(comfy.models.submit(MODEL, {})).rejects.toBeInstanceOf(MissingCredentials);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("comfy.models.submit", () => {
  it("POSTs the native input to the model's `requests` collection", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE] });

      const input = { prompt: "a cat", seed: 7 };
      const handle = await comfy.models.submit(MODEL, input);

      expect(server.state.requests).toHaveLength(1);
      expect(server.state.requests[0].method).toBe("POST");
      expect(server.state.requests[0].path).toBe(SUBMIT_PATH);
      // No Comfy envelope: the body is the provider's own document.
      expect(JSON.parse(server.state.requests[0].body)).toEqual(input);
      expect(handle.requestId).toBe(REQUEST_ID);
      expect(handle.model).toBe(MODEL);
    });
  });

  it("accepts 200, 201 and 202 as an acceptance", async () => {
    for (const status of [200, 201, 202]) {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = () => ({ status, body: { request_id: REQUEST_ID } });
        const handle = await comfy.models.submit(MODEL, {});
        expect(handle.requestId, String(status)).toBe(REQUEST_ID);
      });
    }
  });

  it("mints a fresh Idempotency-Key per call", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({ status: 201, body: { request_id: REQUEST_ID } });

      await comfy.models.submit(MODEL, { prompt: "a cat" });
      await comfy.models.submit(MODEL, { prompt: "a cat" });

      expect(server.state.idempotencyKeys).toHaveLength(2);
      expect(server.state.idempotencyKeys[0]).not.toBe(server.state.idempotencyKeys[1]);
    });
  });

  it("reuses the one key across every retry inside a single call", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      // Two transport failures, then the acceptance — three attempts, one key,
      // so the retry replays the original acceptance rather than queueing a
      // second generation.
      server.state.resetTimes = 2;
      server.state.respond = () => ({ status: 201, body: { request_id: REQUEST_ID } });

      await comfy.models.submit(MODEL, {}, { retry: { baseDelayMs: 1 } });

      expect(server.state.idempotencyKeys).toHaveLength(3);
      expect(new Set(server.state.idempotencyKeys).size).toBe(1);
    });
  });

  it("lets idempotencyKey override the minted one", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({ status: 201, body: { request_id: REQUEST_ID } });
      await comfy.models.submit(MODEL, {}, { idempotencyKey: "chosen-by-the-caller" });
      expect(server.state.idempotencyKeys).toEqual(["chosen-by-the-caller"]);
    });
  });

  it("rejects with NotEnabled on a 403 not_enabled, and does not retry it", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({
        status: 403,
        errorType: "not_enabled",
        body: {
          detail: "Comfy Router does not run this model yet for this workspace.",
          error_type: "not_enabled",
        },
      });

      const err = (await comfy.models.submit(MODEL, {}).catch((e: unknown) => e)) as Error;

      expect(err).toBeInstanceOf(routerErrors.NotEnabled);
      expect(err).toBeInstanceOf(routerErrors.RouterError);
      // Terminal: one attempt, not a spent retry budget.
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("rejects when the acceptance names no usable request_id", async () => {
    const cases: unknown[] = [{}, { request_id: "" }, { request_id: 7 }, { request_id: "a/b" }];
    for (const body of cases) {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = () => ({ status: 201, body });
        const err = (await comfy.models.submit(MODEL, {}).catch((e: unknown) => e)) as ComfyError;
        expect(err, JSON.stringify(body)).toBeInstanceOf(ComfyError);
        expect(err.code).toBe("invalid_response");
      });
    }
  });

  it("rejects when the acceptance body is not a JSON object", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({ status: 201, body: [1, 2, 3] });
      const err = (await comfy.models.submit(MODEL, {}).catch((e: unknown) => e)) as ComfyError;
      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("invalid_response");
    });
  });

  it("refuses a malformed model ID and a non-object input locally", async () => {
    const fetchSpy = forbidNetwork();
    config({ credentials: CREDENTIAL });
    for (const bad of ["flux-pro", "", "a/b/c", "./x", "a/.."]) {
      await expect(comfy.models.submit(bad, {}), bad).rejects.toBeInstanceOf(TypeError);
    }
    for (const bad of [null, [1], "prompt"]) {
      await expect(
        comfy.models.submit(MODEL, bad as unknown as Record<string, unknown>),
      ).rejects.toBeInstanceOf(TypeError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("comfy.models.estimate", () => {
  const BASE = {
    currency: "USD",
    provider: "bfl",
    model: MODEL,
    pricing_as_of: "2026-10-01T12:00:00Z",
  };

  it("POSTs the native input to the model's estimate route, sending auth and no Idempotency-Key", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = { ...BASE, source: "exact", amount: "0.04", amount_cents: 4 };

      const input = { prompt: "a cat", seed: 7 };
      const quote = await comfy.models.estimate(MODEL, input);

      expect(server.state.requests).toHaveLength(1);
      expect(server.state.requests[0].method).toBe("POST");
      expect(server.state.requests[0].path).toBe(ESTIMATE_PATH);
      // No Comfy envelope on the way in either: the body is the model's own input.
      expect(JSON.parse(server.state.requests[0].body)).toEqual(input);
      // The route reserves no Idempotency-Key — it runs nothing to replay.
      expect(server.state.requests[0].idempotencyKey).toBeNull();
      expect(server.state.lastAuthorization).toBe(`Bearer ${CREDENTIAL}`);
      expect(quote).toMatchObject({ isExact: true, amount: "0.04", amountCents: 4 });
    });
  });

  it("sends model_provider as a query parameter when given, and no query at all when omitted", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = { ...BASE, source: "exact", amount: "0.04" };

      await comfy.models.estimate(MODEL, {}, { modelProvider: "fal" });
      expect(server.state.lastPath).toBe(`${ESTIMATE_PATH}?model_provider=fal`);

      await comfy.models.estimate(MODEL, {});
      expect(server.state.lastPath).toBe(ESTIMATE_PATH);
    });
  });

  it("reads an exact quote", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = {
        ...BASE,
        source: "exact",
        amount: "0.04",
        amount_cents: 4,
        credits: 8.44,
      };
      const quote = await comfy.models.estimate(MODEL, {});
      expect(quote).toMatchObject({
        source: "exact",
        isExact: true,
        isEstimated: false,
        isFree: false,
        isUnknown: false,
        amount: "0.04",
        amountCents: 4,
        credits: 8.44,
        warnings: null,
      });
      expect(Object.isFrozen(quote)).toBe(true);
    });
  });

  it("reads an estimated range with no amount", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = {
        ...BASE,
        source: "estimated",
        min_amount: "0.01",
        max_amount: "0.05",
      };
      const quote = await comfy.models.estimate(MODEL, {});
      expect(quote).toMatchObject({
        isEstimated: true,
        amount: null,
        minAmount: "0.01",
        maxAmount: "0.05",
      });
    });
  });

  it("reads a free quote, not unknown", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = { ...BASE, source: "free", amount: "0" };
      const quote = await comfy.models.estimate(MODEL, {});
      expect(quote).toMatchObject({ isFree: true, isUnknown: false, amount: "0" });
    });
  });

  it("reads an unknown quote with its reason", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = { ...BASE, source: "unknown", reason: "not_quotable" };
      const quote = await comfy.models.estimate(MODEL, {});
      expect(quote).toMatchObject({
        isUnknown: true,
        amount: null,
        reason: "not_quotable",
      });
    });
  });

  it("surfaces warnings set on the estimate route's own response", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = {
        ...BASE,
        source: "exact",
        amount: "0.04",
        warnings: [{ code: "setting_conflict", field: "body.duration", message: "clamped to 30s" }],
      };
      const quote = await comfy.models.estimate(MODEL, {});
      expect(quote.warnings).toEqual([
        { code: "setting_conflict", field: "body.duration", message: "clamped to 30s" },
      ]);
    });
  });

  it("retries a transport failure, since nothing is dispatched and nothing can be charged twice", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.resetTimes = 1;
      server.state.body = { ...BASE, source: "exact", amount: "0.04" };
      const quote = await comfy.models.estimate(MODEL, {}, { retry: { baseDelayMs: 1 } });
      expect(quote.isExact).toBe(true);
      expect(server.state.requestCount).toBe(2);
      // Confirmed by the absence of a key above too, but worth it explicitly:
      // a retried estimate sends no Idempotency-Key on any attempt.
      expect(server.state.idempotencyKeys).toEqual([]);
    });
  });

  it("rejects with InvalidInput on a 422 model validation failure, the same detail[] shape run's 422 carries", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 422;
      server.state.errorType = "invalid_input";
      server.state.body = {
        detail: [{ loc: ["body", "duration"], msg: "field required", type: "missing" }],
      };
      const err = (await comfy.models.estimate(MODEL, {}).catch((e: unknown) => e)) as InstanceType<
        typeof routerErrors.InvalidInput
      >;
      expect(err).toBeInstanceOf(routerErrors.InvalidInput);
      expect(err.detail).toEqual([
        { loc: ["body", "duration"], msg: "field required", type: "missing" },
      ]);
      // Not retried: a 422 is the server's considered verdict about this body.
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("rejects with NotEnabled on a 403 not_enabled, and does not retry it", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 403;
      server.state.errorType = "not_enabled";
      server.state.body = {
        detail: "estimates are switched off for this deployment",
        error_type: "not_enabled",
      };
      const err = (await comfy.models.estimate(MODEL, {}).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(routerErrors.NotEnabled);
      expect(err.message).toBe("estimates are switched off for this deployment");
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("rejects with Unauthorized on a 401", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 401;
      server.state.errorType = "unauthorized";
      server.state.body = { detail: "missing credential", error_type: "unauthorized" };
      const err = (await comfy.models.estimate(MODEL, {}).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(routerErrors.Unauthorized);
    });
  });

  it("rejects with ModelNotFound on a 404", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 404;
      server.state.errorType = "model_not_found";
      server.state.body = { detail: "no such model", error_type: "model_not_found" };
      const err = (await comfy.models.estimate(MODEL, {}).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(routerErrors.ModelNotFound);
    });
  });

  it("rejects with RateLimited on a 429, carrying Retry-After, and does not retry it", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 429;
      server.state.errorType = "rate_limited";
      server.state.retryAfter = "3";
      server.state.body = { detail: "slow down", error_type: "rate_limited" };
      const err = (await comfy.models.estimate(MODEL, {}).catch((e: unknown) => e)) as InstanceType<
        typeof routerErrors.RateLimited
      >;
      expect(err).toBeInstanceOf(routerErrors.RateLimited);
      expect(err.retryAfter).toBe(3);
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("raises invalid_response rather than a fake zero quote on a malformed 200", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = { not: "a cost estimate" };
      const err = (await comfy.models.estimate(MODEL, {}).catch((e: unknown) => e)) as ComfyError;
      expect(err).toBeInstanceOf(ComfyError);
      expect(err).not.toBeInstanceOf(routerErrors.RouterError);
      expect(err.code).toBe("invalid_response");
    });
  });

  it("waits out the Retry-After a capacity 503 names before asking again", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      const times: number[] = [];
      server.state.respond = () => {
        times.push(Date.now());
        if (times.length === 1)
          return {
            status: 503,
            headers: { "Retry-After": "1" },
            errorType: "service_unavailable",
            body: { detail: "busy" },
          };
        return { status: 200, body: { ...BASE, source: "exact", amount: "0.04" } };
      };
      const quote = await comfy.models.estimate(MODEL, {}, { retry: { baseDelayMs: 1 } });
      expect(quote.isExact).toBe(true);
      expect(times).toHaveLength(2);
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(900);
    });
  });

  it("raises a capacity 503 at once when its Retry-After does not fit the deadline", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({
        status: 503,
        headers: { "Retry-After": "30" },
        errorType: "service_unavailable",
        body: { detail: "busy" },
      });
      await expect(
        comfy.models.estimate(MODEL, {}, { timeoutMs: 5_000, retry: { baseDelayMs: 1 } }),
      ).rejects.toBeInstanceOf(routerErrors.ServiceUnavailable);
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("raises the 503, not a timeout, when waiting it out would leave no usable time", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      // The wait itself fits the deadline; the request after it would not.
      server.state.respond = () => ({
        status: 503,
        headers: { "Retry-After": "1" },
        errorType: "service_unavailable",
        body: { detail: "busy" },
      });
      const err = (await comfy.models
        .estimate(MODEL, {}, { timeoutMs: 1_500 })
        .catch((e: unknown) => e)) as InstanceType<typeof routerErrors.ServiceUnavailable>;
      expect(err).toBeInstanceOf(routerErrors.ServiceUnavailable);
      expect(err.retryAfter).toBe(1);
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("raises the 503 when the deadline expires while its error body is streaming", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 503;
      server.state.errorType = "service_unavailable";
      server.state.retryAfter = "1";
      server.state.stallBody = true;
      const err = (await comfy.models
        .estimate(MODEL, {}, { timeoutMs: 300 })
        .catch((e: unknown) => e)) as InstanceType<typeof routerErrors.ServiceUnavailable>;
      expect(err).toBeInstanceOf(routerErrors.ServiceUnavailable);
      expect(err.retryAfter).toBe(1);
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("raises a terminal 403 once when its error body's connection drops", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 403;
      server.state.errorType = "forbidden";
      server.state.dropBodyTimes = 5;
      const err = (await comfy.models
        .estimate(MODEL, {}, { retry: { baseDelayMs: 1 } })
        .catch((e: unknown) => e)) as InstanceType<typeof routerErrors.Forbidden>;
      expect(err).toBeInstanceOf(routerErrors.Forbidden);
      expect(err.httpStatus).toBe(403);
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("raises an unretried 503 with its Retry-After when its error body's connection drops", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 503;
      server.state.errorType = "service_unavailable";
      server.state.retryAfter = "2";
      server.state.dropBodyTimes = 5;
      const err = (await comfy.models
        .estimate(MODEL, {}, { retry: false })
        .catch((e: unknown) => e)) as InstanceType<typeof routerErrors.ServiceUnavailable>;
      expect(err).toBeInstanceOf(routerErrors.ServiceUnavailable);
      expect(err.retryAfter).toBe(2);
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("still retries a 200 whose body's connection drops", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.dropBodyTimes = 1;
      server.state.body = { ...BASE, source: "exact", amount: "0.04" };
      const quote = await comfy.models.estimate(MODEL, {}, { retry: { baseDelayMs: 1 } });
      expect(quote.isExact).toBe(true);
      expect(server.state.requestCount).toBe(2);
    });
  });

  it("still times out when the deadline expires while a 200's body is streaming", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.stallBody = true;
      await expect(comfy.models.estimate(MODEL, {}, { timeoutMs: 300 })).rejects.toMatchObject({
        code: "request_timeout",
      });
    });
  });

  it("keeps the caller's abort reason while an error body is streaming", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 503;
      server.state.errorType = "service_unavailable";
      server.state.stallBody = true;
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      setTimeout(() => controller.abort(reason), 100);
      await expect(
        comfy.models.estimate(
          MODEL,
          {},
          { timeoutMs: 5_000, retry: false, signal: controller.signal },
        ),
      ).rejects.toBe(reason);
    });
  });

  it("raises a 5xx, not a timeout, when its backoff would leave no usable time", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 500;
      server.state.errorType = "internal_error";
      server.state.body = { detail: "boom" };
      await expect(
        comfy.models.estimate(MODEL, {}, { timeoutMs: 900, retry: { baseDelayMs: 1 } }),
      ).rejects.toBeInstanceOf(routerErrors.InternalError);
      expect(server.state.requestCount).toBe(1);
    });
  });

  it("rejects a spent deadline without sending, an earlier abort winning", async () => {
    const fetchSpy = forbidNetwork();
    config({ credentials: CREDENTIAL });
    await expect(comfy.models.estimate(MODEL, {}, { timeoutMs: 0 })).rejects.toMatchObject({
      code: "request_timeout",
    });
    const reason = new Error("caller stopped");
    await expect(
      comfy.models.estimate(MODEL, {}, { timeoutMs: 0, signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("names the estimate, not a queue, when a 2xx is not a readable answer", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 202;
      server.state.body = { ...BASE, source: "exact", amount: "0.04" };
      const err = (await comfy.models.estimate(MODEL, {}).catch((e: unknown) => e)) as ComfyError;
      expect(err.code).toBe("invalid_response");
      expect(err.message).toContain("models.estimate");
      expect(err.message).not.toContain("queue");
    });
  });

  it("rejects with Forbidden, not NotEnabled, on a 403 forbidden", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.status = 403;
      server.state.errorType = "forbidden";
      server.state.body = { detail: "no access to this model", error_type: "forbidden" };
      const err = (await comfy.models.estimate(MODEL, {}).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(routerErrors.Forbidden);
      expect(err).not.toBeInstanceOf(routerErrors.NotEnabled);
    });
  });

  it("enforces a timeoutMs under the queue's one-second request floor", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = { ...BASE, source: "exact", amount: "0.04" };
      // Longer than the deadline and well inside the floor: a floored request
      // would wait this out and resolve.
      server.state.delayMs = 400;
      const err = (await comfy.models
        .estimate(MODEL, {}, { timeoutMs: 50 })
        .catch((e: unknown) => e)) as ComfyError;
      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("request_timeout");
      // Nothing is queued, so the message must not send the caller to the queue.
      expect(err.message).toContain("models.estimate");
      expect(err.message).not.toContain("queue");
    });
  });

  it("rejects with the caller's own abort reason, not a deadline error", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.body = { ...BASE, source: "exact", amount: "0.04" };
      server.state.delayMs = 400;
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      setTimeout(() => controller.abort(reason), 20);
      await expect(
        comfy.models.estimate(MODEL, {}, { timeoutMs: 300, signal: controller.signal }),
      ).rejects.toBe(reason);
    });
  });

  it("refuses a malformed model ID and a non-object input locally", async () => {
    const fetchSpy = forbidNetwork();
    config({ credentials: CREDENTIAL });
    for (const bad of ["flux-pro", "", "a/b/c", "./x", "a/.."]) {
      await expect(comfy.models.estimate(bad, {}), bad).rejects.toBeInstanceOf(TypeError);
    }
    for (const bad of [null, [1], "prompt"]) {
      await expect(
        comfy.models.estimate(MODEL, bad as unknown as Record<string, unknown>),
      ).rejects.toBeInstanceOf(TypeError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("RequestHandle.estimate", () => {
  const BASE = {
    currency: "USD",
    provider: "bfl",
    model: MODEL,
    pricing_as_of: "2026-10-01T12:00:00Z",
  };

  async function submitWith(
    estimate: unknown,
    submitHeaders?: Record<string, string>,
  ): Promise<RequestHandle> {
    return await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE], estimate, submitHeaders });
      return await comfy.models.submit(MODEL, { prompt: "a cat" });
    });
  }

  it("reads an exact quote, keeping the dollar figure as a string", async () => {
    const wire = {
      ...BASE,
      source: "exact",
      amount: "0.04",
      amount_cents: 4,
      credits: 8.44,
    };
    const handle = await submitWith(wire);
    expect(handle.estimate).toEqual({
      source: "exact",
      isExact: true,
      isEstimated: false,
      isFree: false,
      isUnknown: false,
      currency: "USD",
      provider: "bfl",
      model: MODEL,
      pricingAsOf: "2026-10-01T12:00:00Z",
      amount: "0.04",
      minAmount: null,
      maxAmount: null,
      amountCents: 4,
      minAmountCents: null,
      maxAmountCents: null,
      credits: 8.44,
      reason: null,
      warnings: null,
      raw: wire,
    });
    expect(Object.isFrozen(handle.estimate)).toBe(true);
  });

  it("reads an estimated quote as a range with no amount", async () => {
    const handle = await submitWith({
      ...BASE,
      source: "estimated",
      min_amount: "0.00000001",
      max_amount: "0.12",
      min_amount_cents: 0.000001,
      max_amount_cents: 12,
    });
    expect(handle.estimate).toMatchObject({
      source: "estimated",
      isExact: false,
      isEstimated: true,
      isFree: false,
      isUnknown: false,
      amount: null,
      minAmount: "0.00000001",
      maxAmount: "0.12",
      minAmountCents: 0.000001,
      maxAmountCents: 12,
    });
  });

  it("compares an estimated range's bounds as exact decimals, not as written", async () => {
    // Equal bounds are a range of one figure; a longer string is not a larger
    // one; and trailing or leading zeros do not move a figure.
    for (const [min, max] of [
      ["0.1", "0.10"],
      ["0.10", "0.1"],
      ["9.99999999", "10"],
      ["010", "10.5"],
      ["0.1", "0.100000001"],
      [`0.${"0".repeat(100_000)}1`, "0.1"],
    ]) {
      const handle = await submitWith({
        ...BASE,
        source: "estimated",
        min_amount: min,
        max_amount: max,
      });
      expect(handle.estimate, `${min}–${max}`).toMatchObject({
        isEstimated: true,
        minAmount: min,
        maxAmount: max,
      });
    }
  });

  it("accepts cents that restate their dollar figure up to Router's eighth decimal", async () => {
    // The cents are unrounded, the dollars rounded to eight decimals with the
    // trailing zeros dropped — and a sub-cent charge rounded up rather than
    // shown as "0".
    for (const [dollars, cents] of [
      ["0.07", 7],
      ["0.12345678", 12.3456784],
      ["0.00000001", 0.0000004],
      ["0.070000000000000000", 7],
    ] as const) {
      const handle = await submitWith({
        ...BASE,
        source: "estimated",
        min_amount: dollars,
        max_amount: dollars,
        min_amount_cents: cents,
        max_amount_cents: cents,
      });
      expect(handle.estimate, `${dollars} = ${cents}¢`).toMatchObject({
        minAmountCents: cents,
        maxAmountCents: cents,
      });
    }
  });

  it("reads a free quote as free, not unknown", async () => {
    const handle = await submitWith({ ...BASE, source: "free", amount: "0", amount_cents: 0 });
    expect(handle.estimate).toMatchObject({
      source: "free",
      isExact: false,
      isEstimated: false,
      isFree: true,
      isUnknown: false,
      amount: "0",
      amountCents: 0,
    });
  });

  it("reads a free quote with no charge fields as free", async () => {
    const handle = await submitWith({ ...BASE, source: "free", amount: "0" });
    expect(handle.estimate).toMatchObject({
      isFree: true,
      amount: "0",
      amountCents: null,
      credits: null,
    });
  });

  it("reads an unknown quote with its reason", async () => {
    for (const reason of ["not_quotable", "unpriced_model", "byok", "pricing_unavailable"]) {
      const handle = await submitWith({ ...BASE, source: "unknown", reason });
      expect(handle.estimate, reason).toMatchObject({
        source: "unknown",
        isExact: false,
        isEstimated: false,
        isFree: false,
        isUnknown: true,
        amount: null,
        reason,
      });
    }
  });

  it("reads an unrecognised source as unknown, keeping the value verbatim", async () => {
    const handle = await submitWith({ ...BASE, source: "provisional", amount: "0.04" });
    expect(handle.estimate).toMatchObject({
      source: "provisional",
      isExact: false,
      isEstimated: false,
      isUnknown: true,
      // Still reported — the field is data — but `isUnknown` is what says not
      // to trust it.
      amount: "0.04",
    });
  });

  it("is null when the acceptance carries no estimate", async () => {
    const handle = await submitWith(undefined);
    expect(handle.estimate).toBeNull();
    // And with the key absent altogether, the default shape.
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE] });
      const absent = await comfy.models.submit(MODEL, {});
      expect(absent.estimate).toBeNull();
    });
  });

  it("is null for a malformed estimate, and the submit still succeeds", async () => {
    const malformed: unknown[] = [
      null,
      "0.04",
      [BASE],
      { ...BASE },
      { ...BASE, source: "" },
      { ...BASE, source: 1 },
      { source: "exact", amount: "0.04" },
      { ...BASE, source: "exact", currency: 1 },
      { ...BASE, source: "exact", pricing_as_of: null },
      { ...BASE, source: "exact", amount: 0.04 },
      { ...BASE, source: "exact", amount: "0.04", amount_cents: "4" },
      { ...BASE, source: "exact", amount: "0.04", credits: "8.44" },
      { ...BASE, source: "estimated", min_amount: 0, max_amount: "1" },
      { ...BASE, source: "unknown", reason: 7 },
      // The figure the source promises is missing.
      { ...BASE, source: "exact" },
      { ...BASE, source: "exact", amount: null, amount_cents: 4 },
      { ...BASE, source: "estimated", min_amount: "0.01" },
      { ...BASE, source: "estimated", max_amount: "0.05" },
      // A reversed range: the lower bound is above the upper one.
      { ...BASE, source: "estimated", min_amount: "0.08", max_amount: "0.02" },
      { ...BASE, source: "estimated", min_amount: "10", max_amount: "9.99999999" },
      { ...BASE, source: "estimated", min_amount: "0.100000001", max_amount: "0.1" },
      // Reversed past a `number`'s precision: both read as the same double.
      { ...BASE, source: "estimated", min_amount: "0.10000000000000000001", max_amount: "0.1" },
      // Dollar bounds in order, but the cents bounds reversed.
      {
        ...BASE,
        source: "estimated",
        min_amount: "0.01",
        max_amount: "0.05",
        min_amount_cents: 5,
        max_amount_cents: 1,
      },
      // Cents that do not restate the dollar figure beside them.
      {
        ...BASE,
        source: "estimated",
        min_amount: "0.01",
        max_amount: "0.05",
        min_amount_cents: 100,
        max_amount_cents: 500,
      },
      {
        ...BASE,
        source: "estimated",
        min_amount: "0.01",
        max_amount: "0.05",
        max_amount_cents: 6.1,
      },
      { ...BASE, source: "exact", amount: "0.04", amount_cents: 400 },
      // Fewer written digits are dropped zeros, not coarser rounding: "1" is
      // 1.00000000, so 199 cents is a different figure, as is 5 beside "0.04".
      { ...BASE, source: "exact", amount: "1", amount_cents: 199 },
      { ...BASE, source: "exact", amount: "0.04", amount_cents: 5 },
      {
        ...BASE,
        source: "estimated",
        min_amount: "1",
        max_amount: "2",
        min_amount_cents: 100.5,
        max_amount_cents: 200,
      },
      // A negative cents or credits figure.
      {
        ...BASE,
        source: "estimated",
        min_amount: "0.01",
        max_amount: "0.05",
        min_amount_cents: -500,
        max_amount_cents: -1,
      },
      { ...BASE, source: "unknown", reason: "byok", amount_cents: -4 },
      { ...BASE, source: "exact", amount: "0.04", amount_cents: 4, credits: -8.44 },
      // A `free` quote without its "0", or carrying a charge.
      { ...BASE, source: "free" },
      { ...BASE, source: "free", amount: "0.04" },
      { ...BASE, source: "free", amount: "0", amount_cents: 4 },
      { ...BASE, source: "free", amount: "0", credits: 8.44 },
      // A dollar figure that is not a decimal numeral.
      { ...BASE, source: "exact", amount: "" },
      { ...BASE, source: "exact", amount: " " },
      { ...BASE, source: "exact", amount: "abc" },
      { ...BASE, source: "exact", amount: "1e-2" },
      { ...BASE, source: "exact", amount: "-0.04" },
      { ...BASE, source: "estimated", min_amount: "0.01", max_amount: "$0.05" },
    ];
    for (const estimate of malformed) {
      const handle = await submitWith(estimate);
      expect(handle.requestId, JSON.stringify(estimate)).toBe(REQUEST_ID);
      expect(handle.estimate, JSON.stringify(estimate)).toBeNull();
    }
  });

  it("keeps an unrecognised spelling of source unrecognised rather than trimming it", async () => {
    const handle = await submitWith({ ...BASE, source: " exact ", amount: "0.04" });
    expect(handle.estimate).toMatchObject({
      source: " exact ",
      isExact: false,
      isEstimated: false,
      isUnknown: true,
    });
  });

  it("holds raw as a frozen copy, not the decoded body itself", () => {
    const wire = { ...BASE, source: "exact", amount: "0.04" };
    const estimate = costEstimateOf(wire);
    expect(estimate?.raw).toEqual(wire);
    expect(estimate?.raw).not.toBe(wire);
    expect(Object.isFrozen(estimate?.raw)).toBe(true);
    expect(Object.isFrozen(wire)).toBe(false);
  });

  it("freezes raw.warnings and its records, keeping a malformed entry as sent", () => {
    const warning = { code: "setting_conflict", field: "body.duration", message: "clamped" };
    const wire = {
      ...BASE,
      source: "exact",
      amount: "0.04",
      warnings: [warning, { code: "missing_field" }, "not an object"],
    };
    const raw = costEstimateOf(wire)?.raw;
    expect(raw).toEqual(wire);
    const entries = raw?.warnings as unknown[];
    expect(Object.isFrozen(entries)).toBe(true);
    expect(Object.isFrozen(entries[0])).toBe(true);
    expect(Object.isFrozen(entries[1])).toBe(true);
    // The decoded body itself is left alone.
    expect(Object.isFrozen(wire.warnings)).toBe(false);
    expect(Object.isFrozen(warning)).toBe(false);
  });

  it("reads a non-finite number as malformed, and never throws on any input", () => {
    // Not reachable over JSON, so asserted on the reader directly.
    for (const credits of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(costEstimateOf({ ...BASE, source: "exact", amount: "0.04", credits })).toBeNull();
    }
    for (const value of [undefined, 0, true, Symbol("x"), () => 1, new Date()]) {
      expect(() => costEstimateOf(value)).not.toThrow();
    }
  });

  it("reads warnings into camelCase, and null when the field is absent", () => {
    const withWarnings = costEstimateOf({
      ...BASE,
      source: "exact",
      amount: "0.04",
      warnings: [{ code: "setting_conflict", field: "body.duration", message: "clamped to 30s" }],
    });
    expect(withWarnings?.warnings).toEqual([
      { code: "setting_conflict", field: "body.duration", message: "clamped to 30s" },
    ]);
    expect(Object.isFrozen(withWarnings?.warnings)).toBe(true);

    expect(costEstimateOf({ ...BASE, source: "exact", amount: "0.04" })?.warnings).toBeNull();
    expect(
      costEstimateOf({ ...BASE, source: "exact", amount: "0.04", warnings: null })?.warnings,
    ).toBeNull();
    expect(
      costEstimateOf({ ...BASE, source: "exact", amount: "0.04", warnings: [] })?.warnings,
    ).toEqual([]);
  });

  it("drops a malformed warning entry rather than failing the whole quote", () => {
    const estimate = costEstimateOf({
      ...BASE,
      source: "exact",
      amount: "0.04",
      warnings: [
        { code: "setting_conflict", field: "body.duration", message: "clamped to 30s" },
        null,
        "not an object",
        { code: "missing_field" },
        { code: "", field: "body.x", message: "blank code" },
      ],
    });
    expect(estimate?.warnings).toEqual([
      { code: "setting_conflict", field: "body.duration", message: "clamped to 30s" },
    ]);
  });

  it("keeps the quote, with null warnings, when warnings is present but not an array", () => {
    for (const warnings of ["not an array", { code: "setting_conflict" }, 7]) {
      const estimate = costEstimateOf({ ...BASE, source: "exact", amount: "0.04", warnings });
      const label = JSON.stringify(warnings);
      expect(estimate, label).toMatchObject({ isExact: true, amount: "0.04", warnings: null });
      expect(estimate?.raw.warnings, label).toEqual(warnings);
      expect(Object.isFrozen(estimate?.raw.warnings), label).toBe(true);
      expect(Object.isFrozen(warnings), label).toBe(typeof warnings !== "object");
    }
  });

  it("is null on an idempotent replay, even if the body carries one", async () => {
    const handle = await submitWith(
      { ...BASE, source: "exact", amount: "0.04" },
      { "Idempotent-Replayed": "true" },
    );
    expect(handle.requestId).toBe(REQUEST_ID);
    expect(handle.estimate).toBeNull();
  });

  it("is null on a handle rebuilt by comfy.models.handle", () => {
    forbidNetwork();
    config({ credentials: CREDENTIAL });
    expect(comfy.models.handle(MODEL, REQUEST_ID).estimate).toBeNull();
  });
});

describe("RequestHandle.droppedParams", () => {
  const DROPPED = [
    "moderation (fal applies its own, non-configurable safety filtering)",
    "seed (not supported by this provider)",
  ];

  async function submitWith(submitHeaders?: Record<string, string>): Promise<RequestHandle> {
    return await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE], submitHeaders });
      return await comfy.models.submit(MODEL, { prompt: "a cat" });
    });
  }

  it("reads the acceptance's X-Comfy-Router-Dropped-Params as a JSON array, commas intact", async () => {
    const handle = await submitWith({ "X-Comfy-Router-Dropped-Params": JSON.stringify(DROPPED) });
    expect(handle.droppedParams).toEqual(DROPPED);
    expect(Object.isFrozen(handle.droppedParams)).toBe(true);
  });

  it("keeps a header that is not a JSON array of strings as one entry, as run does", async () => {
    const handle = await submitWith({ "X-Comfy-Router-Dropped-Params": "seed, moderation" });
    expect(handle.droppedParams).toEqual(["seed, moderation"]);
  });

  it("is null when the acceptance carries no header", async () => {
    expect((await submitWith()).droppedParams).toBeNull();
  });

  it("is read off an idempotent replay too, unlike the estimate", async () => {
    // A replayed acceptance still carries the header, and the handle reports
    // what THAT response said — Router may recompute it on replay, so it is
    // not promised to be the original submission's disclosure.
    const handle = await submitWith({
      "X-Comfy-Router-Dropped-Params": JSON.stringify(DROPPED),
      "Idempotent-Replayed": "true",
    });
    expect(handle.droppedParams).toEqual(DROPPED);
  });

  it("is null on a handle rebuilt by comfy.models.handle", () => {
    forbidNetwork();
    config({ credentials: CREDENTIAL });
    expect(comfy.models.handle(MODEL, REQUEST_ID).droppedParams).toBeNull();
  });

  it("reaches the result get() returns, and so subscribe()'s", async () => {
    // The result route never carries the header, so without the acceptance's
    // disclosure a subscribe caller would always read `null`.
    const submitHeaders = { "X-Comfy-Router-Dropped-Params": JSON.stringify(DROPPED) };
    const [collected, subscribed] = await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE], submitHeaders });
      const handle = await comfy.models.submit(MODEL, { prompt: "a cat" });
      const viaCollect = await handle.get();
      server.state.respond = queueScript({ statuses: [DONE], submitHeaders });
      return [viaCollect, await comfy.models.subscribe(MODEL, { prompt: "a cat" })];
    });
    expect(collected.droppedParams).toEqual(DROPPED);
    expect(subscribed.droppedParams).toEqual(DROPPED);
  });

  it("lets the result route's own header win over the acceptance's", async () => {
    const result = await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [DONE],
        submitHeaders: { "X-Comfy-Router-Dropped-Params": JSON.stringify(DROPPED) },
        resultHeaders: { "X-Comfy-Router-Dropped-Params": JSON.stringify(["seed"]) },
      });
      return await (await comfy.models.submit(MODEL, { prompt: "a cat" })).get();
    });
    expect(result.droppedParams).toEqual(["seed"]);
  });
});

describe("a submit refused 402 budget_exceeded", () => {
  const BUDGET = {
    id: "bud_1",
    scope_kind: "workspace",
    scope_id: "ws_1",
    mode: "hard",
    limit_micro_usd: 5_000_000,
    spent_micro_usd: 5_000_000,
    limit_credits: 1055,
    spent_credits: 1055,
    resets_at: "2026-12-01T00:00:00Z",
    set_by: "owner",
  };

  async function refuse(body: Record<string, unknown>): Promise<routerErrors.BudgetExceeded> {
    return await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({
        status: 402,
        errorType: "budget_exceeded",
        body: {
          detail: "A hard spend cap has been reached.",
          error_type: "budget_exceeded",
          ...body,
        },
      });
      const err: unknown = await comfy.models.submit(MODEL, {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(routerErrors.BudgetExceeded);
      // Terminal: the cap stays reached, so a re-send is refused the same way.
      expect(server.state.requestCount).toBe(1);
      return err as routerErrors.BudgetExceeded;
    });
  }

  it("carries the body's budget and blocking_budgets, camelCased", async () => {
    const err = await refuse({ budget: BUDGET, blocking_budgets: [BUDGET] });
    const expected = {
      id: "bud_1",
      scopeKind: "workspace",
      scopeId: "ws_1",
      mode: "hard",
      limitMicroUsd: 5_000_000,
      spentMicroUsd: 5_000_000,
      limitCredits: 1055,
      spentCredits: 1055,
      resetsAt: "2026-12-01T00:00:00Z",
      setBy: "owner",
    };
    expect(err.budget).toEqual(expected);
    expect(err.blockingBudgets).toEqual([expected]);
  });

  it("is undefined and empty when the body carries no budget detail", async () => {
    const err = await refuse({});
    expect(err.budget).toBeUndefined();
    expect(err.blockingBudgets).toEqual([]);
  });
});

describe("comfy.models.submit stamps the Idempotency-Key onto every failure", () => {
  it("stamps a raw transport failure, preserving its TypeError identity", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.resetTimes = 1; // socket destroyed mid-request — no status at all

      const err = (await comfy.models
        .submit(MODEL, {}, { retry: false, idempotencyKey: "k-transport" })
        .catch((e: unknown) => e)) as TypeError & Record<string, unknown>;

      expect(err).toBeInstanceOf(TypeError);
      expect(err.message).toBe("fetch failed"); // identity + message untouched
      expect(err.idempotencyKey).toBe("k-transport");
      expect(err.requestId).toBeNull();
      expect(err.retryAfter).toBeNull();
    });
  });

  it("stamps an already-aborted signal's AbortError", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      const controller = new AbortController();
      controller.abort();

      const err = (await comfy.models
        .submit(MODEL, {}, { signal: controller.signal, idempotencyKey: "k-abort" })
        .catch((e: unknown) => e)) as Error & Record<string, unknown>;

      expect(err).not.toBeInstanceOf(ComfyError);
      expect(err.name).toBe("AbortError");
      expect(err.idempotencyKey).toBe("k-abort");
    });
  });

  it("gives concurrent submits sharing one AbortController their OWN key", async () => {
    // Same hazard as `models.run`: one already-aborted signal is the reason
    // object BOTH calls reject with, so stamping it in place would let the
    // first call decide the key the second one reads.
    await withRouterStub(async (server) => {
      useStub(server);
      const controller = new AbortController();
      controller.abort();

      const [a, b] = (await Promise.all([
        comfy.models
          .submit(MODEL, {}, { signal: controller.signal, idempotencyKey: "k-one" })
          .catch((e: unknown) => e),
        comfy.models
          .submit(MODEL, {}, { signal: controller.signal, idempotencyKey: "k-two" })
          .catch((e: unknown) => e),
      ])) as (Error & Record<string, unknown>)[];

      expect(a.name).toBe("AbortError");
      expect(b.name).toBe("AbortError");
      expect(a.idempotencyKey).toBe("k-one");
      expect(b.idempotencyKey).toBe("k-two");
      expect((controller.signal.reason as Record<string, unknown>).idempotencyKey).toBeUndefined();
    });
  });

  it("stamps the RouterError a bare 502 decodes to", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({
        status: 502,
        errorType: "provider_error",
        body: { detail: "bad gateway", error_type: "provider_error" },
      });

      const err = (await comfy.models
        .submit(MODEL, {}, { retry: false, idempotencyKey: "k-502" })
        .catch((e: unknown) => e)) as routerErrors.RouterError;

      expect(err).toBeInstanceOf(routerErrors.ProviderError);
      expect(err).toBeInstanceOf(routerErrors.RouterError);
      expect(err.httpStatus).toBe(502);
      expect(err.idempotencyKey).toBe("k-502");
    });
  });

  it("stamps the request_timeout ComfyError a spent deadline raises", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.hang = true; // never answers, so the deadline is what ends the call

      const err = (await comfy.models
        .submit(MODEL, {}, { timeoutMs: 50, retry: false, idempotencyKey: "k-timeout" })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("request_timeout");
      expect(err.idempotencyKey).toBe("k-timeout");
    });
  });
});

describe("RequestHandle.status", () => {
  it("GETs the status route once and reports what the queue said", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [IN_QUEUE],
        statusHeaders: { "Retry-After": "2" },
      });

      const handle = await comfy.models.submit(MODEL, {});
      const update = await handle.status();

      expect(server.state.requests[1].method).toBe("GET");
      expect(server.state.requests[1].path).toBe(STATUS_PATH);
      expect(update.status).toBe("IN_QUEUE");
      expect(update.completed).toBe(false);
      expect(update.queuePosition).toBe(3);
      expect(update.errorType).toBeNull();
      expect(update.retryAfterMs).toBe(2_000);
      expect(update.requestId).toBe(REQUEST_ID);
      expect(update.raw).toEqual(IN_QUEUE);
    });
  });

  it("reports a completion's error_type as data rather than raising", async () => {
    // `status()` is the read a caller uses to LOOK. The raising belongs to
    // `get()`, which is the one that hands back a result.
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [{ ...DONE, error_type: "content_policy_violation" }],
      });

      const update = await comfy.models.handle(MODEL, REQUEST_ID).status();

      expect(update.completed).toBe(true);
      expect(update.errorType).toBe("content_policy_violation");
    });
  });

  it("rejects on a status body that is not a JSON object", async () => {
    for (const body of [[1, 2], "not json at all", 7]) {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = () => ({ status: 200, body });
        const err = (await comfy.models
          .handle(MODEL, REQUEST_ID)
          .status()
          .catch((e: unknown) => e)) as ComfyError;
        expect(err, JSON.stringify(body)).toBeInstanceOf(ComfyError);
        expect(err.code).toBe("invalid_response");
      });
    }
  });

  it("rejects on a status body that names no status", async () => {
    // Treating it as "not yet terminal" would poll a `200 {}` forever.
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({ status: 200, body: { request_id: REQUEST_ID } });
      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .status()
        .catch((e: unknown) => e)) as ComfyError;
      expect(err.code).toBe("invalid_response");
    });
  });

  it("ignores a queue_position that is not an integer", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({
        status: 200,
        body: { status: "IN_QUEUE", queue_position: "3" },
      });
      const update = await comfy.models.handle(MODEL, REQUEST_ID).status();
      expect(update.queuePosition).toBeNull();
    });
  });
});

describe("RequestHandle.events", () => {
  it("yields the first observation, every change, and the completion", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [
          IN_QUEUE,
          IN_QUEUE, // unchanged — not yielded
          { ...IN_QUEUE, queue_position: 1 },
          IN_PROGRESS,
          DONE,
        ],
      });

      const handle = comfy.models.handle(MODEL, REQUEST_ID);
      const seen: (string | number | null)[][] = [];
      for await (const update of handle.events()) {
        seen.push([update.status, update.queuePosition]);
      }

      expect(seen).toEqual([
        ["IN_QUEUE", 3],
        ["IN_QUEUE", 1],
        ["IN_PROGRESS", null],
        ["COMPLETED", null],
      ]);
      // Five polls, four yields: the repeat of an unchanged update is polled
      // and then dropped rather than redrawing a caller's progress bar.
      expect(server.state.requestCount).toBe(5);
    }, 30_000);
  }, 30_000);

  it("does not raise for a completion carrying an error_type", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [{ ...DONE, error_type: "provider_error" }],
      });
      const seen = [];
      for await (const update of comfy.models.handle(MODEL, REQUEST_ID).events()) {
        seen.push(update.errorType);
      }
      expect(seen).toEqual(["provider_error"]);
    });
  });

  it("treats a status this release has never heard of as not yet terminal", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [{ request_id: REQUEST_ID, status: "WARMING_UP" }, DONE],
      });
      const seen: string[] = [];
      for await (const update of comfy.models.handle(MODEL, REQUEST_ID).events()) {
        seen.push(update.status);
      }
      expect(seen).toEqual(["WARMING_UP", "COMPLETED"]);
    }, 30_000);
  }, 30_000);

  it("always makes the first poll, so timeoutMs: 0 reads `look once`", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [IN_QUEUE] });

      const seen: string[] = [];
      const err = await (async () => {
        try {
          for await (const update of comfy.models
            .handle(MODEL, REQUEST_ID)
            .events({ timeoutMs: 0 })) {
            seen.push(update.status);
          }
          return null;
        } catch (e: unknown) {
          return e as ComfyError;
        }
      })();

      expect(seen).toEqual(["IN_QUEUE"]);
      expect(server.state.requestCount).toBe(1);
      expect(err?.code).toBe("request_timeout");
    });
  });

  it("bounds the poll requests themselves, not only the pauses", async () => {
    // The server never answers, so nothing here is a pause: if `timeoutMs`
    // only covered the sleeps between polls, this would hang until the
    // per-request default rather than reject at the bound.
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.hang = true;

      const startedAt = Date.now();
      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get({ timeoutMs: 1_500 })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("request_timeout");
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    });
  }, 30_000);

  it("stops polling when the caller's signal aborts, and re-throws their abort", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [IN_QUEUE],
        statusHeaders: { "Retry-After": "30" },
      });
      const controller = new AbortController();
      const handle = comfy.models.handle(MODEL, REQUEST_ID);

      const promise = (async () => {
        for await (const update of handle.events({ signal: controller.signal })) {
          void update;
          controller.abort();
        }
      })();

      const err = (await promise.catch((e: unknown) => e)) as Error;
      expect(err.name).toBe("AbortError");
      expect(server.state.requestCount).toBe(1);
    });
  });
});

describe("RequestHandle.get", () => {
  it("polls to completion, then collects the provider payload as a RunResult", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE], result: PAYLOAD });
      server.state.requestId = "http-req-9";

      const handle = comfy.models.handle<typeof PAYLOAD>(MODEL, REQUEST_ID);
      const result = await handle.get();

      // The DISCRIMINANT, so a caller can narrow one `RunResult` across both
      // paths. `"json"` is what a JSON `Content-Type` produces; a partner's own
      // media type produces `"binary"`, exactly as on the synchronous route.
      expect(result.kind).toBe("json");
      // No cast: `data` is the supplied type, exactly as `run<T>` gives it.
      expect(result.data.images[0].url).toBe("https://example.invalid/out.png");
      expect(result.requestId).toBe("http-req-9");
      expect(server.state.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        `GET ${STATUS_PATH}`,
        `GET ${REQUEST_PATH}`,
      ]);
    });
  });

  it("reports replayed: false, and again on a second collection of the same handle", async () => {
    // The queued result route carries no `Idempotent-Replayed` — a replay
    // marker belongs to the synchronous route's same-key re-send — so this
    // path's `replayed` is `false` on every real response, INCLUDING the
    // second collection of a request that has already completed. That is the
    // trap the field could set for a spend tracker: collecting twice is cheap
    // and explicitly supported, and nothing about the second result says it is
    // a repeat. `requestId` on the HANDLE is what identifies the one request,
    // so it is what deduplication has to key on.
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE], result: PAYLOAD });

      const handle = comfy.models.handle<typeof PAYLOAD>(MODEL, REQUEST_ID);
      const first = await handle.get();
      const second = await handle.get();

      expect(first.replayed).toBe(false);
      expect(second.replayed).toBe(false);
      // Same request, collected twice — told apart from two runs by the
      // handle's id and by nothing on the results themselves.
      expect(handle.requestId).toBe(REQUEST_ID);
      expect(second.data).toEqual(first.data);
    });
  });

  it("lifts X-Comfy-Credits-Used off the RESULT response, not off the status poll", async () => {
    // The queued route costs what the synchronous one does, so Router has
    // every reason to stamp a price here too — and this path builds its
    // `RunResult` by hand rather than through `finish`, so it is its own
    // chance to drop the header on the floor.
    //
    // The two responses carry DIFFERENT values on purpose. `get()` polls to
    // completion and then fetches the result, so it holds two stamped
    // responses and could lift the price off either; the queued route's
    // pricing header is an assumption (no spec declares it), which makes
    // WHICH response it came off worth pinning rather than assuming. Stamping
    // both with one value — which is what `server.state.creditsUsed` alone
    // does, since the stub spreads it across every scripted response — passes
    // whichever one the SDK read, and so pins nothing.
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [DONE],
        result: PAYLOAD,
        resultHeaders: { "X-Comfy-Credits-Used": "2.75" },
        statusHeaders: { "X-Comfy-Credits-Used": "9.99" },
      });

      expect((await comfy.models.handle(MODEL, REQUEST_ID).get()).creditsUsed).toBe("2.75");
    });

    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE], result: PAYLOAD });
      server.state.creditsUsed = null;

      // "Not reported", not "free".
      expect((await comfy.models.handle(MODEL, REQUEST_ID).get()).creditsUsed).toBeNull();
    });

    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [DONE],
        result: PAYLOAD,
        resultHeaders: { "X-Comfy-Credits-Used": "   " },
      });

      // Blank is "not reported" here too — the queued path normalizes through
      // the same `parseCreditsUsed` the synchronous one does, so `""` cannot
      // reach a caller and read as a cost of zero.
      expect((await comfy.models.handle(MODEL, REQUEST_ID).get()).creditsUsed).toBeNull();
    });
  });

  it("rejects with the typed router error a completion reports, and fetches no result", async () => {
    const cases: [string, new (...args: never[]) => Error][] = [
      ["content_policy_violation", routerErrors.ContentPolicyViolation],
      ["provider_error", routerErrors.ProviderError],
      ["insufficient_credits", routerErrors.InsufficientCredits],
      ["model_not_found", routerErrors.ModelNotFound],
    ];
    for (const [errorType, cls] of cases) {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = queueScript({
          statuses: [{ ...DONE, error_type: errorType, detail: "the model refused" }],
        });

        const err = (await comfy.models
          .handle(MODEL, REQUEST_ID)
          .get()
          .catch((e: unknown) => e)) as routerErrors.RouterError;

        expect(err, errorType).toBeInstanceOf(cls);
        expect(err.errorType).toBe(errorType);
        expect(err.message).toBe("the model refused");
        // There was no failing HTTP status — the poll that found this was a 200.
        expect(err.httpStatus).toBeNull();
        // One request: the status read. The result is never fetched.
        expect(server.state.requestCount).toBe(1);
      });
    }
  });

  it("never returns a 200 result as success when the RESULT body reports the failure", async () => {
    // Which of the two responses carries the `error_type` is the server's
    // choice; reading only the status read is how a failure gets handed back
    // as data.
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [DONE],
        result: { status: "COMPLETED", error_type: "provider_timeout", detail: "upstream stalled" },
      });

      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get()
        .catch((e: unknown) => e)) as routerErrors.RouterError;

      expect(err).toBeInstanceOf(routerErrors.ProviderTimeout);
      expect(err.message).toBe("upstream stalled");
    });
  });

  it("rejects with ResultExpired on a 410 result_expired from the result route, and does not retry it", async () => {
    // The request finished and its result aged out of retention. Permanent for
    // that id, so one attempt: re-reading answers the same way, and re-submitting
    // is the caller's call, not a retry's.
    await withRouterStub(async (server) => {
      useStub(server);
      const script = queueScript({ statuses: [DONE] });
      server.state.respond = (request) =>
        request.method === "GET" && request.path === REQUEST_PATH
          ? {
              status: 410,
              errorType: "result_expired",
              body: { detail: "The result is no longer stored.", error_type: "result_expired" },
            }
          : script(request);

      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get()
        .catch((e: unknown) => e)) as routerErrors.RouterError;

      expect(err).toBeInstanceOf(routerErrors.ResultExpired);
      expect(err).toBeInstanceOf(routerErrors.RouterError);
      expect(err).not.toBeInstanceOf(routerErrors.RequestNotFound);
      expect(err.httpStatus).toBe(410);
      expect(err.message).toBe("The result is no longer stored.");
      expect(server.state.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        `GET ${STATUS_PATH}`,
        `GET ${REQUEST_PATH}`,
      ]);
    });
  });

  it("keeps an `error_type` in the provider's own output out of the raising path", async () => {
    // The result route's body is the partner's payload, forwarded verbatim. A
    // model whose native output happens to have an `error_type` field must not
    // fail a generation that succeeded, so it only counts inside the queue's
    // own envelope — which a `COMPLETED` status alongside it identifies.
    await withRouterStub(async (server) => {
      useStub(server);
      const nativeOutput = { images: [], error_type: "invalid_input", note: "the model's own" };
      server.state.respond = queueScript({ statuses: [DONE], result: nativeOutput });

      const { data } = await comfy.models.handle(MODEL, REQUEST_ID).get();

      expect(data).toEqual(nativeOutput);
    });
  });

  it("returns a result body that is not a JSON object unchanged in `data`", async () => {
    // A partner whose native output is an array, a number or a bare string is
    // handed back untouched: the payload is the partner's, not this SDK's to
    // reshape, so "not an object" is not the same thing as "malformed".
    for (const result of [[{ url: "a.png" }], 42, true, "a bare string"]) {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = (request) => {
          if (request.path === STATUS_PATH) return { status: 200, body: DONE };
          // Pre-encoded, because the stub sends a `string` body verbatim —
          // which is how it serves a non-JSON fixture elsewhere.
          return { status: 200, body: JSON.stringify(result) };
        };
        const { data } = await comfy.models.handle(MODEL, REQUEST_ID).get();
        expect(data, JSON.stringify(result)).toEqual(result);
      });
    }
  });

  it("rejects when the result body is not JSON at all", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request) => {
        if (request.path === STATUS_PATH) return { status: 200, body: DONE };
        return { status: 200, body: "<html>gateway</html>" };
      };
      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get()
        .catch((e: unknown) => e)) as ComfyError;
      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("invalid_response");
      expect(err.cause).toBeInstanceOf(SyntaxError);
    });
  });

  it("keeps queuedRequestId when parsing a declared-JSON result fails for a reason other than its shape", async () => {
    const marker = '{"rangeErrorMarker":true}';
    const realParse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?) => {
      if (text === marker) throw new RangeError("Maximum call stack size exceeded");
      return realParse(text, reviver) as unknown;
    });
    try {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = (request) => {
          if (request.path === STATUS_PATH) return { status: 200, body: DONE };
          return { status: 200, body: marker, contentType: "application/json" };
        };
        const err = await comfy.models
          .handle(MODEL, REQUEST_ID)
          .get()
          .catch((e: unknown) => e);

        if (!(err instanceof ComfyError)) throw err;
        expect(err.code).toBe("invalid_response");
        expect(err.details?.queuedRequestId).toBe(REQUEST_ID);
        expect(err.cause).toBeInstanceOf(RangeError);
        expect(err.message).not.toContain("is not JSON");
        expect(err.message).toContain("ran out of resources");
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("returns headerless result bytes too long to decode as bytes, not as an error", async () => {
    const bytes = new Uint8Array([0x7b, 0x7d, 0x00, 0x01]);
    const realDecode = TextDecoder.prototype.decode;
    const spy = vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
      this: TextDecoder,
      input,
      options,
    ) {
      if (
        input instanceof Uint8Array &&
        input.byteLength === bytes.byteLength &&
        input.every((b, i) => b === bytes[i])
      ) {
        throw new RangeError("Invalid string length");
      }
      return realDecode.call(this, input, options);
    });
    try {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = (request) => {
          if (request.path === STATUS_PATH) return { status: 200, body: DONE };
          return { status: 200, body: bytes, contentType: null };
        };
        const result = await comfy.models.handle(MODEL, REQUEST_ID).get();

        expect(result.kind).toBe("binary");
        if (result.kind !== "binary") throw new Error("unreachable");
        expect(Array.from(result.data)).toEqual(Array.from(bytes));
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("returns a headerless result the parser ran out of room on as bytes, not as an error", async () => {
    // Nothing declared a document, and a re-collect would fail the same way,
    // so the bytes are the one lossless answer.
    const marker = '{"rangeErrorMarker":true}';
    const realParse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?) => {
      if (text === marker) throw new RangeError("Maximum call stack size exceeded");
      return realParse(text, reviver) as unknown;
    });
    try {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = (request) => {
          if (request.path === STATUS_PATH) return { status: 200, body: DONE };
          return { status: 200, body: marker, contentType: null };
        };
        const result = await comfy.models.handle(MODEL, REQUEST_ID).get();

        expect(result.kind).toBe("binary");
        if (result.kind !== "binary") throw new Error("unreachable");
        expect(new TextDecoder().decode(result.data)).toBe(marker);
        expect(result.contentType).toBe("");
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("raises an error body too long to decode as its typed error, without retrying", async () => {
    // A decode failure is a fact about the body, not a transport failure:
    // retrying would re-download it every attempt.
    const page = new Uint8Array([0x3c, 0x68, 0x31, 0x3e, 0x00, 0x02]);
    const realDecode = TextDecoder.prototype.decode;
    const spy = vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
      this: TextDecoder,
      input,
      options,
    ) {
      if (
        input instanceof Uint8Array &&
        input.byteLength === page.byteLength &&
        input.every((b, i) => b === page[i])
      ) {
        throw new RangeError("Invalid string length");
      }
      return realDecode.call(this, input, options);
    });
    try {
      await withRouterStub(async (server) => {
        useStub(server);
        let resultCalls = 0;
        server.state.respond = (request) => {
          if (request.path === STATUS_PATH) return { status: 200, body: DONE };
          resultCalls += 1;
          return { status: 403, body: page, contentType: "text/html", errorType: "not_enabled" };
        };
        const err = await comfy.models
          .handle(MODEL, REQUEST_ID)
          .get({ retry: { baseDelayMs: 1 }, timeoutMs: 5_000 })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(routerErrors.NotEnabled);
        expect(resultCalls).toBe(1);
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("does not blame a status body's shape for a parse that ran out of resources", async () => {
    const marker = '{"rangeErrorMarker":true}';
    const realParse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?) => {
      if (text === marker) throw new RangeError("Maximum call stack size exceeded");
      return realParse(text, reviver) as unknown;
    });
    try {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = () => ({ status: 200, body: marker });
        const err = await comfy.models
          .handle(MODEL, REQUEST_ID)
          .status()
          .catch((e: unknown) => e);

        if (!(err instanceof ComfyError)) throw err;
        expect(err.code).toBe("invalid_response");
        expect(err.cause).toBeInstanceOf(RangeError);
        expect(err.message).not.toContain("is not JSON");
        expect(err.message).toContain("ran out of resources");
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("names the queued request on a deadline that expires while the result streams", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request) => {
        if (request.path === STATUS_PATH) return { status: 200, body: DONE };
        return null;
      };
      const handle = comfy.models.handle(MODEL, REQUEST_ID);
      const completion = await handle.status();
      // Headers arrive, then the body stalls: the deadline fires mid-read.
      server.state.stallBody = true;

      const err = (await handle
        .collect(completion, { budgetMs: 300, retry: false })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("request_timeout");
      expect(err.details?.queuedRequestId).toBe(REQUEST_ID);
    });
  });

  it("reports a 202 on the result route rather than typing it as a result", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request) => {
        if (request.path === STATUS_PATH) return { status: 200, body: DONE };
        return { status: 202, body: { request_id: REQUEST_ID, status: "IN_PROGRESS" } };
      };

      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get()
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("invalid_response");
      expect(err.message).toContain("202");
      // No cause was given, so none is set — not an own `cause: undefined`.
      expect("cause" in err).toBe(false);
    });
  });

  it("collects an already-completed request without waiting", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE] });
      const handle = comfy.models.handle(MODEL, REQUEST_ID);
      await handle.get();
      await handle.get();
      // Two polls and two fetches: collecting twice costs no more than once.
      expect(server.state.requestCount).toBe(4);
    });
  });
});

describe("RequestHandle.cancel", () => {
  it.each([
    [422, "IN_FLIGHT", REQUEST_ID, "in_flight"],
    [409, "ALREADY_COMPLETED", REQUEST_ID.toUpperCase(), "already_completed"],
    [422, "IN_FLIGHT", "another-request", ""],
    [409, "ALREADY_COMPLETED", "another-request", ""],
  ] as const)(
    "matches cancel refusal %i %s only for its request",
    async (status, wireStatus, id, errorType) => {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = () => ({ status, body: { request_id: id, status: wireStatus } });
        await expect(comfy.models.handle(MODEL, REQUEST_ID).cancel()).rejects.toMatchObject({
          errorType,
          httpStatus: status,
        });
        expect(server.state.requestCount).toBe(1);
      });
    },
  );

  it.each(["in_flight", "already_completed"])(
    "rejects a reserved refusal name in an unverified error envelope (%s)",
    async (errorType) => {
      await withRouterStub(async (server) => {
        useStub(server);
        const status = errorType === "in_flight" ? 422 : 409;
        server.state.respond = () => ({
          status,
          errorType,
          body: {
            request_id: "another-request",
            status: errorType.toUpperCase(),
            error_type: errorType,
          },
        });
        await expect(comfy.models.handle(MODEL, REQUEST_ID).cancel()).rejects.toMatchObject({
          errorType: "",
          httpStatus: status,
        });
      });
    },
  );

  it("does not treat a typed error envelope as a cancellation refusal", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({
        status: 422,
        body: { request_id: REQUEST_ID, status: "IN_FLIGHT", error_type: "invalid_input" },
      });
      await expect(comfy.models.handle(MODEL, REQUEST_ID).cancel()).rejects.toMatchObject({
        errorType: "invalid_input",
        httpStatus: 422,
      });
    });
  });

  it("is sent as PUT to the cancel route", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [IN_QUEUE] });

      const update = await comfy.models.handle(MODEL, REQUEST_ID).cancel();

      expect(server.state.requests[0].method).toBe("PUT");
      expect(server.state.requests[0].path).toBe(CANCEL_PATH);
      expect(update.status).toBe("CANCELLATION_REQUESTED");
      expect(update.requestId).toBe(REQUEST_ID);
    });
  });

  it("accepts a body-less 204 and reports no status", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({ status: 204 });
      const update = await comfy.models.handle(MODEL, REQUEST_ID).cancel();
      expect(update.status).toBe("");
      expect(update.completed).toBe(false);
      // The id still identifies the request the cancel was about.
      expect(update.requestId).toBe(REQUEST_ID);
    });
  });

  it("surfaces a 400 ALREADY_COMPLETED as a typed router error", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({
        status: 400,
        body: { detail: "ALREADY_COMPLETED", error_type: "invalid_input" },
        errorType: "invalid_input",
      });
      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .cancel()
        .catch((e: unknown) => e)) as routerErrors.RouterError;
      expect(err).toBeInstanceOf(routerErrors.InvalidInput);
      expect(err.message).toBe("ALREADY_COMPLETED");
    });
  });
});

describe("comfy.models.handle", () => {
  it("rebuilds a handle from the two ids with no request made", () => {
    const fetchSpy = forbidNetwork();
    config({ credentials: CREDENTIAL });
    const handle = comfy.models.handle(MODEL, REQUEST_ID);
    expect(handle).toBeInstanceOf(RequestHandle);
    expect(handle.model).toBe(MODEL);
    expect(handle.requestId).toBe(REQUEST_ID);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("needs no credentials to build one — only to use it", () => {
    forbidNetwork();
    expect(() => comfy.models.handle(MODEL, REQUEST_ID)).not.toThrow();
  });

  it("validates the model ID locally", () => {
    forbidNetwork();
    for (const bad of ["flux-pro", "", "a/b/c", "a/", "./x"]) {
      expect(() => comfy.models.handle(bad, REQUEST_ID), bad).toThrow(TypeError);
    }
  });

  it("refuses a request id that is not one printable path segment of at most 256 chars", () => {
    forbidNetwork();
    const bad: unknown[] = [
      "", // empty
      "a/b", // more than one path segment
      ".", // would traverse the path
      "..",
      "a\u0007b", // a control character
      "a\nb", // a newline, the same rule
      "\u2028", // a Unicode line separator is not printable either
      "x".repeat(257), // one over the bound
      7, // not a string at all
      null,
    ];
    for (const value of bad) {
      expect(() => comfy.models.handle(MODEL, value as string), JSON.stringify(value)).toThrow(
        TypeError,
      );
    }
    // Exactly at the bound, and a plain UUID, are both fine.
    expect(() => comfy.models.handle(MODEL, "x".repeat(256))).not.toThrow();
    expect(() => comfy.models.handle(MODEL, REQUEST_ID)).not.toThrow();
  });

  it("percent-encodes both ids into the path rather than letting one add a segment", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({ status: 200, body: { status: "IN_QUEUE" } });
      await comfy.models.handle("fal ai/flux#pro", "req id#1").status();
      expect(server.state.lastPath).toBe(
        "/v2/models/fal%20ai/flux%23pro/requests/req%20id%231/status",
      );
    });
  });
});

/**
 * The result route's 200 is declared as `application/json` OR `*\/*` bytes, and
 * the handle branches on `Content-Type` exactly as `run` does. Router refuses
 * binary models at submit today, so this is the contract's arm rather than one
 * a live queue produces yet.
 */
describe("RequestHandle on a binary result", () => {
  /** The head of a real `audio/mpeg` body, including bytes that are not valid
   * UTF-8 and would not survive a text decode — the fixture `run` uses. */
  const MP3_BYTES = new Uint8Array([
    0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x64, 0x00, 0x0d,
  ]);

  function binaryScript(
    body: Uint8Array | string | undefined,
    contentType: string | null,
    headers?: Record<string, string>,
  ) {
    return (request: RecordedRequest) => {
      if (request.method === "POST" && request.path === SUBMIT_PATH) {
        return { status: 201, body: { request_id: REQUEST_ID, status: "IN_QUEUE" } };
      }
      if (request.path === STATUS_PATH) return { status: 200, body: DONE };
      return { status: 200, body, contentType, headers };
    };
  }

  it("get() resolves audio/mpeg bytes verbatim as the binary arm", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(MP3_BYTES, "audio/mpeg");
      server.state.requestId = "http-req-bin";

      const result = await comfy.models.handle(MODEL, REQUEST_ID).get();

      if (result.kind !== "binary") throw new Error(`expected binary, got ${result.kind}`);
      expect(result.contentType).toBe("audio/mpeg");
      expect(result.data).toEqual(MP3_BYTES);
      expect(result.requestId).toBe("http-req-bin");
    });
  });

  it("subscribe() resolves to the binary arm too", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(MP3_BYTES, "audio/mpeg");

      const result = await comfy.models.subscribe(MODEL, { text: "hi" });

      if (result.kind !== "binary") throw new Error(`expected binary, got ${result.kind}`);
      expect(result.data).toEqual(MP3_BYTES);
    });
  });

  it("keeps the full Content-Type string, parameters included", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(MP3_BYTES, "audio/mpeg; rate=44100");

      const result = await comfy.models.handle(MODEL, REQUEST_ID).get();

      if (result.kind !== "binary") throw new Error(`expected binary, got ${result.kind}`);
      expect(result.contentType).toBe("audio/mpeg; rate=44100");
    });
  });

  it("returns a headerless non-JSON body as binary with an empty contentType", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(MP3_BYTES, null);

      const result = await comfy.models.handle(MODEL, REQUEST_ID).get();

      if (result.kind !== "binary") throw new Error(`expected binary, got ${result.kind}`);
      expect(result.contentType).toBe("");
      expect(result.data).toEqual(MP3_BYTES);
    });
  });

  it("still parses a headerless JSON body as the json arm", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(JSON.stringify(PAYLOAD), null);

      const result = await comfy.models.handle(MODEL, REQUEST_ID).get();

      expect(result.kind).toBe("json");
      expect(result.data).toEqual(PAYLOAD);
    });
  });

  it("accepts any media type on the result request and only JSON on the status request", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(MP3_BYTES, "audio/mpeg");

      await comfy.models.handle(MODEL, REQUEST_ID).get();

      expect(server.state.requests.map((r) => [r.path, r.accept])).toEqual([
        [STATUS_PATH, "application/json"],
        [REQUEST_PATH, "application/json, */*;q=0.9"],
      ]);
    });
  });

  it("rejects an empty 200 rather than handing back zero bytes", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(undefined, "audio/mpeg");

      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get()
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("invalid_response");
    });
  });

  it("honors paced 503 on the result GET", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      const times: number[] = [];
      server.state.respond = (request) => {
        if (request.path === STATUS_PATH) return { status: 200, body: DONE };
        times.push(Date.now());
        if (times.length === 1)
          return {
            status: 503,
            headers: { "Retry-After": "1" },
            errorType: "service_unavailable",
            body: { detail: "busy" },
          };
        return { status: 200, body: PAYLOAD };
      };
      await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get({ retry: { baseDelayMs: 1 }, timeoutMs: 5000 });
      expect(times).toHaveLength(2);
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(900);
      expect(server.state.requests.every((request) => request.method === "GET")).toBe(true);
    });
  });

  it.each([false, { budgetMs: 200 }, { budgetMs: 10 ** 13 }])(
    "does not retry a paced 503 outside a usable budget (%j)",
    async (retry) => {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = (request) => {
          if (request.path === STATUS_PATH) return { status: 200, body: DONE };
          return {
            status: 503,
            headers: { "Retry-After": "3000000" },
            errorType: "service_unavailable",
            body: { detail: "busy" },
          };
        };
        await expect(
          comfy.models
            .handle(MODEL, REQUEST_ID)
            .get({ retry: retry as false | { budgetMs: number } }),
        ).rejects.toBeInstanceOf(routerErrors.ServiceUnavailable);
        expect(
          server.state.requests.filter((request) => request.path === REQUEST_PATH),
        ).toHaveLength(1);
      });
    },
  );

  it("keeps retries disabled for paced 503 when the wall clock moves backward", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      const realNow = Date.now.bind(Date);
      let offset = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
      let resultCalls = 0;
      try {
        server.state.respond = (request) => {
          if (request.path === STATUS_PATH) return { status: 200, body: DONE };
          resultCalls += 1;
          if (resultCalls > 1) return { status: 200, body: PAYLOAD };
          offset = -2000;
          return {
            status: 503,
            headers: { "Retry-After": "1" },
            errorType: "service_unavailable",
            body: { detail: "busy" },
          };
        };
        await expect(
          comfy.models.handle(MODEL, REQUEST_ID).get({ retry: false }),
        ).rejects.toBeInstanceOf(routerErrors.ServiceUnavailable);
        expect(resultCalls).toBe(1);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("drops the body of a retryable result response instead of reading it", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      let resultCalls = 0;
      server.state.respond = (request) => {
        if (request.path === STATUS_PATH) return { status: 200, body: DONE };
        resultCalls += 1;
        // A 503 that declares a body it never sends: reading it would wait
        // out the deadline, so the retry landing proves it was never read.
        if (resultCalls === 1) {
          return { status: 503, headers: { "Content-Length": String(DEFAULT_MAX_RESPONSE_BYTES) } };
        }
        return { status: 200, body: MP3_BYTES, contentType: "audio/mpeg" };
      };

      const result = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get({ retry: { baseDelayMs: 1 }, timeoutMs: 5_000 });

      expect(result.kind).toBe("binary");
      expect(resultCalls).toBe(2);
    });
  });

  it("refuses a result that declares more than the default cap, without retrying", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(undefined, "audio/mpeg", {
        "Content-Length": String(DEFAULT_MAX_RESPONSE_BYTES + 1),
      });

      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get()
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("response_too_large");
      expect(err.details?.maxBytes).toBe(DEFAULT_MAX_RESPONSE_BYTES);
      expect(err.message).toContain(REQUEST_ID);
      // `get()` takes `maxBytes`, so the advice to raise it is one the caller can act on.
      expect(err.message).toContain("raise maxBytes");
      expect(server.state.requests.map((r) => r.path)).toEqual([STATUS_PATH, REQUEST_PATH]);
    });
  });

  it("honours a per-call maxBytes on get(), and a larger one collects the same request", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(MP3_BYTES, "audio/mpeg");
      const handle = comfy.models.handle(MODEL, REQUEST_ID);

      const err = (await handle.get({ maxBytes: 4 }).catch((e: unknown) => e)) as ComfyError;
      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("response_too_large");
      expect(err.details?.maxBytes).toBe(4);
      expect(err.details?.queuedRequestId).toBe(REQUEST_ID);

      const result = await handle.get({ maxBytes: null });
      expect(result.kind).toBe("binary");
      expect(Array.from(result.data as Uint8Array)).toEqual(Array.from(MP3_BYTES));
    });
  });

  it("honours a per-call maxBytes on subscribe()", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(MP3_BYTES, "audio/mpeg");

      const err = (await comfy.models
        .subscribe(MODEL, { prompt: "a cat" }, { maxBytes: 4 })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("response_too_large");
      expect(err.details?.maxBytes).toBe(4);
      // `subscribe` returns no handle on this path, so the error is the only
      // place the id to collect with a larger cap can come from.
      expect(err.details?.queuedRequestId).toBe(REQUEST_ID);
      const result = await comfy.models
        .handle(MODEL, err.details?.queuedRequestId as string)
        .get({ maxBytes: null });
      expect(result.kind).toBe("binary");
    });
  });

  it("reports a 202 from the result route as not finished, even past the cap", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request) => {
        if (request.path === STATUS_PATH) return { status: 200, body: DONE };
        return { status: 202, body: { request_id: REQUEST_ID, status: "IN_PROGRESS" } };
      };

      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get({ maxBytes: 4 })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("invalid_response");
      expect(err.httpStatus).toBe(202);
      expect(err.message).toContain("answered 202");
      // "Not finished" is exactly when collecting later is the remedy.
      expect(err.details?.queuedRequestId).toBe(REQUEST_ID);
    });
  });

  it("reads an error envelope past a small cap far enough to keep its body-only bucket", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request) => {
        if (request.path === STATUS_PATH) return { status: 200, body: DONE };
        return {
          status: 422,
          body: {
            error_type: "invalid_input",
            detail: [{ loc: ["body", "prompt"], msg: "m".repeat(2_000), type: "value_error" }],
          },
        };
      };

      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .get({ maxBytes: 4 })
        .catch((e: unknown) => e)) as routerErrors.InvalidInput;

      expect(err).toBeInstanceOf(routerErrors.InvalidInput);
      expect(err.detail).toHaveLength(1);
    });
  });

  it("resolves the cap inside collect() for a direct caller", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      // Declared past the default cap and never sent: a body small enough to
      // pass under any cap would read the same whether omission meant the
      // default or no cap at all.
      server.state.respond = binaryScript(undefined, "audio/mpeg", {
        "Content-Length": String(DEFAULT_MAX_RESPONSE_BYTES + 1),
      });
      const handle = comfy.models.handle(MODEL, REQUEST_ID);
      const completion = await handle.status();

      await expect(
        handle.collect(completion, { budgetMs: null, retry: false, maxBytes: Number.NaN }),
      ).rejects.toThrow(/RequestHandle\.collect\(options\.maxBytes\)/);
      // Omitted is the default cap, not "no cap".
      await expect(
        handle.collect(completion, { budgetMs: null, retry: false }),
      ).rejects.toMatchObject({
        code: "response_too_large",
        details: { maxBytes: DEFAULT_MAX_RESPONSE_BYTES },
      });
      expect(server.state.requests.map((r) => r.path)).toEqual([STATUS_PATH, REQUEST_PATH]);
    });
  });

  it("rejects an invalid maxBytes before any request is made", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = binaryScript(MP3_BYTES, "audio/mpeg");

      await expect(
        comfy.models.subscribe(MODEL, { prompt: "a cat" }, { maxBytes: Number.NaN }),
      ).rejects.toThrow(/models\.subscribe\(options\.maxBytes\)/);
      await expect(comfy.models.handle(MODEL, REQUEST_ID).get({ maxBytes: -1 })).rejects.toThrow(
        /RequestHandle\.get\(options\.maxBytes\)/,
      );
      await expect(
        comfy.models.handle(MODEL, REQUEST_ID).get({ maxBytes: 100.5 }),
      ).rejects.toBeInstanceOf(TypeError);
      expect(server.state.requests).toEqual([]);
    });
  });
});

describe("comfy.models.subscribe", () => {
  it("submits, follows the queue, and resolves to the result", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [IN_QUEUE, DONE],
        statusHeaders: { "Retry-After": "1" },
      });

      const seen: string[] = [];
      const { data } = await comfy.models.subscribe(
        MODEL,
        { prompt: "a cat" },
        {
          onQueueUpdate: (update) => {
            seen.push(update.status);
          },
        },
      );

      expect(data).toEqual(PAYLOAD);
      expect(seen).toEqual(["IN_QUEUE", "COMPLETED"]);
      expect(server.state.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        `POST ${SUBMIT_PATH}`,
        `GET ${STATUS_PATH}`,
        `GET ${STATUS_PATH}`,
        `GET ${REQUEST_PATH}`,
      ]);
    }, 30_000);
  }, 30_000);

  it("awaits an async onQueueUpdate before the next poll", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [DONE] });
      let finished = false;
      await comfy.models.subscribe(
        MODEL,
        {},
        {
          onQueueUpdate: async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            finished = true;
          },
        },
      );
      expect(finished).toBe(true);
    });
  });

  it("rejects with the typed router error when the completion reports a failure", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [{ ...DONE, error_type: "content_policy_violation", detail: "refused" }],
      });

      const err = (await comfy.models
        .subscribe(MODEL, {})
        .catch((e: unknown) => e)) as routerErrors.RouterError;

      expect(err).toBeInstanceOf(routerErrors.ContentPolicyViolation);
    });
  });

  it("issues one best-effort cancel on its own timeout, then rejects with the timeout", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [IN_QUEUE],
        statusHeaders: { "Retry-After": "30" },
      });

      const err = (await comfy.models
        .subscribe(MODEL, {}, { timeoutMs: 1_200 })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("request_timeout");
      const cancels = server.state.requests.filter((r) => r.method === "PUT");
      expect(cancels).toHaveLength(1);
      expect(cancels[0].path).toBe(CANCEL_PATH);
    }, 30_000);
  }, 30_000);

  it.each(["IN_FLIGHT", "ALREADY_COMPLETED", "COMPLETED"] as const)(
    "keeps the original request after a cancellation response of %s",
    async (status) => {
      await withRouterStub(async (server) => {
        useStub(server);
        let completed = false;
        const updates: string[] = [];
        const waiting = queueScript({
          statuses: [IN_PROGRESS],
          statusHeaders: { "Retry-After": "30" },
        });
        const finished = queueScript({ statuses: [DONE] });
        server.state.respond = (request) => {
          if (request.method === "PUT" && request.path === CANCEL_PATH) {
            completed = status !== "IN_FLIGHT";
            return {
              status: status === "IN_FLIGHT" ? 422 : status === "COMPLETED" ? 200 : 409,
              body: { request_id: REQUEST_ID, status },
            };
          }
          return completed ? finished(request) : waiting(request);
        };

        const outcome = await comfy.models.subscribe(
          MODEL,
          {},
          {
            timeoutMs: 1_200,
            detachOnTimeout: true,
            onQueueUpdate: (update) => {
              updates.push(update.status);
            },
          },
        );
        if (status === "IN_FLIGHT") {
          expect(outcome.kind).toBe("detached");
          if (outcome.kind !== "detached") throw new Error("expected a detached request");
          expect(outcome.requestId).toBe(REQUEST_ID);
          expect(outcome.handle.model).toBe(MODEL);
          completed = true;
          expect((await outcome.handle.get()).data).toEqual(PAYLOAD);
        } else {
          expect(outcome).toMatchObject({ kind: "json", data: PAYLOAD });
          expect(updates.at(-1)).toBe("COMPLETED");
        }
        expect(server.state.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
      });
    },
    30_000,
  );

  it.each([
    "disconnect",
    "http_refusal",
    "empty_status",
    "invalid_status_json",
    "wrong_request",
    "failed_terminal",
  ] as const)("keeps the detached handle when terminal recovery sees %s", async (failure) => {
    await withRouterStub(async (server) => {
      useStub(server);
      let completed = false;
      const waiting = queueScript({
        statuses: [IN_PROGRESS],
        statusHeaders: { "Retry-After": "30" },
      });
      const finished = queueScript({ statuses: [DONE] });
      server.state.respond = (request) => {
        if (request.method === "PUT" && request.path === CANCEL_PATH) {
          completed = true;
          if (failure === "disconnect") server.state.resetTimes = 1;
          return { status: 409, body: { request_id: REQUEST_ID, status: "ALREADY_COMPLETED" } };
        }
        if (request.method === "GET" && request.path === REQUEST_PATH) {
          return { status: 503, body: { error_type: "service_unavailable" } };
        }
        if (completed && request.method === "GET" && request.path === STATUS_PATH) {
          if (failure === "empty_status") return { status: 200, body: {} };
          if (failure === "invalid_status_json") return { status: 200, body: "not json" };
          if (failure === "wrong_request")
            return { status: 200, body: { request_id: "another-request", status: "COMPLETED" } };
          if (failure === "failed_terminal")
            return { status: 200, body: { ...DONE, error_type: "provider_error" } };
        }
        return completed ? finished(request) : waiting(request);
      };

      const updates: QueueUpdate[] = [];
      const outcome = await comfy.models.subscribe(
        MODEL,
        {},
        {
          timeoutMs: 1_200,
          retry: false,
          detachOnTimeout: true,
          onQueueUpdate: (update) => {
            updates.push(update);
          },
        },
      );
      expect(outcome).toMatchObject({ kind: "detached", requestId: REQUEST_ID });
      if (outcome.kind !== "detached") throw new Error("expected a detached handle");
      expect(outcome.handle.requestId).toBe(REQUEST_ID);
      expect(
        server.state.requests.filter((r) => r.method === "GET" && r.path === REQUEST_PATH),
      ).toHaveLength(failure === "http_refusal" ? 1 : 0);
      if (failure === "failed_terminal") expect(updates.at(-1)?.errorType).toBe("provider_error");
      expect(server.state.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    });
  });

  it.each([202, 200])(
    "does not treat an unverified %s cancellation as terminal success",
    async (status) => {
      await withRouterStub(async (server) => {
        useStub(server);
        const waiting = queueScript({
          statuses: [IN_PROGRESS],
          statusHeaders: { "Retry-After": "30" },
        });
        server.state.respond = (request) => {
          if (request.method === "PUT" && request.path === CANCEL_PATH)
            return {
              status,
              body: {
                request_id: REQUEST_ID,
                status: "COMPLETED",
                ...(status === 200 ? { error_type: "provider_error" } : {}),
              },
            };
          return waiting(request);
        };
        await expect(
          comfy.models.subscribe(MODEL, {}, { timeoutMs: 1200, detachOnTimeout: true }),
        ).rejects.toMatchObject({
          code: "request_timeout",
          details: { queuedRequestId: REQUEST_ID },
        });
        expect(
          server.state.requests.filter((r) => r.method === "GET" && r.path === REQUEST_PATH),
        ).toHaveLength(0);
      });
    },
  );

  it("propagates abort during the verified failed-terminal callback", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      const controller = new AbortController();
      const reason = new Error("stop waiting");
      let completed = false;
      const waiting = queueScript({
        statuses: [IN_PROGRESS],
        statusHeaders: { "Retry-After": "30" },
      });
      const finished = queueScript({ statuses: [{ ...DONE, error_type: "provider_error" }] });
      server.state.respond = (request) => {
        if (request.method === "PUT" && request.path === CANCEL_PATH) {
          completed = true;
          return { status: 409, body: { request_id: REQUEST_ID, status: "ALREADY_COMPLETED" } };
        }
        return completed ? finished(request) : waiting(request);
      };
      await expect(
        comfy.models.subscribe(
          MODEL,
          {},
          {
            timeoutMs: 1200,
            detachOnTimeout: true,
            signal: controller.signal,
            onQueueUpdate: (update) => {
              if (update.completed) controller.abort(reason);
            },
          },
        ),
      ).rejects.toBe(reason);
      expect(
        server.state.requests.filter((r) => r.method === "GET" && r.path === REQUEST_PATH),
      ).toHaveLength(0);
    });
  });

  it("preserves the default subscription timeout after a terminal refusal", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      const waiting = queueScript({
        statuses: [IN_PROGRESS],
        statusHeaders: { "Retry-After": "30" },
      });
      server.state.respond = (request) => {
        if (request.method === "PUT" && request.path === CANCEL_PATH)
          return {
            status: 409,
            body: { request_id: REQUEST_ID, status: "ALREADY_COMPLETED" },
          };
        return waiting(request);
      };
      await expect(
        comfy.models.subscribe(MODEL, {}, { timeoutMs: 1_200, detachOnTimeout: false }),
      ).rejects.toMatchObject({
        code: "request_timeout",
        details: { queuedRequestId: REQUEST_ID },
      });
      expect(
        server.state.requests.filter((r) => r.method === "GET" && r.path === REQUEST_PATH),
      ).toHaveLength(0);
      expect(server.state.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    });
  });

  it("keeps the original request ID in the default timeout", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      const waiting = queueScript({
        statuses: [IN_PROGRESS],
        statusHeaders: { "Retry-After": "30" },
      });
      server.state.respond = (request) => {
        if (request.method === "PUT" && request.path === CANCEL_PATH) {
          return { status: 422, body: { request_id: REQUEST_ID, status: "IN_FLIGHT" } };
        }
        return waiting(request);
      };

      const options: SubscribeOptions = { timeoutMs: 1_200 };
      const result: Promise<RunResult> = comfy.models.subscribe(MODEL, {}, options);
      await expect(result).rejects.toMatchObject({
        code: "request_timeout",
        details: { queuedRequestId: REQUEST_ID },
      });
    });
  });

  it.each([
    { status: "IN_FLIGHT" },
    { request_id: REQUEST_ID, status: "IN_FLIGHT" },
    { request_id: "another-request", status: "ALREADY_COMPLETED" },
    { request_id: REQUEST_ID, status: "IN_FLIGHT", error: { code: "in_flight" } },
  ])("preserves the timeout for an unverified cancellation response", async (body) => {
    await withRouterStub(async (server) => {
      useStub(server);
      const waiting = queueScript({
        statuses: [IN_PROGRESS],
        statusHeaders: { "Retry-After": "30" },
      });
      server.state.respond = (request) => {
        if (request.method === "PUT" && request.path === CANCEL_PATH) {
          return { status: 409, body };
        }
        return waiting(request);
      };

      await expect(comfy.models.subscribe(MODEL, {}, { timeoutMs: 1_200 })).rejects.toMatchObject({
        code: "request_timeout",
        details: {
          queuedRequestId: REQUEST_ID,
          cancellationError: expect.objectContaining({ httpStatus: 409 }),
        },
        cause: expect.objectContaining({ code: "request_timeout" }),
      });
    });
  });

  it("issues one best-effort cancel on an abort, then re-throws the caller's abort", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [IN_QUEUE],
        statusHeaders: { "Retry-After": "30" },
      });
      const controller = new AbortController();

      const err = (await comfy.models
        .subscribe(
          MODEL,
          {},
          {
            signal: controller.signal,
            onQueueUpdate: () => {
              controller.abort();
            },
          },
        )
        .catch((e: unknown) => e)) as Error;

      expect(err.name).toBe("AbortError");
      const cancels = server.state.requests.filter((r) => r.method === "PUT");
      expect(cancels).toHaveLength(1);
    });
  });

  it("never lets the cleanup cancel's own failure mask the timeout", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request) => {
        if (request.method === "PUT") return { status: 500, body: { detail: "cancel exploded" } };
        if (request.method === "POST") return { status: 201, body: { request_id: REQUEST_ID } };
        return { status: 200, body: IN_QUEUE, headers: { "Retry-After": "30" } };
      };

      const err = (await comfy.models
        .subscribe(MODEL, {}, { timeoutMs: 1_200 })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err.code).toBe("request_timeout");
      expect(err.message).not.toContain("cancel exploded");
      expect(err.details?.queuedRequestId).toBe(REQUEST_ID);
      expect(err.cause).toMatchObject({ code: "request_timeout" });
      expect(err.details?.cancellationError).toMatchObject({ httpStatus: 500 });
      // ONE attempt. A 500 is retryable, so without `retry: false` on the
      // cleanup cancel this would climb the caller's whole retry budget after
      // they had already stopped waiting.
      expect(server.state.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    }, 30_000);
  }, 30_000);

  it("does not cancel when the caller's own onQueueUpdate throws", async () => {
    // A callback is the caller's code and may fail for reasons that have
    // nothing to do with the wait; cancelling a healthy request on the
    // strength of one would be destructive.
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({ statuses: [IN_QUEUE, DONE] });

      const err = (await comfy.models
        .subscribe(
          MODEL,
          {},
          {
            onQueueUpdate: () => {
              throw new Error("the progress bar exploded");
            },
          },
        )
        .catch((e: unknown) => e)) as Error;

      expect(err.message).toBe("the progress bar exploded");
      expect(server.state.requests.filter((r) => r.method === "PUT")).toHaveLength(0);
    });
  });

  it("starts its clock before the submit, so timeoutMs bounds the whole call", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      // The submit itself is slow enough to consume the whole budget, so a
      // clock started after it would leave the poll loop a full budget.
      server.state.delayMs = 1_500;
      server.state.respond = queueScript({ statuses: [IN_QUEUE] });

      const startedAt = Date.now();
      const err = (await comfy.models
        .subscribe(MODEL, {}, { timeoutMs: 1_800 })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err.code).toBe("request_timeout");
      // One submit plus at most one floored poll, not a fresh 1.8 s of polling.
      expect(Date.now() - startedAt).toBeLessThan(6_000);
    }, 30_000);
  }, 30_000);
});

describe("poll pacing", () => {
  it("prefers a server-named Retry-After over the adaptive schedule", () => {
    // The adaptive schedule starts at 500 ms; a server that names 2 s wins.
    expect(nextPollDelayMs(2_000, 500)).toBe(2_000);
    // And a server that names nothing leaves the schedule alone.
    expect(nextPollDelayMs(null, 500)).toBe(500);
    expect(nextPollDelayMs(null, 5_000)).toBe(5_000);
  });

  it("caps a server-named Retry-After at 60 seconds before sleeping on it", () => {
    // A hint, honoured — but not a bound one header can park a caller behind.
    expect(nextPollDelayMs(86_400_000, 500)).toBe(MAX_RETRY_AFTER_MS);
    expect(MAX_RETRY_AFTER_MS).toBe(60_000);
    // Just under and just over the ceiling.
    expect(nextPollDelayMs(59_000, 500)).toBe(59_000);
    expect(nextPollDelayMs(61_000, 500)).toBe(MAX_RETRY_AFTER_MS);
  });

  it("actually waits the pace the server named", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = queueScript({
        statuses: [IN_QUEUE, DONE],
        statusHeaders: { "Retry-After": "1" },
      });

      const startedAt = Date.now();
      await comfy.models.handle(MODEL, REQUEST_ID).get();

      // 1 s from the header, not the 500 ms the schedule would have chosen.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(950);
    }, 30_000);
  }, 30_000);

  it("ignores a Retry-After that names no usable pace", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      for (const raw of ["0", "-5", "soon", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
        server.state.respond = () => ({
          status: 200,
          body: IN_QUEUE,
          headers: { "Retry-After": raw },
        });
        const update = await comfy.models.handle(MODEL, REQUEST_ID).status();
        expect(update.retryAfterMs, raw).toBeNull();
      }
    });
  });
});

describe("the status, submit and cancel envelope reads", () => {
  /** The cap `send` reads a queue envelope to; one byte past it breaches. */
  const ENVELOPE_CAP = 1_048_576;
  const OVERSIZED = "a".repeat(ENVELOPE_CAP + 1);
  const CHUNK = 64 * 1024;
  /** 4 MiB with no Content-Length: only counting the bytes can refuse it. */
  const CHUNKED = { chunkBytes: CHUNK, chunks: 64 };

  const variants = [
    { name: "declared by Content-Length", oversized: { body: OVERSIZED } },
    { name: "chunked, with no Content-Length", oversized: { chunked: CHUNKED } },
  ] as const;

  for (const variant of variants) {
    it(`fails subscribe fast on an oversized 200 status body ${variant.name}`, async () => {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = (request) => {
          if (request.method === "POST" && request.path === SUBMIT_PATH) {
            return { status: 202, body: { request_id: REQUEST_ID, status: "IN_QUEUE" } };
          }
          if (request.method === "GET" && request.path === STATUS_PATH) {
            return { status: 200, ...variant.oversized };
          }
          return { status: 404, body: { detail: `unscripted ${request.method} ${request.path}` } };
        };

        const err = (await comfy.models
          .subscribe(MODEL, {}, { timeoutMs: 30_000 })
          .catch((e: unknown) => e)) as ComfyError;

        expect(err).toBeInstanceOf(ComfyError);
        expect(err.code).toBe("invalid_response");
        expect(err.httpStatus).toBe(200);
        expect(err.message).toContain("status call answered 200");
        expect(err.details?.maxEnvelopeBytes).toBe(ENVELOPE_CAP);
        // subscribe hands back no handle, so the error names the request.
        expect(err.details?.queuedRequestId).toBe(REQUEST_ID);
        // Not the caller-actionable cap breach: there is no maxBytes to raise.
        expect(err.details).not.toHaveProperty("maxBytes");
        // The recovery collects this request; a second subscribe would submit
        // (and bill) another one under a fresh idempotency key.
        expect(err.message).toContain(
          "comfy.models.handle(model, details.queuedRequestId).get({ maxBytes })",
        );
        expect(err.message).not.toContain("subscribe()");
        // A verdict about the response, not a transport failure to retry.
        const statusReads = server.state.requests.filter((r) => r.path === STATUS_PATH);
        expect(statusReads).toHaveLength(1);
        if ("body" in variant.oversized) {
          expect(err.details?.contentLength).toBe(ENVELOPE_CAP + 1);
        } else {
          // Abandoned at the chunk that crossed the cap, not buffered in full.
          expect(err.details?.bytesRead).toBeGreaterThan(ENVELOPE_CAP);
          expect(err.details?.bytesRead).toBeLessThanOrEqual(ENVELOPE_CAP + CHUNK);
        }
      });
    });
  }

  it("lets an explicit maxBytes on get() read a status answer past the default cap", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request) => {
        if (request.method === "GET" && request.path === STATUS_PATH) {
          return { status: 200, body: { ...DONE, padding: OVERSIZED } };
        }
        if (request.method === "GET" && request.path === REQUEST_PATH) {
          return { status: 200, body: { ok: true } };
        }
        return { status: 404, body: { detail: `unscripted ${request.method} ${request.path}` } };
      };
      const handle = comfy.models.handle(MODEL, REQUEST_ID);

      // The default result cap does not raise the per-poll status limit...
      const err = (await handle.get().catch((e: unknown) => e)) as ComfyError;
      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("invalid_response");
      expect(err.details?.maxEnvelopeBytes).toBe(ENVELOPE_CAP);
      expect(err.message).toContain("and a larger maxBytes");

      // ...but an explicit one does, so the generation stays collectable.
      const result = await handle.get({ maxBytes: 4 * ENVELOPE_CAP });
      expect(result.data).toEqual({ ok: true });
    });
  });

  it("does not advise a larger maxBytes for a status answer that could not be held at all", async () => {
    // With the limit lifted, the only failure left is the runtime's own: a
    // larger limit cannot fix that, so the error must not suggest one.
    const marker = '{"request_id":"unholdable"}';
    const realDecode = TextDecoder.prototype.decode;
    const spy = vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
      this: TextDecoder,
      input,
      options,
    ) {
      const text = realDecode.call(this, input, options);
      if (text === marker) throw new RangeError("Invalid string length");
      return text;
    });
    try {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = () => ({
          status: 200,
          body: marker,
          contentType: "application/json",
        });

        const err = (await comfy.models
          .handle(MODEL, REQUEST_ID)
          .get({ maxBytes: null })
          .catch((e: unknown) => e)) as ComfyError;

        expect(err).toBeInstanceOf(ComfyError);
        expect(err.code).toBe("invalid_response");
        expect(err.cause).toBeInstanceOf(RangeError);
        expect(err.message).toContain("could not be buffered with no envelope limit");
        expect(err.message).not.toContain("maxBytes");
        expect(err.details?.maxEnvelopeBytes).toBeNull();
        expect(err.details?.queuedRequestId).toBe(REQUEST_ID);
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("still reads a 202 submit acceptance past the cap, whose request_id nothing else carries", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({
        status: 202,
        body: { request_id: REQUEST_ID, status: "IN_QUEUE", input: OVERSIZED },
      });

      const handle = await comfy.models.submit(MODEL, {});

      expect(handle.requestId).toBe(REQUEST_ID);
      expect(server.state.requests).toHaveLength(1);
    });
  });

  it("bounds a submit acceptance too, once, with the idempotency key on the refusal", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      // 32 MiB with no Content-Length: past the acceptance's own limit.
      server.state.respond = () => ({ status: 202, chunked: { chunkBytes: CHUNK, chunks: 512 } });

      const err = (await comfy.models
        .submit(MODEL, {}, { idempotencyKey: "key-1" })
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("invalid_response");
      expect(err.details?.maxEnvelopeBytes).toBe(16 * ENVELOPE_CAP);
      expect(err.details?.bytesRead).toBeLessThanOrEqual(16 * ENVELOPE_CAP + CHUNK);
      expect(err.idempotencyKey).toBe("key-1");
      expect(server.state.requests).toHaveLength(1);
    });
  });

  it("names the request on an oversized 200 cancel answer", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = () => ({ status: 200, body: OVERSIZED });

      const err = (await comfy.models
        .handle(MODEL, REQUEST_ID)
        .cancel()
        .catch((e: unknown) => e)) as ComfyError;

      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("invalid_response");
      expect(err.details?.maxEnvelopeBytes).toBe(ENVELOPE_CAP);
      expect(err.details?.queuedRequestId).toBe(REQUEST_ID);
      expect(server.state.requests).toHaveLength(1);
    });
  });

  it("keeps the typed router error on an oversized cancel error envelope", async () => {
    for (const variant of variants) {
      await withRouterStub(async (server) => {
        useStub(server);
        server.state.respond = () => ({
          status: 404,
          errorType: "request_not_found",
          ...variant.oversized,
        });

        const err = (await comfy.models
          .handle(MODEL, REQUEST_ID)
          .cancel()
          .catch((e: unknown) => e)) as routerErrors.RouterError;

        expect(err).toBeInstanceOf(routerErrors.RequestNotFound);
        expect(err.errorType).toBe("request_not_found");
        expect(err.httpStatus).toBe(404);
        expect(server.state.requests).toHaveLength(1);
      });
    }
  });

  it("rejects with the caller's abort reason when it is a RangeError, mid-body", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      // Headers arrive, then the body stalls: the abort lands mid-read.
      server.state.stallBody = true;
      const controller = new AbortController();
      const reason = new RangeError("stop");
      setTimeout(() => controller.abort(reason), 200);

      const err = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .status({ signal: controller.signal, retry: false })
        .catch((e: unknown) => e);

      expect(err).toBe(reason);
    });
  });

  it("still reads an ordinary 202 submit, 200 status and 204 cancel", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request) => {
        if (request.method === "POST" && request.path === SUBMIT_PATH) {
          return { status: 202, body: { request_id: REQUEST_ID, status: "IN_QUEUE" } };
        }
        if (request.method === "GET" && request.path === STATUS_PATH) {
          return { status: 200, body: IN_PROGRESS };
        }
        if (request.method === "PUT" && request.path === CANCEL_PATH) {
          return { status: 204 };
        }
        return { status: 404, body: { detail: `unscripted ${request.method} ${request.path}` } };
      };

      const handle = await comfy.models.submit(MODEL, {});
      expect(handle.requestId).toBe(REQUEST_ID);
      const update = await handle.status();
      expect(update.status).toBe("IN_PROGRESS");
      const cancelled = await handle.cancel();
      expect(cancelled.status).toBe("");
    });
  });
});
