/**
 * Drift check for the Router routes this SDK calls, against the vendored
 * Router contract — and, since the discovery methods landed, for the ones it
 * does NOT call.
 *
 * Two halves. The first pins each route's path template. The second, at the
 * bottom of the file, is ROUTE COVERAGE: every operation the contract declares
 * maps to a `comfy.models` method or to a written-down reason there is none,
 * so the next route a sync adds fails CI rather than sitting unreachable. That
 * second half exists because its failure mode already happened — the catalog
 * and per-model-schema routes were in this contract from the day it was
 * vendored, with no SDK method for either and no check that could see it.
 *
 * `src/sdk/router-spec-coverage.test.ts` beside this one pins the `error_type`
 * table to the same file. This pins the other hand-written thing coupled to
 * it, and the one whose drift is silent: the ROUTE. `RUN_ROUTE_TEMPLATE` and
 * `COMFY_ROUTER_BASE_URL` are the SDK's copy of the path and host that
 * contract declares, and until this test existed nothing compared them — a
 * sync that moved `/v2/models/{provider}/{model}` (a version bump, a rename)
 * would land green and `models.run` would 404 at runtime against a route the
 * SDK still spelled the old way. Nothing is generated from this spec, so there
 * is nothing to regenerate and byte-diff; the drift check is a comparison
 * instead, exactly as it is for the error buckets.
 *
 * The same two assertions also run inside `pnpm check:spec-drift`, so the
 * drift job reddens by name too rather than only the unit suite. That job
 * reads the constants out of the source text (no TypeScript loader in plain
 * Node); this test imports them, so it is the half that proves the value the
 * SDK actually builds a URL from — not just the value its source spells.
 *
 * When a sync PR legitimately moves the route, update `RUN_ROUTE_TEMPLATE` in
 * `./models.ts` (and `COMFY_ROUTER_BASE_URL` in `./credentials.ts` for the
 * host). Never patch `spec/router-openapi.yaml` to match the SDK — it is a
 * one-way vendored copy, and the SDK is the side that follows.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  readEstimateRouteTemplate,
  readRouterOperations,
  readRouterRouteContract,
  readSuccessHeaderNames,
  routerOperations,
  runSuccessHeaderNames,
  successHeaderNames,
  templatePlaceholders,
} from "../../scripts/router-route-contract.mjs";
import { withRouterStub } from "../../test/support/router-stub-server.js";
import { comfy } from "./comfy.js";
import { COMFY_ROUTER_BASE_URL, config } from "./credentials.js";
import {
  CATALOG_ROUTE_TEMPLATE,
  CREDITS_USED_HEADER,
  DROPPED_PARAMS_HEADER,
  FALLBACK_PROVIDER_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  models,
  RUN_ROUTE_TEMPLATE,
  SCHEMA_ROUTE_TEMPLATE,
} from "./models.js";
import {
  ESTIMATE_ROUTE_TEMPLATE,
  MODEL_REQUEST_CANCEL_ROUTE_TEMPLATE,
  MODEL_REQUEST_ROUTE_TEMPLATE,
  MODEL_REQUEST_STATUS_ROUTE_TEMPLATE,
  MODEL_REQUESTS_ROUTE_TEMPLATE,
} from "./modelRequests.js";
import { isCollectable } from "./retry.js";
import {
  REFUSAL_SUBJECT_HEADER,
  REFUSAL_SUBJECTS,
  SPEND_BUDGET_DETAIL_FIELDS,
} from "./routerErrors.js";

describe("router route contract (spec/router-openapi.yaml)", () => {
  it("spells RUN_ROUTE_TEMPLATE the path the contract declares for runRouterModel", async () => {
    const { runPath } = await readRouterRouteContract();
    expect(
      runPath,
      "the vendored Router contract moved the runRouterModel path — update RUN_ROUTE_TEMPLATE " +
        "in src/sdk/models.ts to match it (comfy.models.run 404s until you do)",
    ).toBe(RUN_ROUTE_TEMPLATE);
  });

  it("spells IDEMPOTENT_REPLAYED_HEADER the replay marker the contract declares", async () => {
    // The same pinning the route templates get, for the one header whose
    // drift is SILENT in both directions. `parseReplayed` reads this header by
    // its PRESENCE, so a constant wrong by one character reports
    // `replayed: false` on every replay forever — indistinguishable from the
    // fresh run the field is there to tell a replay apart from — and a
    // contract that made the header `required: true` would mean its arrival no
    // longer marks anything, which is the other half of the same assumption.
    const { runSuccessHeaders } = await readRouterRouteContract();
    const declared = runSuccessHeaders[IDEMPOTENT_REPLAYED_HEADER];
    expect(
      declared,
      `the vendored Router contract's runRouterModel 200 no longer declares a ` +
        `\`${IDEMPOTENT_REPLAYED_HEADER}\` header — update IDEMPOTENT_REPLAYED_HEADER in ` +
        "src/sdk/models.ts to whatever it declares instead (every run reports replayed: false " +
        "until you do, which reads as a fresh charge on a call that was not charged)",
    ).toBeDefined();
    expect(
      declared?.component,
      `${IDEMPOTENT_REPLAYED_HEADER} now resolves to a different header component`,
    ).toBe("RouterIdempotentReplayedHeader");
    expect(
      declared?.required,
      "the contract now declares the replay marker `required` — it would then be sent on a " +
        "fresh run too, and parseReplayed in src/sdk/models.ts must stop reading it as a " +
        "presence flag and read its VALUE instead",
    ).toBe(false);
  });

  /**
   * The pin for `CREDITS_USED_HEADER`, which until the sync that landed
   * `RouterCreditsUsedHeader` was the one header constant in
   * `src/sdk/models.ts` pinned to NOTHING.
   *
   * It matters more than the other two because its drift is SILENT. A route
   * that moves 404s loudly; a credits header name wrong by one segment reports
   * `creditsUsed: null` on every run forever, which is exactly the value the
   * field is documented to carry when Router reported no cost. Nothing else in
   * the repo could catch it: the stub hard-codes the same literal the SDK
   * expects, so SDK and fixture agree with each other while both disagree with
   * Router.
   *
   * This replaces the rot guard that stood here while the contract declared no
   * credits header — it watched for the arrival, and the arrival happened. The
   * name it brought MATCHES the constant, so the SDK was reading the right
   * header all along; this is what keeps that true through the next sync.
   */
  it("spells CREDITS_USED_HEADER the credits header the contract declares on runRouterModel's 200", async () => {
    const { runSuccessHeaderNames } = await readRouterRouteContract();
    // Sanity: the read works at all. A selector that silently returned nothing
    // would satisfy an "is it declared" check vacuously, which is the "empty
    // set reads as agreement" failure this file exists to refuse.
    expect(runSuccessHeaderNames).toContain(FALLBACK_PROVIDER_HEADER.toLowerCase());
    expect(runSuccessHeaderNames).toContain(DROPPED_PARAMS_HEADER.toLowerCase());

    const credits = runSuccessHeaderNames.filter((name) => name.includes("credits"));
    expect(
      credits,
      "the vendored Router contract changed which credits headers runRouterModel's 200 " +
        "declares. Exactly one is expected, and CREDITS_USED_HEADER in src/sdk/models.ts is " +
        "the SDK's copy of its name. If the header was REMOVED, comfy.models.run now reports " +
        "creditsUsed: null on every call and this pin is how you found out — do not delete it " +
        "to go green.",
    ).toEqual([CREDITS_USED_HEADER.toLowerCase()]);
  });

  /**
   * The queued twin of the pin above: `RequestHandle.collect` lifts
   * `creditsUsed` off `getRouterModelRequestResult`'s `200` with the same
   * `CREDITS_USED_HEADER`, so the contract's declared name has to stay it.
   */
  it("spells CREDITS_USED_HEADER the credits header the contract declares on the queued result read", async () => {
    const declared = await readSuccessHeaderNames("getRouterModelRequestResult");
    // Sanity: the read works at all, so an empty read cannot pass as "agreement".
    expect(declared).toContain("x-comfy-request-id");
    expect(
      declared.filter((name) => name.includes("credits")),
      "the vendored Router contract changed which credits headers getRouterModelRequestResult's " +
        "200 declares. Exactly one is expected, and CREDITS_USED_HEADER in src/sdk/models.ts is " +
        "the SDK's copy of its name, which RequestHandle.collect in src/sdk/modelRequests.ts " +
        "reads. If the header was REMOVED, a queued result reports creditsUsed: null on every " +
        "call and this pin is how you found out — do not delete it to go green.",
    ).toEqual([CREDITS_USED_HEADER.toLowerCase()]);
  });

  it("spells COMFY_ROUTER_BASE_URL the host the contract declares", async () => {
    const { serverUrl } = await readRouterRouteContract();
    expect(
      serverUrl,
      "the vendored Router contract moved servers[0].url — update COMFY_ROUTER_BASE_URL in " +
        "src/sdk/credentials.ts to match it",
    ).toBe(COMFY_ROUTER_BASE_URL);
  });

  it("addresses the route with `provider` then `model`, in that order", async () => {
    // The two segments are positional, so a contract that renamed or swapped
    // them would still contain both names while addressing a different model.
    // Asserted on both sides of the comparison: the contract's declared path
    // parameters, and the placeholders RUN_ROUTE_TEMPLATE actually fills.
    const { parameterNames } = await readRouterRouteContract();
    expect(
      parameterNames,
      "the vendored Router contract changed the runRouterModel path parameters — " +
        "RUN_ROUTE_TEMPLATE in src/sdk/models.ts and parseModelId in src/sdk/modelRoutes.ts " +
        "both assume " +
        "`{provider}` then `{model}`",
    ).toEqual(["provider", "model"]);
    expect(templatePlaceholders(RUN_ROUTE_TEMPLATE)).toEqual(parameterNames);
  });

  it("collects on exactly the statuses the contract paces with a Retry-After, bar one it declares", async () => {
    // `isCollectable` accepts a same-key resend on a 409 and a 504 and on
    // nothing else. For those two that is not a choice this SDK gets to make:
    // Router sends the collect `Retry-After` only where it still holds a
    // generation the key can collect, so the predicate's status set has to BE
    // the contract's. A sync that moved the header — onto a 429, or off the
    // 409 — would otherwise leave the SDK resending an answer nothing blesses.
    //
    // The contract ALSO declares that header on a `502` naming `provider_error`
    // (a poll leg that ended without a verdict, the key parked with its
    // handle). This SDK does not collect on it: that `502` is retried under the
    // same key on the ordinary backoff, ignoring the pace, and collecting would
    // only change the pace and the budget. Taking it is its own change. The day
    // `isCollectable` takes the `502`, move it from `DECLARED_NOT_COLLECTED` to
    // `COLLECTED` and give it its bucket below.
    const COLLECTED = [409, 504];
    const DECLARED_NOT_COLLECTED = [502];
    const { retryAfterStatuses } = await readRouterRouteContract();
    expect(
      retryAfterStatuses,
      "the vendored Router contract moved `Retry-After` on runRouterModel — update " +
        "isCollectable in src/sdk/retry.ts to match it",
    ).toEqual([...COLLECTED, ...DECLARED_NOT_COLLECTED].sort((a, b) => a - b));

    // And the bucket gates, which are what separate the collectable member of
    // each shared status from the refusal beside it.
    for (const status of COLLECTED) {
      const bucket = status === 409 ? "concurrency_limit_exceeded" : "deadline_exceeded";
      expect(isCollectable(status, bucket, 2), String(status)).toBe(true);
      expect(isCollectable(status, null, 2), String(status)).toBe(false);
      expect(isCollectable(status, bucket, null), String(status)).toBe(false);
    }
    for (const status of DECLARED_NOT_COLLECTED) {
      expect(isCollectable(status, "provider_error", 2), String(status)).toBe(false);
    }
  });

  it("sends a real request to the path the template fills in", async () => {
    // The constant is only worth pinning if it is what the call actually uses,
    // and `runUrl`/`fillRoute` are module-private — so this closes the loop the
    // only way that proves it: run a call and read the path off the wire.
    // Without it the two assertions above would agree with the contract while
    // `runUrl` built its URL from something else entirely.
    await withRouterStub(async (server) => {
      config({ credentials: "comfyui-test-credential", baseUrl: server.baseUrl });
      try {
        await comfy.models.run("bfl/flux-2-pro", {});
      } finally {
        config({ credentials: undefined, baseUrl: undefined });
      }
      expect(server.state.lastPath).toBe(
        RUN_ROUTE_TEMPLATE.replace("{provider}", "bfl").replace("{model}", "flux-2-pro"),
      );
    });
  });

  it("percent-encodes each segment rather than letting one add a path segment", async () => {
    // `req.url` is the raw request target, so an unencoded `/` or space would
    // show up here as one. The encoding moved into `fillRoute` with the
    // template; this is the assertion that it moved intact.
    await withRouterStub(async (server) => {
      config({ credentials: "comfyui-test-credential", baseUrl: server.baseUrl });
      try {
        await comfy.models.run("fal ai/flux#pro", {});
      } finally {
        config({ credentials: undefined, baseUrl: undefined });
      }
      expect(server.state.lastPath).toBe("/v2/models/fal%20ai/flux%23pro");
    });
  });
});

