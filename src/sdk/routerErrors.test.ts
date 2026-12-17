import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  BudgetCheckUnavailable,
  BudgetExceeded,
  ByokCredentialRejected,
  Cancelled,
  ClientDisconnected,
  ConcurrencyLimitExceeded,
  ContentPolicyViolation,
  DeadlineExceeded,
  ERROR_TYPE_HEADER,
  errorFromCompletion,
  Forbidden,
  InsufficientCredits,
  InternalError,
  InvalidInput,
  ModelNotFound,
  NoOutput,
  PersistOutputsForbidden,
  NotEnabled,
  ProviderError,
  ProviderTimeout,
  QueueBacklogFull,
  QueueTimeout,
  RateLimited,
  REFUSAL_SUBJECT_HEADER,
  REFUSAL_SUBJECTS,
  REQUEST_ERROR_TYPES,
  REQUEST_ID_HEADER,
  parseRetryAfter,
  RequestNotFound,
  ResultExpired,
  RETRY_AFTER_HEADER,
  ROUTER_ERROR_TYPES,
  RouterError,
  ServiceUnavailable,
  TRANSPORT_ERROR_TYPES,
  Unauthorized,
  toRouterError,
  type RouterErrorType,
  type ValidationErrorDetail,
} from "./routerErrors.js";

/** The bucket → class table, stated here independently of the module's own. */
const CLASSES: Array<[RouterErrorType, typeof RouterError]> = [
  ["invalid_input", InvalidInput],
  ["content_policy_violation", ContentPolicyViolation],
  ["provider_error", ProviderError],
  ["provider_timeout", ProviderTimeout],
  ["insufficient_credits", InsufficientCredits],
  ["budget_exceeded", BudgetExceeded],
  ["budget_check_unavailable", BudgetCheckUnavailable],
  ["model_not_found", ModelNotFound],
  ["unauthorized", Unauthorized],
  ["forbidden", Forbidden],
  ["concurrency_limit_exceeded", ConcurrencyLimitExceeded],
  ["client_disconnected", ClientDisconnected],
  ["internal_error", InternalError],
  ["deadline_exceeded", DeadlineExceeded],
  ["not_enabled", NotEnabled],
  ["service_unavailable", ServiceUnavailable],
  ["rate_limited", RateLimited],
  ["cancelled", Cancelled],
  ["queue_timeout", QueueTimeout],
  ["request_not_found", RequestNotFound],
  ["queue_backlog_full", QueueBacklogFull],
  ["result_expired", ResultExpired],
  ["byok_credential_rejected", ByokCredentialRejected],
  ["no_output", NoOutput],
  ["persist_outputs_forbidden", PersistOutputsForbidden],
];

/**
 * A stubbed Router error response. Real `Response`/`Headers` objects, so the
 * case-insensitive header lookup and the JSON round-trip are exercised rather
 * than assumed away by a hand-rolled fake.
 */