const NATIVE_KLING = {
  method: null,
  why: "Native Kling endpoints use provider-specific inputs and task IDs. The SDK exposes the generic model invocation and queue interfaces.",
} as const;

/**
 * Every operation the vendored contract declares, mapped to the
 * `comfy.models` method that calls it — or to `null` with the reason it is
 * deliberately not exposed.
 *
 * This is the ROUTE-COVERAGE half of the drift gate, and it exists because
 * the omission it catches already happened once: `spec/router-openapi.yaml`
 * has declared the catalog and per-model-schema routes since the day it was
 * vendored, and nothing in this repo called either of them or noticed. The
 * error-bucket check beside this one covers `x-comfy-error-types` and says so
 * in its own header; no check looked at `paths` at all.
 *
 * Every entry is a decision, so a `null` is as deliberate as a method name:
 * adding a route to the contract fails this test until somebody either writes
 * the method or writes down why there is none.
 */
const ROUTE_COVERAGE: Record<string, { method: keyof typeof models | null; why: string }> = {
  runRouterModel: { method: "run", why: "the synchronous invocation route." },
  listRouterModels: {
    method: "list",
    why: "the model catalog, walked page by page by `comfy.models.list`.",
  },
  getRouterModelInputSchema: {
    method: "schema",
    why: "the per-model OpenAPI document `comfy.models.schema` returns.",
  },
  getRouterModel: {
    method: null,
    why:
      "per-model catalog DETAIL (`RouterModelDetail`), which no `comfy.models` method reaches " +
      "today. It is not the schema document — that is `getRouterModelInputSchema` above — and " +
      "it is not needed to invoke a model, since `list()` already yields the identity fields " +
      "`run()` and `schema()` take. Exposing it is additive and unblocked; it is left out here " +
      "only because nothing has asked for it yet.",
  },
  estimateRouterModelCost: {
    method: "estimate",
    why:
      "the pre-run price quote (`POST .../estimate`), reached by `comfy.models.estimate`. It " +
      "runs nothing and charges nothing — there is no `Idempotency-Key` to replay under, since " +
      "the route reserves none — so it resolves to the same `CostEstimate` the queued submit's " +
      "acceptance already exposes on `handle.estimate`, read through the same parser.",
  },
  submitRouterModelRequest: {
    method: "submit",
    why: "the queued submission route — `comfy.models.submit` posts a request to it.",
  },
  getRouterModelRequestResult: {
    method: "handle",
    why:
      "the queued request's RESULT route, collected through the RequestHandle that " +
      "`comfy.models.submit`/`handle` return (`RequestHandle.get`), and by `subscribe`. It maps " +
      "to `handle` because that is the `comfy.models` method whose returned object addresses it.",
  },
  getRouterModelRequestStatus: {
    method: "handle",
    why:
      "the queued request's STATUS route, polled through the RequestHandle from " +
      "`comfy.models.submit`/`handle` (`RequestHandle.status`/`events`) and driven by `subscribe`.",
  },
  listRouterModelRequests: {
    method: null,
    why: "The SDK submits, collects, and cancels individual requests by ID. Listing across requests needs a separate SDK API for filters and pagination.",
  },
  createRouterNativeKlingImageToVideo: NATIVE_KLING,
  createRouterNativeKlingFlashImageToVideo: NATIVE_KLING,
  createRouterNativeKlingOmniVideo: NATIVE_KLING,
  createRouterNativeKlingFlashOmniVideo: NATIVE_KLING,
  getRouterNativeKlingTasks: NATIVE_KLING,
  createRouterNativeKlingTextToVideo: NATIVE_KLING,
  createRouterNativeKlingFlashTextToVideo: NATIVE_KLING,
  cancelRouterModelRequest: {
    method: "handle",
    why:
      "the queued request's CANCEL route (`RequestHandle.cancel`, and the best-effort cancel " +
      "`subscribe` issues on timeout), reached through the handle `comfy.models.submit`/`handle` " +
      "return.",
  },
};

describe("router route coverage (spec/router-openapi.yaml)", () => {
  it("accounts for every operation the contract declares", async () => {
    const declared = await readRouterOperations();
    const unaccounted = declared
      .map((operation) => operation.operationId)
      .filter((operationId) => !Object.hasOwn(ROUTE_COVERAGE, operationId));
    expect(
      unaccounted,
      "the vendored Router contract declares operations this SDK neither calls nor has " +
        "declared a reason for — add each to ROUTE_COVERAGE in this file, with the " +
        "`comfy.models` method that calls it or the reason there is none",
    ).toEqual([]);
  });

  it("declares no operation the contract does not", async () => {
    // The other direction: an entry left behind by a sync that REMOVED a route
    // would otherwise go on excusing coverage of something nobody serves.
    const declared = new Set((await readRouterOperations()).map((o) => o.operationId));
    const stale = Object.keys(ROUTE_COVERAGE).filter((operationId) => !declared.has(operationId));
    expect(
      stale,
      "ROUTE_COVERAGE names operations the vendored contract no longer declares",
    ).toEqual([]);
  });

  it("resolves every mapped operation to a real method on comfy.models", () => {
    for (const [operationId, { method }] of Object.entries(ROUTE_COVERAGE)) {
      if (method === null) continue;
      expect(models[method], `${operationId} maps to comfy.models.${method}`).toBeTypeOf(
        "function",
      );
    }
  });

  it("gives every unexposed operation a stated reason", () => {
    for (const [operationId, { method, why }] of Object.entries(ROUTE_COVERAGE)) {
      if (method !== null) continue;
      expect(why.length, `${operationId} is unexposed with no reason stated`).toBeGreaterThan(80);
    }
  });

  it("spells each discovery route the path the contract declares for it", async () => {
    // The same pinning `RUN_ROUTE_TEMPLATE` gets above, for the two routes
    // this SDK newly calls: a sync that moves either one reddens here rather
    // than turning the method into a 404 at runtime.
    const byId = new Map((await readRouterOperations()).map((o) => [o.operationId, o]));
    expect(byId.get("listRouterModels")?.path).toBe(CATALOG_ROUTE_TEMPLATE);
    expect(byId.get("listRouterModels")?.method).toBe("get");
    expect(byId.get("getRouterModelInputSchema")?.path).toBe(SCHEMA_ROUTE_TEMPLATE);
    expect(byId.get("getRouterModelInputSchema")?.method).toBe("get");
  });

  it("spells ESTIMATE_ROUTE_TEMPLATE the path the contract declares for estimateRouterModelCost", async () => {
    const byId = new Map((await readRouterOperations()).map((o) => [o.operationId, o]));
    expect(
      byId.get("estimateRouterModelCost")?.path,
      "the vendored Router contract moved the estimateRouterModelCost path — update " +
        "ESTIMATE_ROUTE_TEMPLATE in src/sdk/modelRequests.ts to match it (comfy.models.estimate " +
        "404s until you do)",
    ).toBe(ESTIMATE_ROUTE_TEMPLATE);
    expect(byId.get("estimateRouterModelCost")?.method).toBe("post");
    // The drift job reads the constant out of source text; hold it to the live one.
    expect(await readEstimateRouteTemplate()).toBe(ESTIMATE_ROUTE_TEMPLATE);
  });

  it("addresses the schema route with the same two segments the run route takes", async () => {
    // `parseModelId` is shared, so the two templates must fill the same
    // placeholders in the same order or one of the two callers is wrong.
    expect(templatePlaceholders(SCHEMA_ROUTE_TEMPLATE)).toEqual(
      templatePlaceholders(RUN_ROUTE_TEMPLATE),
    );
    expect(templatePlaceholders(CATALOG_ROUTE_TEMPLATE)).toEqual([]);
    expect(templatePlaceholders(ESTIMATE_ROUTE_TEMPLATE)).toEqual(
      templatePlaceholders(RUN_ROUTE_TEMPLATE),
    );
  });
});