function stubErrorResponse(
  status: number,
  body: unknown,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function raise(response: Response): Promise<never> {
  throw toRouterError(response.status, response.headers, await response.json());
}

describe("the closed error-type set", () => {
  it("is the ten request-level buckets plus the fifteen transport-level ones", () => {
    expect(REQUEST_ERROR_TYPES).toHaveLength(10);
    expect(TRANSPORT_ERROR_TYPES).toHaveLength(15);
    expect(new Set(ROUTER_ERROR_TYPES).size).toBe(25);
    // The whole set is the two tiers and nothing else, and each tier keeps its
    // own order inside it. It is not `[...REQUEST, ...TRANSPORT]`: the contract
    // lists the transport-level `budget_check_unavailable` among the
    // request-level buckets and `byok_credential_rejected`, a request-level
    // bucket, after the transport-level ones, and
    // `router-spec-coverage.test.ts` pins that order.
    expect([...ROUTER_ERROR_TYPES].sort()).toEqual(
      [...REQUEST_ERROR_TYPES, ...TRANSPORT_ERROR_TYPES].sort(),
    );
    const inTier = (tier: readonly string[]) => ROUTER_ERROR_TYPES.filter((t) => tier.includes(t));
    expect(inTier(REQUEST_ERROR_TYPES)).toEqual([...REQUEST_ERROR_TYPES]);
    expect(inTier(TRANSPORT_ERROR_TYPES)).toEqual([...TRANSPORT_ERROR_TYPES]);
  });

  it("has exactly one class per bucket, and no class outside it", () => {
    expect(CLASSES.map(([type]) => type)).toEqual([...ROUTER_ERROR_TYPES]);
    expect(new Set(CLASSES.map(([, cls]) => cls)).size).toBe(ROUTER_ERROR_TYPES.length);
  });

  it("declares each class's own errorType, matching its bucket", () => {
    for (const [type, cls] of CLASSES) {
      expect(cls.errorType).toBe(type);
    }
  });

  it("omits the buckets deferred past this release", () => {
    // Adding one of these is a decision someone makes on purpose, in lockstep
    // with the server and the sibling SDK — not a constant that quietly widens
    // a set two SDKs build their exception hierarchies from. `cancelled` and
    // `queue_timeout` used to sit here too; the vendored contract now declares
    // them (with `request_not_found`), so they are typed above rather than
    // deferred, and only `file_download_error` remains out of the spec.
    for (const deferred of ["file_download_error"]) {
      expect(ROUTER_ERROR_TYPES).not.toContain(deferred);
    }
  });
});

describe("the class hierarchy", () => {
  it.each(CLASSES)("%s is a RouterError and an Error", (_type, cls) => {
    const err = new cls("boom");
    expect(err).toBeInstanceOf(cls);
    expect(err).toBeInstanceOf(RouterError);
    expect(err).toBeInstanceOf(Error);
  });

  it.each(CLASSES)("%s carries its own name for logs and stack traces", (_type, cls) => {
    const err = new cls("boom");
    expect(err.name).toBe(cls.name);
    expect(String(err)).toBe(`${cls.name}: boom`);
    expect(err.stack).toContain(cls.name);
  });

  it("defaults a bare RouterError to no bucket at all, without rewriting a known one", () => {
    // The empty string reads as "no bucket", and it is deliberately NOT
    // `internal_error`: that is a real member of the closed set, so
    // defaulting to it would make "we could not tell which bucket this is"
    // indistinguishable from "the server said Router itself failed". The
    // Python SDK's base declares `error_type = ""` for the same reason and
    // `surface-parity.test.ts` compares the two.
    expect(new RouterError("boom").errorType).toBe("");
    expect(new RouterError("boom", { errorType: "file_download_error" }).errorType).toBe(
      "file_download_error",
    );
    // Every subclass still reports its own bucket — the base default is not
    // inherited by anything that declares one.
    for (const [type, cls] of CLASSES) {
      expect(new cls("boom").errorType).toBe(type);
    }
  });

  it("carries requestId and httpStatus on every class, defaulting to null", () => {
    for (const [, cls] of CLASSES) {
      const carried = new cls("boom", { requestId: "req-1", httpStatus: 502 });
      expect(carried.requestId).toBe("req-1");
      expect(carried.httpStatus).toBe(502);

      const bare = new cls("boom");
      expect(bare.requestId).toBeNull();
      expect(bare.httpStatus).toBeNull();
    }
  });
});

describe("instanceof under an ES5 down-level build", () => {
  // Extending a built-in is the classic `instanceof` trap: a consumer who
  // down-levels this package's ES2022 output to ES5 gets a constructor whose
  // returned object is chained to `Error.prototype`, so `err instanceof
  // ContentPolicyViolation` is false for an error the SDK itself threw. The
  // `Object.setPrototypeOf` line in the module is what prevents it — deleting
  // that line makes this suite fail, which is the point of testing the built
  // output rather than asserting the chain in the same target that authored it.
  //
  // The module is transpiled and evaluated in isolation, which it can be
  // because it imports nothing.
  const source = readFileSync(
    fileURLToPath(new URL("./routerErrors.ts", import.meta.url)),
    "utf-8",
  );

  function buildEs5(src: string): Record<string, any> {
    const { outputText } = ts.transpileModule(src, {
      compilerOptions: { target: ts.ScriptTarget.ES5, module: ts.ModuleKind.CommonJS },
    });
    const moduleExports: Record<string, any> = {};
    new Function("exports", "require", outputText)(moduleExports, () => {
      throw new Error("the ES5 build must not require anything");
    });
    return moduleExports;
  }

  const es5 = buildEs5(source);

  it.each(CLASSES.map(([type, cls]) => [type, cls.name] as const))(
    "%s survives the down-level as an instanceof-checkable class",
    (type, className) => {
      const err = es5.toRouterError(400, new Headers({ [ERROR_TYPE_HEADER]: type }), {
        detail: "boom",
      });
      expect(err).toBeInstanceOf(es5[className]);
      expect(err).toBeInstanceOf(es5.RouterError);
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe(className);
    },
  );

  it("fails without the explicit prototype restoration (the guard is load-bearing)", () => {
    const unguarded = buildEs5(source.replace(/^\s*Object\.setPrototypeOf\(.*\n/m, ""));
    expect(source).toMatch(/Object\.setPrototypeOf\(this, new\.target\.prototype\);/);
    expect(new unguarded.ContentPolicyViolation("boom")).not.toBeInstanceOf(
      unguarded.ContentPolicyViolation,
    );
  });
});

describe("toRouterError", () => {
  it.each(CLASSES)(
    "throws and catches %s from a stubbed error response",
    async (type, expectedClass) => {
      const response = stubErrorResponse(
        400,
        { detail: "the server said no", error_type: type },
        { [ERROR_TYPE_HEADER]: type, [REQUEST_ID_HEADER]: "6f1a1a6e-6a53-4a5f-9d3a-2b3b0a1f9c21" },
      );

      let caught: unknown;
      try {
        await raise(response);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(expectedClass);
      const err = caught as RouterError;
      expect(err.errorType).toBe(type);
      expect(err.message).toBe("the server said no");
      expect(err.requestId).toBe("6f1a1a6e-6a53-4a5f-9d3a-2b3b0a1f9c21");
      expect(err.httpStatus).toBe(400);
    },
  );

  it("carries a string body code as refusalCode, and null when the body has none", () => {
    const headers = new Headers({ [ERROR_TYPE_HEADER]: "rate_limited" });
    expect(toRouterError(429, headers, { detail: "slow down" }).refusalCode).toBeNull();
    expect(toRouterError(429, headers, null).refusalCode).toBeNull();
    expect(toRouterError(429, headers, { code: 7 }).refusalCode).toBeNull();
    expect(toRouterError(429, headers, { code: "router.realtime.rate_limited" }).refusalCode).toBe(
      "router.realtime.rate_limited",
    );
    expect(new RouterError("x").refusalCode).toBeNull();
  });

  it("reads the bucket off the header even when the body disagrees", () => {
    // The header is the contract: the 422 body carries no error_type at all,
    // so a body field can never be the primary source.
    const err = toRouterError(
      400,
      new Headers({ [ERROR_TYPE_HEADER]: "content_policy_violation" }),
      { detail: "refused", error_type: "provider_error" },
    );
    expect(err).toBeInstanceOf(ContentPolicyViolation);
  });

  it("falls back to the body's error_type when the header is absent", () => {
    const err = toRouterError(502, new Headers(), {
      detail: "upstream said no",
      error_type: "provider_error",
    });
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.errorType).toBe("provider_error");
  });

  it("falls back to the status when neither header nor body names a bucket", () => {
    expect(toRouterError(401, new Headers(), null)).toBeInstanceOf(Unauthorized);
    expect(toRouterError(402, new Headers(), null)).toBeInstanceOf(InsufficientCredits);
    expect(toRouterError(404, new Headers(), null)).toBeInstanceOf(ModelNotFound);
    expect(toRouterError(429, new Headers(), null)).toBeInstanceOf(ConcurrencyLimitExceeded);
    expect(toRouterError(499, new Headers(), null)).toBeInstanceOf(ClientDisconnected);
    expect(toRouterError(502, new Headers(), null)).toBeInstanceOf(ProviderError);
    expect(toRouterError(504, new Headers(), null)).toBeInstanceOf(ProviderTimeout);
  });

  it("keeps naming the older bucket where two of them share a status", () => {
    // `not_enabled`, `rate_limited` and `deadline_exceeded` share 403, 429 and
    // 504 with an older bucket, and a response with no header carries no
    // evidence of which one it is. The fallback table is for responses that
    // never reached Router at all, so it keeps the answer it has always given
    // rather than relabelling those failures on the least evidence available;
    // the header is what disambiguates, and Router always sets it.
    const headerless = new Headers();
    expect(toRouterError(403, headerless, null)).toBeInstanceOf(Forbidden);
    expect(toRouterError(403, headerless, null).errorType).toBe("forbidden");
    expect(toRouterError(429, headerless, null)).toBeInstanceOf(ConcurrencyLimitExceeded);
    expect(toRouterError(504, headerless, null)).toBeInstanceOf(ProviderTimeout);
  });

  it("tells byok_credential_rejected from unauthorized on a 401 by the header alone", () => {
    // Both answer `401`. The first says the provider refused the key the caller
    // supplied for it, the second that the Comfy credential was missing or bad,
    // so a caller who rotates the wrong key gets nowhere. A header-less `401`
    // keeps reading as `unauthorized`, as the status table above has always
    // said, because it carries no evidence of which one it is.
    const byok = toRouterError(
      401,
      new Headers({ [ERROR_TYPE_HEADER]: "byok_credential_rejected" }),
      {
        detail: "The provider rejected the key supplied for this call.",
      },
    );
    expect(byok).toBeInstanceOf(ByokCredentialRejected);
    expect(byok).toBeInstanceOf(RouterError);
    expect(byok).not.toBeInstanceOf(Unauthorized);
    expect(byok.errorType).toBe("byok_credential_rejected");
    expect(byok.httpStatus).toBe(401);
    expect(toRouterError(401, new Headers(), null)).toBeInstanceOf(Unauthorized);
  });

  it("tells budget_exceeded from insufficient_credits on a 402 by the header alone", () => {
    // Both answer `402`. The first says a hard spend cap stopped the call, the
    // second that the workspace is out of credits, so a caller who tops up
    // credits for a cap breach gets nowhere. A header-less `402` keeps reading
    // as `insufficient_credits`, as the status table has always said.
    const capped = toRouterError(402, new Headers({ [ERROR_TYPE_HEADER]: "budget_exceeded" }), {
      detail: "A hard spend cap has been reached.",
      error_type: "budget_exceeded",
    });
    expect(capped).toBeInstanceOf(BudgetExceeded);
    expect(capped).toBeInstanceOf(RouterError);
    expect(capped).not.toBeInstanceOf(InsufficientCredits);
    expect(capped.errorType).toBe("budget_exceeded");
    expect(capped.httpStatus).toBe(402);
    expect(capped.message).toBe("A hard spend cap has been reached.");
    expect(toRouterError(402, new Headers(), null)).toBeInstanceOf(InsufficientCredits);
  });

  it("reads a budget_exceeded body's budget detail, keeping only what it carried", () => {
    // A non-Owner sees the three required fields and nothing else: the
    // identifiers, mode and amounts are absent, and absent must stay absent —
    // not `undefined`-valued keys, and never a zero that reads as "nothing spent".
    const visible = { scope_kind: "workspace", resets_at: "2026-12-01T00:00:00Z", set_by: "owner" };
    const capped = toRouterError(402, new Headers({ [ERROR_TYPE_HEADER]: "budget_exceeded" }), {
      detail: "A hard spend cap has been reached.",
      error_type: "budget_exceeded",
      budget: visible,
      blocking_budgets: [
        visible,
        // Dropped whole: a required field is missing or mistyped.
        { scope_kind: "workspace", resets_at: "2026-12-01T00:00:00Z" },
        { ...visible, set_by: 7 },
        // Dropped whole: blank says no more than absent does.
        { ...visible, scope_kind: "" },
        { ...visible, set_by: "  " },
        "workspace",
        null,
        // Kept, minus the optional fields that are not what the contract says.
        { ...visible, id: 9, mode: "hard", spent_micro_usd: 2 ** 53, limit_credits: 1.5 },
      ],
    });
    expect(capped).toBeInstanceOf(BudgetExceeded);
    const { budget, blockingBudgets } = capped as BudgetExceeded;
    const expected = { scopeKind: "workspace", resetsAt: "2026-12-01T00:00:00Z", setBy: "owner" };
    expect(budget).toStrictEqual(expected);
    expect(Object.keys(budget ?? {})).toEqual(["scopeKind", "resetsAt", "setBy"]);
    expect(blockingBudgets).toStrictEqual([expected, { ...expected, mode: "hard" }]);
    expect(Object.isFrozen(budget)).toBe(true);
    expect(Object.isFrozen(blockingBudgets)).toBe(true);
    expect(blockingBudgets.every((b) => Object.isFrozen(b))).toBe(true);
  });

  it("leaves budget undefined and blockingBudgets empty when the body carries no detail", () => {
    for (const body of [
      null,
      { error_type: "budget_exceeded" },
      { budget: "workspace", blocking_budgets: { scope_kind: "workspace" } },
    ]) {
      const capped = toRouterError(
        402,
        new Headers({ [ERROR_TYPE_HEADER]: "budget_exceeded" }),
        body,
      ) as BudgetExceeded;
      expect(capped, JSON.stringify(body)).toBeInstanceOf(BudgetExceeded);
      expect(capped.budget).toBeUndefined();
      expect(capped.blockingBudgets).toEqual([]);
    }
    // Built by hand, as an integrator's test double would be.
    const bare = new BudgetExceeded("capped");
    expect(bare.budget).toBeUndefined();
    expect(bare.blockingBudgets).toEqual([]);
  });

  it("copies and freezes the budget detail a hand-built BudgetExceeded is given", () => {
    const budget = { scopeKind: "workspace", resetsAt: "2026-12-01T00:00:00Z", setBy: "owner" };
    const entry = { ...budget, mode: "hard" };
    const capped = new BudgetExceeded("capped", { budget, blockingBudgets: [entry] });
    budget.scopeKind = "user";
    entry.mode = "soft";
    expect(capped.budget?.scopeKind).toBe("workspace");
    expect(capped.blockingBudgets[0]?.mode).toBe("hard");
    expect(Object.isFrozen(capped.budget)).toBe(true);
    expect(capped.blockingBudgets.every((b) => Object.isFrozen(b))).toBe(true);
  });

  it("reads budget detail off a queued completion that reports budget_exceeded", () => {
    const err = errorFromCompletion(
      {
        status: "COMPLETED",
        error_type: "budget_exceeded",
        detail: "A hard spend cap has been reached.",
        budget: { scope_kind: "workspace", resets_at: "2026-12-01T00:00:00Z", set_by: "owner" },
      },
      "req_1",
    );
    expect(err).toBeInstanceOf(BudgetExceeded);
    expect((err as BudgetExceeded).budget?.scopeKind).toBe("workspace");
    expect(err?.httpStatus).toBeNull();
  });

  it("tells budget_check_unavailable from service_unavailable on a 503, keeping its Retry-After", () => {
    // Both answer `503` and both clear on their own; the bucket says which
    // dependency could not answer. The contract asks for a wait of
    // `Retry-After` first, so the pace must survive onto the error.
    const unchecked = toRouterError(
      503,
      new Headers({ [ERROR_TYPE_HEADER]: "budget_check_unavailable", [RETRY_AFTER_HEADER]: "3" }),
      { detail: "A hard spend cap could not be checked.", error_type: "budget_check_unavailable" },
    );
    expect(unchecked).toBeInstanceOf(BudgetCheckUnavailable);
    expect(unchecked).not.toBeInstanceOf(ServiceUnavailable);
    expect(unchecked).not.toBeInstanceOf(BudgetExceeded);
    expect(unchecked.errorType).toBe("budget_check_unavailable");
    expect(unchecked.httpStatus).toBe(503);
    expect(unchecked.retryAfter).toBe(3);
    // A header-less 503 still raises the base class: see the no-mapping test.
    expect(toRouterError(503, new Headers(), null).constructor).toBe(RouterError);
  });

  it("raises ResultExpired for a 410 that names result_expired, and is not request_not_found", () => {
    const expired = toRouterError(410, new Headers({ [ERROR_TYPE_HEADER]: "result_expired" }), {
      detail: "The result is no longer stored.",
    });
    expect(expired).toBeInstanceOf(ResultExpired);
    expect(expired).toBeInstanceOf(RouterError);
    expect(expired).not.toBeInstanceOf(RequestNotFound);
    expect(expired.errorType).toBe("result_expired");
    expect(expired.httpStatus).toBe(410);
    expect(expired.message).toBe("The result is no longer stored.");
  });

  it("raises the base RouterError, with no bucket, for a status with no mapping", () => {
    // A status the table deliberately does not name carries no evidence of
    // which bucket it is, so the SDK says so rather than guessing. There is
    // no trailing `|| "internal_error"` on the resolution: `internal_error`
    // is a real bucket in the closed set, and answering with it here would
    // put a claim on the wire that the response never made. The Python SDK
    // does exactly this, and `surface-parity.test.ts` asserts the two tables
    // and the two base defaults agree.
    //
    // - 400 carries either `invalid_input` or `content_policy_violation`, and
    //   those differ in whether a retry can ever succeed.
    // - 422's bucket rides ONLY on the header (its body is the `detail[]`
    //   array and has no `error_type`), so a header-less one is ambiguous.
    // - 503 from an intermediary is not Router's own `service_unavailable`.
    // - 500 is not automatically Router's `internal_error` either.
    // - 410 names `result_expired` only on the header, and the Python SDK's
    //   table maps no `410` either.
    for (const status of [400, 422, 503, 500, 418, 410]) {
      const err = toRouterError(status, new Headers(), null);
      expect(err.constructor, `HTTP ${String(status)} should raise the base class`).toBe(
        RouterError,
      );
      expect(err).not.toBeInstanceOf(InternalError);
      expect(err).not.toBeInstanceOf(InvalidInput);
      expect(err.errorType).toBe("");
      expect(err.httpStatus).toBe(status);
      expect(err.message).toBe(`HTTP ${String(status)}`);
    }
  });

  it("still resolves a 400 or 422 that DOES name its bucket", () => {
    // Dropping 400/422 from the status table changes the header-less case
    // only. Router itself always sets `X-Comfy-Error-Type`, so the responses
    // an integrator actually sees are unaffected — including the one the
    // guess used to get wrong, a 422 refusal that is a deterministic content
    // policy violation rather than something to fix and resend.
    const invalid = toRouterError(422, new Headers({ [ERROR_TYPE_HEADER]: "invalid_input" }), {
      detail: [{ loc: ["body", "prompt"], msg: "field required", type: "missing" }],
    });
    expect(invalid).toBeInstanceOf(InvalidInput);
    expect(invalid.errorType).toBe("invalid_input");
    expect((invalid as InvalidInput).detail).toHaveLength(1);
    expect((invalid as InvalidInput).detail[0].type).toBe("missing");

    const refused = toRouterError(
      422,
      new Headers({ [ERROR_TYPE_HEADER]: "content_policy_violation" }),
      { detail: "refused" },
    );
    expect(refused).toBeInstanceOf(ContentPolicyViolation);
    expect(refused).not.toBeInstanceOf(InvalidInput);
    expect(refused.errorType).toBe("content_policy_violation");
    expect(refused.message).toBe("refused");

    // The body's `error_type` is the second source and works the same way —
    // the request-level 400 shape carries one even when a header is stripped
    // in transit.
    const fromBody = toRouterError(400, new Headers(), {
      detail: "no",
      error_type: "invalid_input",
    });
    expect(fromBody).toBeInstanceOf(InvalidInput);
    expect(fromBody.errorType).toBe("invalid_input");
  });

  it("resolves the buckets that only the header can name", () => {
    const notEnabled = toRouterError(
      403,
      new Headers({ [ERROR_TYPE_HEADER]: "not_enabled", [REQUEST_ID_HEADER]: "req-403" }),
      { detail: "Comfy Router is not switched on for this caller yet.", error_type: "not_enabled" },
    );
    expect(notEnabled).toBeInstanceOf(NotEnabled);
    expect(notEnabled).not.toBeInstanceOf(Forbidden);
    expect(notEnabled.errorType).toBe("not_enabled");
    expect(notEnabled.httpStatus).toBe(403);
    expect(notEnabled.requestId).toBe("req-403");
    expect(notEnabled.message).toBe("Comfy Router is not switched on for this caller yet.");

    const unavailable = toRouterError(
      503,
      new Headers({ [ERROR_TYPE_HEADER]: "service_unavailable", [REQUEST_ID_HEADER]: "req-503" }),
      { detail: "a dependency is down; retry with backoff", error_type: "service_unavailable" },
    );
    expect(unavailable).toBeInstanceOf(ServiceUnavailable);
    expect(unavailable).not.toBeInstanceOf(InternalError);
    expect(unavailable.errorType).toBe("service_unavailable");
    expect(unavailable.httpStatus).toBe(503);
    expect(unavailable.requestId).toBe("req-503");

    expect(
      toRouterError(429, new Headers({ [ERROR_TYPE_HEADER]: "rate_limited" }), null),
    ).toBeInstanceOf(RateLimited);
    expect(
      toRouterError(504, new Headers({ [ERROR_TYPE_HEADER]: "deadline_exceeded" }), null),
    ).toBeInstanceOf(DeadlineExceeded);
  });

  it("leaves requestId null when the response carried no id", () => {
    expect(toRouterError(500, new Headers(), null).requestId).toBeNull();
  });

  it("survives a body that is not an object at all", () => {
    for (const body of [null, undefined, "plain text", 42, ["a"]]) {
      const err = toRouterError(502, new Headers({ [ERROR_TYPE_HEADER]: "provider_error" }), body);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err.message).toBe("HTTP 502");
    }
  });
});

describe("an error_type from a newer server", () => {
  // SDKs are pinned by users while the server moves. An unrecognized bucket
  // must degrade to the base class rather than throw something untyped —
  // "treat an unknown value as internal_error" is advice for the caller, not
  // licence for the SDK to rewrite what the server actually said.
  it.each(["file_download_error", "something_invented_next_year"])(
    "produces the base RouterError carrying %s verbatim",
    (unknownType) => {
      const err = toRouterError(
        500,
        new Headers({ [ERROR_TYPE_HEADER]: unknownType, [REQUEST_ID_HEADER]: "req-9" }),
        { detail: "a bucket this release has never heard of", error_type: unknownType },
      );

      expect(err).toBeInstanceOf(RouterError);
      expect(err.constructor).toBe(RouterError);
      expect(err.errorType).toBe(unknownType);
      expect(err.requestId).toBe("req-9");
      expect(err.message).toBe("a bucket this release has never heard of");
    },
  );

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "does not resolve %s off Object.prototype",
    (inherited) => {
      // A bucket→class table is an object, and an object answers for every key
      // on Object.prototype. Resolving one would hand back something that is
      // not a RouterError — an untyped throw by another route.
      const err = toRouterError(500, new Headers({ [ERROR_TYPE_HEADER]: inherited }), {
        detail: "hostile bucket",
      });
      expect(err).toBeInstanceOf(RouterError);
      expect(err.constructor).toBe(RouterError);
      expect(err.errorType).toBe(inherited);
      expect(err.message).toBe("hostile bucket");
    },
  );

  it("is catchable as a RouterError", async () => {
    const response = stubErrorResponse(
      500,
      { detail: "nope", error_type: "file_download_error" },
      { [ERROR_TYPE_HEADER]: "file_download_error" },
    );
    await expect(raise(response)).rejects.toBeInstanceOf(RouterError);
  });
});