describe("the operation extractor the coverage check reads through", () => {
  // Every shape below would otherwise drop an operation out of the coverage
  // set with the non-empty guard still satisfied — the silent miss ROUTE
  // COVERAGE exists to make impossible.
  const operation = (operationId: string) => ({ operationId, responses: {} });

  it("resolves a path item expressed as a local $ref rather than skipping it", () => {
    const doc = {
      paths: { "/v2/models": { $ref: "#/components/pathItems/catalog" } },
      components: { pathItems: { catalog: { get: operation("listRouterModels") } } },
    };
    expect(routerOperations(doc)).toEqual([
      { operationId: "listRouterModels", method: "get", path: "/v2/models" },
    ]);
  });

  it("refuses a path item that is not an object", () => {
    expect(() => routerOperations({ paths: { "/v2/models": null } })).toThrow(
      "malformed path item /v2/models",
    );
    expect(() => routerOperations({ paths: { "/v2/models": "get" } })).toThrow(
      "malformed path item /v2/models",
    );
    // An ARRAY is the shape a `typeof item !== "object"` test alone lets
    // through: it carries no method keys, so every operation under that path
    // vanishes while another path keeps the non-empty guard satisfied.
    expect(() => routerOperations({ paths: { "/v2/models": [] } })).toThrow(
      "malformed path item /v2/models",
    );
  });

  it("refuses an operationId declared twice, as it refuses one declared nowhere", () => {
    // Two operations under one id are both excused by a single ROUTE_COVERAGE
    // entry — and `find()` and `new Map()` consumers would disagree on which.
    const doc = {
      paths: {
        "/v2/models": { get: operation("listRouterModels") },
        "/v2/catalog": { get: operation("listRouterModels") },
      },
    };
    expect(() => routerOperations(doc)).toThrow(/"listRouterModels" is declared by both/);
    expect(() => routerOperations({ paths: { "/v2/models": { get: { responses: {} } } } })).toThrow(
      "declares no operationId",
    );
  });

  it("refuses an operation that declares no `200`, rather than reading it as no headers", () => {
    // A sync that moved success to `201` or to `2XX` would otherwise read as
    // "declares no credits header" — an absent response passing as agreement.
    const moved = { operationId: "runRouterModel", responses: { "201": { headers: {} } } };
    const doc = { paths: { "/v2/models/{model_id}": { post: moved } } };
    expect(() => successHeaderNames(doc, "runRouterModel")).toThrow(
      "`runRouterModel` declares no `200` response",
    );
    expect(() => runSuccessHeaderNames(doc, doc.paths["/v2/models/{model_id}"])).toThrow(
      "declares no `200` response",
    );
    // A declared `200` with no headers is still a truthful empty read.
    const bare = {
      paths: { "/v2/models/{model_id}": { post: { ...moved, responses: { "200": {} } } } },
    };
    expect(successHeaderNames(bare, "runRouterModel")).toEqual([]);
  });
});

/**
 * The four QUEUE routes (`comfy.models.submit` and the handle it returns), now
 * that the vendored contract DECLARES them.
 *
 * They used to be held out of the one-way sync, so this block pinned them by a
 * RELATION to the run route (each is that route plus a fixed suffix under a
 * `requests` collection) and carried a rot guard that fired the day the
 * collection arrived in `spec/router-openapi.yaml`. It has arrived — the four
 * `*RouterModelRequest*` operations are in the contract — so the pin is now a
 * comparison against the spec, the same shape the run route gets above: a sync
 * that moves any of the four reddens here rather than 404ing `submit` at
 * runtime. The relation is kept as a second, cheaper assertion because it is
 * still true and still documents the collection's shape.
 */
describe("queued model-request routes (spec/router-openapi.yaml)", () => {
  it("spells each queue constant the path the contract declares for its operation", async () => {
    const byId = new Map(
      (await readRouterOperations()).map((operation) => [operation.operationId, operation]),
    );
    const pins: [string, string, string, string][] = [
      // [operationId, HTTP method, the constant's value, its name]
      [
        "submitRouterModelRequest",
        "post",
        MODEL_REQUESTS_ROUTE_TEMPLATE,
        "MODEL_REQUESTS_ROUTE_TEMPLATE",
      ],
      [
        "getRouterModelRequestResult",
        "get",
        MODEL_REQUEST_ROUTE_TEMPLATE,
        "MODEL_REQUEST_ROUTE_TEMPLATE",
      ],
      [
        "getRouterModelRequestStatus",
        "get",
        MODEL_REQUEST_STATUS_ROUTE_TEMPLATE,
        "MODEL_REQUEST_STATUS_ROUTE_TEMPLATE",
      ],
      [
        "cancelRouterModelRequest",
        "put",
        MODEL_REQUEST_CANCEL_ROUTE_TEMPLATE,
        "MODEL_REQUEST_CANCEL_ROUTE_TEMPLATE",
      ],
    ];
    for (const [operationId, method, constant, name] of pins) {
      const declared = byId.get(operationId);
      expect(declared, `spec/router-openapi.yaml no longer declares ${operationId}`).toBeDefined();
      expect(
        declared?.path,
        `the vendored contract moved ${operationId} — update ${name} in src/sdk/modelRequests.ts`,
      ).toBe(constant);
      expect(declared?.method, `${operationId} changed HTTP method`).toBe(method);
    }
  });

  it("still extends the run route with a `requests` collection", () => {
    expect(MODEL_REQUESTS_ROUTE_TEMPLATE).toBe(`${RUN_ROUTE_TEMPLATE}/requests`);
    expect(MODEL_REQUEST_ROUTE_TEMPLATE).toBe(`${MODEL_REQUESTS_ROUTE_TEMPLATE}/{request_id}`);
    expect(MODEL_REQUEST_STATUS_ROUTE_TEMPLATE).toBe(`${MODEL_REQUEST_ROUTE_TEMPLATE}/status`);
    expect(MODEL_REQUEST_CANCEL_ROUTE_TEMPLATE).toBe(`${MODEL_REQUEST_ROUTE_TEMPLATE}/cancel`);
  });

  it("addresses each route with `provider`, `model`, then `request_id`", async () => {
    // Positional, exactly as the run route's two segments are: a template that
    // carried the right names in the wrong order would still fill in and still
    // address a different request.
    const { parameterNames } = await readRouterRouteContract();
    expect(templatePlaceholders(MODEL_REQUESTS_ROUTE_TEMPLATE)).toEqual(parameterNames);
    for (const template of [
      MODEL_REQUEST_ROUTE_TEMPLATE,
      MODEL_REQUEST_STATUS_ROUTE_TEMPLATE,
      MODEL_REQUEST_CANCEL_ROUTE_TEMPLATE,
    ]) {
      expect(templatePlaceholders(template)).toEqual([...parameterNames, "request_id"]);
    }
  });
});