describe("InvalidInput and the 422 detail[] shape", () => {
  const validationBody = {
    detail: [
      {
        loc: ["body", "image_url"],
        msg: "Image is smaller than the minimum supported size",
        type: "image_too_small",
        ctx: { min_width: 512, min_height: 512 },
        input: "https://example.com/tiny.png",
      },
      {
        loc: ["body", "images", 0],
        msg: "Input should be greater than 8",
        type: "greater_than",
        ctx: { limit_value: 8 },
      },
      { loc: ["body", "prompt"], msg: "Field required", type: "missing" },
    ],
  };

  function raise422(): InvalidInput {
    const err = toRouterError(
      422,
      new Headers({ [ERROR_TYPE_HEADER]: "invalid_input", [REQUEST_ID_HEADER]: "req-422" }),
      validationBody,
    );
    expect(err).toBeInstanceOf(InvalidInput);
    return err as InvalidInput;
  }

  it("exposes every entry as structured data, not a flattened string", () => {
    const err = raise422();
    expect(err.detail).toHaveLength(3);

    const [first, second, third] = err.detail;
    expect(first.loc).toEqual(["body", "image_url"]);
    expect(first.msg).toBe("Image is smaller than the minimum supported size");
    expect(first.type).toBe("image_too_small");
    expect(first.ctx).toEqual({ min_width: 512, min_height: 512 });
    expect(first.input).toBe("https://example.com/tiny.png");

    // An integer segment indexes into an array and must stay a number.
    expect(second.loc).toEqual(["body", "images", 0]);
    expect(second.ctx).toEqual({ limit_value: 8 });

    // ctx and input are absent when the provider carried neither.
    expect(third.type).toBe("missing");
    expect(third.ctx).toBeUndefined();
    expect("input" in third).toBe(false);
  });

  it("keeps the provider's specific type, which the coarse bucket cannot express", () => {
    const err = raise422();
    expect(err.errorType).toBe("invalid_input");
    expect(err.detail.map((d) => d.type)).toEqual(["image_too_small", "greater_than", "missing"]);
  });

  it("summarizes the first failure into the message, and says how many more", () => {
    expect(raise422().message).toBe(
      "body.image_url: Image is smaller than the minimum supported size (and 2 more validation errors)",
    );
    const single = toRouterError(422, new Headers({ [ERROR_TYPE_HEADER]: "invalid_input" }), {
      detail: [{ loc: ["body"], msg: "Field required", type: "missing" }],
    });
    expect(single.message).toBe("body: Field required");

    // Two entries: the count is singular, and an empty `loc` names no field.
    const pair = toRouterError(422, new Headers({ [ERROR_TYPE_HEADER]: "invalid_input" }), {
      detail: [
        { loc: [], msg: "Could not parse the request", type: "value_error" },
        { loc: ["body"], msg: "Field required", type: "missing" },
      ],
    });
    expect(pair.message).toBe("request: Could not parse the request (and 1 more validation error)");
  });

  it("carries requestId like every other Router error", () => {
    expect(raise422().requestId).toBe("req-422");
    expect(raise422().httpStatus).toBe(422);
  });

  it("is catchable both as InvalidInput and as RouterError", async () => {
    const response = stubErrorResponse(422, validationBody, {
      [ERROR_TYPE_HEADER]: "invalid_input",
    });
    await expect(raise(response)).rejects.toBeInstanceOf(InvalidInput);

    const again = stubErrorResponse(422, validationBody, { [ERROR_TYPE_HEADER]: "invalid_input" });
    await expect(raise(again)).rejects.toBeInstanceOf(RouterError);
  });

  it("gives an empty detail[] for a request-level invalid_input, keeping the prose", () => {
    // Router rejects some requests before dispatch; that failure names no
    // field and arrives with the string-bodied shape.
    const err = toRouterError(400, new Headers({ [ERROR_TYPE_HEADER]: "invalid_input" }), {
      detail: "The request was rejected as invalid for this model.",
      error_type: "invalid_input",
    });
    expect(err).toBeInstanceOf(InvalidInput);
    expect((err as InvalidInput).detail).toEqual([]);
    expect(err.message).toBe("The request was rejected as invalid for this model.");
  });

  it("drops a malformed entry rather than half-materializing it", () => {
    const err = toRouterError(422, new Headers({ [ERROR_TYPE_HEADER]: "invalid_input" }), {
      detail: [
        { loc: ["body"], msg: "ok", type: "missing" },
        { loc: ["body"], msg: "no type" },
        { msg: "no loc", type: "missing" },
        { loc: ["body", { nested: true }], msg: "bad loc segment", type: "missing" },
        "not an object",
        null,
      ],
    });
    expect((err as InvalidInput).detail).toEqual([
      { loc: ["body"], msg: "ok", type: "missing" },
    ] satisfies ValidationErrorDetail[]);
  });

  it("degrades to an empty detail[] when the 422 body is unusable", () => {
    const err = toRouterError(422, new Headers({ [ERROR_TYPE_HEADER]: "invalid_input" }), null);
    expect(err).toBeInstanceOf(InvalidInput);
    expect((err as InvalidInput).detail).toEqual([]);
    expect(err.message).toBe("The request was rejected as invalid for this model.");
  });
});