/**
 * `RouterError.refusalSubject`'s two wire names — the `X-Comfy-Refusal-Subject`
 * header and the body's `refusal_subject` — and the `REFUSAL_SUBJECTS` list,
 * pinned to `spec/router-openapi.yaml`.
 *
 * The contract spells the closed vocabulary out only in prose — both the
 * header's and the body field's descriptions list it as backticked values after
 * "closed vocabulary:" — and declares no `enum`, so that list is what this
 * compares against. Both descriptions are read, so the two halves of the
 * contract cannot drift apart without one of them reddening here.
 */
describe("refusal subject wire names (spec/router-openapi.yaml)", () => {
  // Parsed as `unknown` and narrowed on every read rather than asserted to a
  // shape: `src/**` forbids unsafe type assertions, and a spec that moved a
  // node should redden the assertion that reads it, not reach it as a lie.
  const doc: unknown = parse(
    readFileSync(fileURLToPath(new URL("../../spec/router-openapi.yaml", import.meta.url)), "utf8"),
  );

  /** The value at `keys` under `value`, or `undefined` where a step is not a mapping. */
  function at(value: unknown, ...keys: string[]): unknown {
    let current = value;
    for (const key of keys) {
      if (typeof current !== "object" || current === null || Array.isArray(current)) {
        return undefined;
      }
      current = Object.hasOwn(current, key) ? Reflect.get(current, key) : undefined;
    }
    return current;
  }

  /** The entries of `value` when it is a mapping, else none. */
  function entries(value: unknown): [string, unknown][] {
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.entries(value)
      : [];
  }

  function text(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
  }

  const refusalSubjectProperty = (): unknown =>
    at(doc, "components", "schemas", "RouterErrorResponse", "properties", "refusal_subject");

  function vocabulary(description: string | undefined): string[] {
    const listed = /closed vocabulary:([^.]*)\./.exec(description ?? "")?.[1] ?? "";
    return [...listed.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
  }

  /** The name every response gives the shared RouterRefusalSubjectHeader. */
  function refusalHeaderNames(): string[] {
    const found: string[] = [];
    for (const [, response] of entries(at(doc, "components", "responses"))) {
      for (const [name, header] of entries(at(response, "headers"))) {
        if (at(header, "$ref") === "#/components/headers/RouterRefusalSubjectHeader") {
          found.push(name);
        }
      }
    }
    return found;
  }

  it("spells REFUSAL_SUBJECT_HEADER the header name the contract declares", () => {
    const names = refusalHeaderNames();
    expect(names.length, "no response declares RouterRefusalSubjectHeader").toBeGreaterThan(0);
    for (const name of names) {
      expect(
        name,
        "the vendored contract renamed the refusal-subject header — update " +
          "REFUSAL_SUBJECT_HEADER in src/sdk/routerErrors.ts",
      ).toBe(REFUSAL_SUBJECT_HEADER);
    }
  });

  it("reads the body's `refusal_subject`, a string field of RouterErrorResponse", () => {
    const property = refusalSubjectProperty();
    expect(
      property,
      "RouterErrorResponse no longer declares `refusal_subject` — update the body fallback " +
        "in src/sdk/routerErrors.ts and src/sdk/models.ts",
    ).toBeDefined();
    expect(at(property, "type")).toBe("string");
  });

  it("reads every RouterSpendBudgetDetail field, and the two RouterErrorResponse fields that carry one", () => {
    // `BudgetExceeded.budget` / `.blockingBudgets` read these by wire name. A
    // sync that adds or renames one should redden here rather than have the
    // parser drop it without a word.
    const schema = at(doc, "components", "schemas", "RouterSpendBudgetDetail");
    const declared = entries(at(schema, "properties")).map(([name]) => name);
    expect(declared.length, "could not read RouterSpendBudgetDetail.properties").toBeGreaterThan(0);
    expect(
      [...declared].sort(),
      "update SPEND_BUDGET_DETAIL_FIELDS, SpendBudgetDetail and parseSpendBudget in " +
        "src/sdk/routerErrors.ts",
    ).toEqual([...SPEND_BUDGET_DETAIL_FIELDS].sort());
    // The parser drops an entry missing one of the first three, so those must
    // be exactly the fields the contract requires.
    expect(at(schema, "required")).toEqual(SPEND_BUDGET_DETAIL_FIELDS.slice(0, 3));
    // `parseSpendBudget` keeps the identifiers only as strings and the amounts
    // only as integers, so a retyped field would be dropped without a word.
    const types = Object.fromEntries(
      SPEND_BUDGET_DETAIL_FIELDS.map((name) => [name, at(schema, "properties", name, "type")]),
    );
    expect(types, "update parseSpendBudget in src/sdk/routerErrors.ts").toEqual({
      scope_kind: "string",
      resets_at: "string",
      set_by: "string",
      id: "string",
      scope_id: "string",
      mode: "string",
      limit_micro_usd: "integer",
      spent_micro_usd: "integer",
      limit_credits: "integer",
      spent_credits: "integer",
    });
    const ref = "#/components/schemas/RouterSpendBudgetDetail";
    const properties = at(doc, "components", "schemas", "RouterErrorResponse", "properties");
    expect(at(properties, "budget", "$ref")).toBe(ref);
    expect(at(properties, "blocking_budgets", "type")).toBe("array");
    expect(at(properties, "blocking_budgets", "items", "$ref")).toBe(ref);
  });

  it("answers an estimate with a bare RouterCostEstimate, the body costEstimateOf reads", () => {
    const ok = at(doc, "paths", ESTIMATE_ROUTE_TEMPLATE, "post", "responses", "200");
    expect(
      at(ok, "content", "application/json", "schema", "$ref"),
      "the contract changed what the estimate route's 200 carries: update `estimate` in " +
        "src/sdk/modelRequests.ts, which parses the whole body as the quote and would reject " +
        "every answer as invalid_response",
    ).toBe("#/components/schemas/RouterCostEstimate");
  });

  it("reads the RouterWarning shape the contract declares, once it declares one", () => {
    // `CostEstimate.warnings` is read ahead of the vendored contract, which
    // does not declare it yet. Until a sync brings it there is nothing to
    // compare, so this passes; from then on a renamed, added or no longer
    // required field reddens here rather than having `parseWarningEntry` drop
    // every note without a word.
    const property = at(
      doc,
      "components",
      "schemas",
      "RouterCostEstimate",
      "properties",
      "warnings",
    );
    const schema = at(doc, "components", "schemas", "RouterWarning");
    if (property === undefined && schema === undefined) return;
    const hint = "update RouterWarning and parseWarningEntry in src/sdk/modelRequests.ts";
    expect(at(property, "type"), hint).toBe("array");
    expect(at(property, "items", "$ref"), hint).toBe("#/components/schemas/RouterWarning");
    const types = Object.fromEntries(
      entries(at(schema, "properties")).map(([name, value]) => [name, at(value, "type")]),
    );
    expect(types, hint).toEqual({ code: "string", field: "string", message: "string" });
    expect(at(schema, "required"), hint).toEqual(["code", "field", "message"]);
  });

  it("lists REFUSAL_SUBJECTS exactly as the contract's closed vocabulary", () => {
    const fromHeader = vocabulary(
      text(at(doc, "components", "headers", "RouterRefusalSubjectHeader", "description")),
    );
    const fromBody = vocabulary(text(at(refusalSubjectProperty(), "description")));
    // Guard the prose parse itself: an empty read would make the comparison
    // below vacuous rather than wrong.
    expect(fromHeader.length, "could not read the header's closed vocabulary").toBeGreaterThan(0);
    expect(fromHeader, "update REFUSAL_SUBJECTS in src/sdk/routerErrors.ts").toEqual([
      ...REFUSAL_SUBJECTS,
    ]);
    expect(fromBody, "update REFUSAL_SUBJECTS in src/sdk/routerErrors.ts").toEqual([
      ...REFUSAL_SUBJECTS,
    ]);
  });
});