describe("errorFromCompletion", () => {
  it("names the bucket, not `HTTP 0`, when the completion carries no detail", () => {
    // Regression: the message fell through to `HTTP ${status}` with the
    // sentinel status `0` this path passes, so an ordinary cancelled or
    // failed completion read `HTTP 0` — a status no server sent, and the one
    // string a caller actually logs. The `httpStatus: null` override already
    // guarded the FIELD; the message was missed.
    const err = errorFromCompletion({ status: "COMPLETED", error_type: "provider_error" }, "req-1");
    expect(err).not.toBeNull();
    expect(err?.message).not.toContain("HTTP 0");
    expect(err?.message).toBe("the request completed with error_type 'provider_error'");
    // The field guard still holds.
    expect(err?.httpStatus).toBeNull();
  });

  it("prefers the server's detail over the bucket fallback", () => {
    const err = errorFromCompletion(
      { status: "COMPLETED", error_type: "provider_error", detail: "upstream said no" },
      "req-1",
    );
    expect(err?.message).toBe("upstream said no");
  });

  it("returns null for a completion that names no error_type", () => {
    // The ordinary success path. Every caller has to read `null` as "no error
    // found", never as "no error possible".
    expect(errorFromCompletion({ status: "COMPLETED" }, "req-1")).toBeNull();
    expect(errorFromCompletion({ status: "COMPLETED", error_type: "" }, "req-1")).toBeNull();
    expect(errorFromCompletion({ status: "COMPLETED", error_type: "   " }, "req-1")).toBeNull();
    expect(errorFromCompletion({ error_type: 7 }, "req-1")).toBeNull();
    // A body that is not an object at all is a provider payload, not an
    // envelope, so there is nothing in it the queue could have reported.
    expect(errorFromCompletion([1, 2, 3], "req-1")).toBeNull();
    expect(errorFromCompletion(null, "req-1")).toBeNull();
  });

  it("maps a completion's bucket through the same table a response goes through", () => {
    for (const errorType of ROUTER_ERROR_TYPES) {
      const err = errorFromCompletion({ status: "COMPLETED", error_type: errorType }, "req-1");
      expect(err, errorType).toBeInstanceOf(RouterError);
      expect(err?.errorType).toBe(errorType);
      expect(err?.constructor.name, errorType).toBe(
        toRouterError(0, new Headers({ [ERROR_TYPE_HEADER]: errorType }), {}).constructor.name,
      );
    }
  });

  it("leaves httpStatus null — the poll that found it was a 200", () => {
    // Reporting a status here would invite a caller to branch on a code the
    // server never sent, and would read as a transport condition a retry
    // could survive. A completion is the server's final answer.
    const err = errorFromCompletion({ status: "COMPLETED", error_type: "provider_error" }, "r");
    expect(err?.httpStatus).toBeNull();
  });

  it("carries the QUEUED request's id, not the poll's", () => {
    const err = errorFromCompletion({ status: "COMPLETED", error_type: "internal_error" }, "req-9");
    expect(err?.requestId).toBe("req-9");
    expect(errorFromCompletion({ error_type: "internal_error" }, null)?.requestId).toBeNull();
  });

  it("keeps a bucket this release does not recognize, as the base class", () => {
    const err = errorFromCompletion({ status: "COMPLETED", error_type: "from_the_future" }, "r");
    expect(err).toBeInstanceOf(RouterError);
    expect(err?.constructor).toBe(RouterError);
    expect(err?.errorType).toBe("from_the_future");
  });

  it("keeps the per-field detail[] of an invalid_input completion", () => {
    const err = errorFromCompletion(
      {
        status: "COMPLETED",
        error_type: "invalid_input",
        detail: [{ loc: ["body", "seed"], msg: "must be >= 0", type: "greater_than" }],
      },
      "req-1",
    );
    expect(err).toBeInstanceOf(InvalidInput);
    expect((err as InvalidInput).detail).toHaveLength(1);
    expect(err?.message).toBe("body.seed: must be >= 0");
  });

  it("cannot be talked into an untyped throw by a prototype-shaped bucket", () => {
    for (const errorType of ["constructor", "toString", "__proto__"]) {
      const err = errorFromCompletion({ status: "COMPLETED", error_type: errorType }, "r");
      expect(err, errorType).toBeInstanceOf(RouterError);
      expect(err?.errorType).toBe(errorType);
    }
  });
});

describe("Retry-After", () => {
  // Not `new Headers()`: its constructor strips leading and trailing whitespace
  // from values, which would hide whether the parser trims at all.
  const headersOf = (value: string) => ({
    get: (name: string) => (name.toLowerCase() === RETRY_AFTER_HEADER.toLowerCase() ? value : null),
  });

  it("reads the delay-seconds form the Router contract pins", () => {
    // `RouterRetryAfterHeader` is `type: integer, minimum: 1`, so this is the
    // only form Router can send.
    expect(parseRetryAfter(headersOf("2"))).toBe(2);
    expect(parseRetryAfter(headersOf("  30 "))).toBe(30);
  });

  it("keeps a zero rather than flattening it to absent — they say different things", () => {
    // `null` means "nothing to collect"; `0` means "there is a handle, but the
    // pace is nonsense". `nextCollectDelayMs` in ./retry.ts acts on that
    // difference by falling back to its own backoff instead of spinning.
    expect(parseRetryAfter(headersOf("0"))).toBe(0);
  });

  it("reads anything that is not a whole number of seconds as absent", () => {
    // Notably the HTTP-date form, which an intermediary may send and this SDK
    // cannot pace from. And notably NOT via `parseInt`, which would read
    // "2 hours" as a two-second pace the response never named.
    // The last one is all digits and still absent: it is past
    // `Number.MAX_SAFE_INTEGER`, and pacing from it would schedule a sleep no
    // process outlives.
    for (const value of [
      "Wed, 21 Oct 2015 07:28:00 GMT",
      "2 hours",
      "-1",
      "1.5",
      "",
      "  ",
      "99999999999999999999",
    ]) {
      expect(parseRetryAfter(headersOf(value)), value).toBeNull();
    }
    expect(parseRetryAfter(new Headers())).toBeNull();
  });

  it("rides onto every RouterError, not just the two buckets that carry one", () => {
    // On the base class so a caller who caught a `RouterError` can pace a
    // manual re-ask without narrowing first — and so an unrecognized bucket
    // from a newer server keeps a pace it sent.
    const inFlight = toRouterError(
      409,
      stubErrorResponse(
        409,
        {},
        { [ERROR_TYPE_HEADER]: "concurrency_limit_exceeded", [RETRY_AFTER_HEADER]: "2" },
      ).headers,
      { detail: "already in progress" },
    );
    expect(inFlight).toBeInstanceOf(ConcurrencyLimitExceeded);
    expect(inFlight.retryAfter).toBe(2);

    const deadline = toRouterError(
      504,
      stubErrorResponse(
        504,
        {},
        { [ERROR_TYPE_HEADER]: "deadline_exceeded", [RETRY_AFTER_HEADER]: "5" },
      ).headers,
      { detail: "gave up holding" },
    );
    expect(deadline).toBeInstanceOf(DeadlineExceeded);
    expect(deadline.retryAfter).toBe(5);
  });

  it("is null on the answers that named none, which is the deterministic-refusal shape", () => {
    // The contract's spent/mismatched-key 409 carries no `Retry-After` at all,
    // because waiting changes nothing — the answer is a NEW key.
    const refused = toRouterError(
      409,
      stubErrorResponse(409, {}, { [ERROR_TYPE_HEADER]: "invalid_input" }).headers,
      { detail: "key already used for a different request" },
    );
    expect(refused).toBeInstanceOf(InvalidInput);
    expect(refused.retryAfter).toBeNull();
    expect(new RouterError("boom").retryAfter).toBeNull();
  });
});

describe("refusalSubject", () => {
  const policyHeaders = (extra: Record<string, string> = {}) =>
    new Headers({ [ERROR_TYPE_HEADER]: "content_policy_violation", ...extra });

  it("documents the ten subjects the upstream Router contract lists", () => {
    expect(REFUSAL_SUBJECTS).toEqual([
      "input",
      "output",
      "input_text",
      "input_image",
      "input_video",
      "input_audio",
      "output_text",
      "output_image",
      "output_video",
      "output_audio",
    ]);
  });

  it("reads the header, which wins over the body when the two disagree", async () => {
    const err = await raise(
      stubErrorResponse(
        400,
        {
          detail: "The provider refused the request.",
          error_type: "content_policy_violation",
          refusal_subject: "input_image",
        },
        {
          [ERROR_TYPE_HEADER]: "content_policy_violation",
          [REFUSAL_SUBJECT_HEADER]: "output_audio",
        },
      ),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContentPolicyViolation);
    expect((err as ContentPolicyViolation).refusalSubject).toBe("output_audio");
  });

  it("falls back to the body's refusal_subject when the header is absent", () => {
    const err = toRouterError(400, policyHeaders(), {
      detail: "refused",
      error_type: "content_policy_violation",
      refusal_subject: "input_text",
    });
    expect(err).toBeInstanceOf(ContentPolicyViolation);
    expect(err.refusalSubject).toBe("input_text");
  });

  it("falls through an empty header to the body, as the bucket does", () => {
    const err = toRouterError(400, policyHeaders({ [REFUSAL_SUBJECT_HEADER]: "" }), {
      refusal_subject: "output_video",
    });
    expect(err.refusalSubject).toBe("output_video");
  });

  it("is null when neither the header nor the body names one", () => {
    const err = toRouterError(400, policyHeaders(), { detail: "refused" });
    expect(err).toBeInstanceOf(ContentPolicyViolation);
    expect(err.refusalSubject).toBeNull();
    expect(new ContentPolicyViolation("refused").refusalSubject).toBeNull();
    expect(new RouterError("x").refusalSubject).toBeNull();
  });

  it("trims the value, and falls through a blank header to the body", () => {
    // Not `new Headers()`: its constructor strips leading and trailing
    // whitespace from values, which would hide whether the reader trims at all.
    const rawHeaders = (value: string) => ({
      get: (name: string) => {
        const key = name.toLowerCase();
        if (key === ERROR_TYPE_HEADER.toLowerCase()) return "content_policy_violation";
        return key === REFUSAL_SUBJECT_HEADER.toLowerCase() ? value : null;
      },
    });
    const trimmed = toRouterError(400, rawHeaders(" output_audio "), {});
    expect(trimmed.refusalSubject).toBe("output_audio");
    const blank = toRouterError(400, rawHeaders("   "), {
      refusal_subject: "input_image",
    });
    expect(blank.refusalSubject).toBe("input_image");
    expect(
      toRouterError(400, policyHeaders(), { refusal_subject: "  " }).refusalSubject,
    ).toBeNull();
  });

  it("treats a repeated header, which Headers.get comma-joins, as naming no subject", () => {
    const headers = policyHeaders();
    headers.append(REFUSAL_SUBJECT_HEADER, "input_image");
    headers.append(REFUSAL_SUBJECT_HEADER, "output_audio");
    expect(toRouterError(400, headers, {}).refusalSubject).toBeNull();
    expect(toRouterError(400, headers, { refusal_subject: "output_audio" }).refusalSubject).toBe(
      "output_audio",
    );
  });

  it("reads a repeat of the same subject as that subject", () => {
    const headers = policyHeaders();
    headers.append(REFUSAL_SUBJECT_HEADER, "input_image");
    headers.append(REFUSAL_SUBJECT_HEADER, "input_image");
    expect(toRouterError(400, headers, {}).refusalSubject).toBe("input_image");
    expect(
      toRouterError(400, policyHeaders(), { refusal_subject: "a, b" }).refusalSubject,
    ).toBeNull();
    expect(
      toRouterError(400, policyHeaders(), { refusal_subject: ", " }).refusalSubject,
    ).toBeNull();
  });

  it("ignores a body refusal_subject that is not a string", () => {
    const err = toRouterError(400, policyHeaders(), { refusal_subject: 3 });
    expect(err.refusalSubject).toBeNull();
  });

  it("passes a subject this release does not know through verbatim", () => {
    const fromHeader = toRouterError(
      400,
      policyHeaders({ [REFUSAL_SUBJECT_HEADER]: "input_3d_mesh" }),
      {},
    );
    expect(fromHeader.refusalSubject).toBe("input_3d_mesh");
    const fromBody = toRouterError(400, policyHeaders(), { refusal_subject: "output_hologram" });
    expect(fromBody.refusalSubject).toBe("output_hologram");
  });

  it("rides on the base class too, so an unknown bucket keeps it", () => {
    const err = toRouterError(
      400,
      new Headers({
        [ERROR_TYPE_HEADER]: "some_future_bucket",
        [REFUSAL_SUBJECT_HEADER]: "output_image",
      }),
      {},
    );
    expect(err.constructor).toBe(RouterError);
    expect(err.refusalSubject).toBe("output_image");
  });

  it("is never set by the 422 validation shape, whose body is a detail[] array", () => {
    const err = toRouterError(422, new Headers({ [ERROR_TYPE_HEADER]: "invalid_input" }), {
      detail: [{ loc: ["body", "prompt"], msg: "Field required", type: "missing" }],
    });
    expect(err).toBeInstanceOf(InvalidInput);
    expect(err.refusalSubject).toBeNull();
  });

  it("is read off a queued completion's body when it carries one", () => {
    const err = errorFromCompletion(
      { error_type: "content_policy_violation", refusal_subject: "output_audio" },
      "req-queued",
    );
    expect(err).toBeInstanceOf(ContentPolicyViolation);
    expect(err?.refusalSubject).toBe("output_audio");
  });
});
