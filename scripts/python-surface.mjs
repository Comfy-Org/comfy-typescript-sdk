/**
 * Extract the Python SDK's public surface from its source text.
 *
 * This is the acquisition half of the cross-SDK parity check. The comparison
 * itself lives in `src/sdk/surface-parity.test.ts`, which reads the manifest
 * this module produces (`parity/python-surface.json`) and diffs it against
 * the TypeScript surface introspected live.
 *
 * ## Why parse the source instead of importing it
 *
 * Importing `comfy_sdk` would need a Python toolchain, a virtualenv and the
 * SDK's own runtime dependencies installed inside a Node repo's CI — a lot of
 * moving parts for a check whose whole job is to be trustworthy. Parsing is
 * narrower: it reads a handful of files and knows exactly the shapes it names
 * below — nothing here is a general Python parser. The cost is
 * that a sufficiently unusual refactor on the Python side could make an
 * extraction return nothing, which would silently read as "parity" — so every
 * extractor here throws on an empty result rather than returning one. A
 * broken introspection step must never look like agreement.
 *
 * The shapes this depends on are the same ones the Python SDK's own tests
 * pin (`tests/test_router_exceptions.py` asserts the one-class-per-error_type
 * rule, `tests/test_models_run.py` asserts the absence of a `run_async`
 * suffix), so they are contract rather than incidental formatting.
 */

/** The Python SDK files the surface is read out of, relative to that repo's root. */
export const PYTHON_SOURCE_FILES = {
  models: "src/comfy_sdk/models.py",
  routerExceptions: "src/comfy_sdk/router_exceptions.py",
  exceptions: "src/comfy_sdk/exceptions.py",
  packageInit: "src/comfy_sdk/__init__.py",
  retry: "src/comfy_sdk/retry.py",
  client: "src/comfy_sdk/client.py",
};

/** The Python resolver whose order the class client here has to match. */
export const PYTHON_API_KEY_RESOLVER = "_resolve_api_key";

/** The two `models` namespace classes: the sync client's, then the async client's. */
export const PYTHON_MODELS_CLASSES = ["Models", "AsyncModels"];

/**
 * Public classes in `models.py` that are DATA, not a namespace surface.
 *
 * The unknown-class guard in {@link extractModelsMethods} exists to catch a
 * third namespace appearing — a surface this check would otherwise quietly not
 * look at. A result envelope is not that: `RouterRunResult` is what
 * `Models.run_detailed` returns, a record of what Router disclosed about a run
 * (serving provider, dropped params, replay, credits), and it carries no
 * methods to compare. Listing it here says "recognized, and deliberately not a
 * method surface" rather than weakening the guard for everything.
 *
 * Its TypeScript counterpart is the `{ data, requestId }` envelope
 * `comfy.models.run` already returns — the `result-envelope` asymmetry
 * declared in `src/sdk/surface-parity.test.ts`.
 *
 * Kept honest by {@link extractModelsMethods}, which fails on an entry the
 * Python module no longer defines, so this list cannot rot into a blanket
 * exemption any more than the parity test's allowlist can.
 */
export const PYTHON_MODELS_DATA_CLASSES = ["RouterRunResult"];

/**
 * Public classes `exceptions.py` supplies that are VALUE TYPES, not errors.
 *
 * The module publishes `FailureCategory`, the enum a `JobFailed` carries as its
 * `category`, next to the errors. The TypeScript SDK spells the same thing as a
 * string-literal union type, which has no runtime export to compare against.
 *
 * Named rather than recognized by shape (an `Enum` base, say): a shape has to
 * survive `StrEnum`, aliased imports, multiline bases and a move to a sibling
 * module, and where it misfires it drops a real error class silently. A new
 * value type that is not listed here fails the parity test by name instead.
 *
 * Kept honest by {@link extractExportedErrorClasses}, which fails on an entry
 * the Python root no longer publishes through `exceptions.py`.
 */
export const PYTHON_EXCEPTIONS_VALUE_TYPES = ["FailureCategory"];

class ExtractionError extends Error {}

function fail(message) {
  throw new ExtractionError(
    `${message}\n\nThis usually means the Python SDK moved something this extractor ` +
      "reads by shape. Fix scripts/python-surface.mjs — do not weaken the check: an " +
      "extractor that returns nothing would read as parity.",
  );
}

/**
 * The lines of a top-level `class <name>` body, or `null` if there is no such
 * class. The body ends at the next line that starts in column 0 with
 * something other than whitespace, which is how a top-level Python block ends.
 */
function classBody(source, className) {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^class ${className}\\b`).test(line));
  if (start === -1) return null;

  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== "" && !/^\s/.test(line)) break;
    body.push(line);
  }
  return body;
}

/**
 * The lines of a top-level `def <name>` body, or `null` if there is no such
 * function. Ends the same way {@link classBody} does — at the next line that
 * starts in column 0 with something other than whitespace.
 */
function functionBody(source, functionName) {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^def ${functionName}\\b`).test(line));
  if (start === -1) return null;

  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    // A comment at column 0 is valid inside a body; only code ends it.
    if (line.trim() !== "" && !/^\s/.test(line) && !line.startsWith("#")) break;
    body.push(line);
  }
  return body;
}

/**
 * Public, non-property methods declared directly on a class body.
 *
 * `@property` accessors are excluded on purpose: the criterion is method
 * parity, and the Python namespace's `base_url` / `timeout` / `retry` are a
 * read-only view of the host client's configuration rather than operations.
 * The TypeScript `comfy.models` object is configured module-wide and so has
 * no equivalent — that is the credential-resolution asymmetry, and it is
 * declared as such in `src/sdk/surface-parity.test.ts`.
 */
function publicMethods(body) {
  const methods = [];
  let decorators = [];

  for (const line of body) {
    const decorator = /^\s{4}@([\w.]+)/.exec(line);
    if (decorator) {
      decorators.push(decorator[1]);
      continue;
    }
    // Anything else at method indentation ends the decorator run, whether or
    // not it turns out to be a `def`.
    if (!/^\s{4}\S/.test(line)) continue;

    const def = /^\s{4}(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    const isProperty = decorators.some(
      (d) => d === "property" || d.endsWith(".setter") || d.endsWith(".getter"),
    );
    decorators = [];

    if (!def) continue;
    const name = def[1];
    if (name.startsWith("_")) continue;
    if (isProperty) continue;
    methods.push(name);
  }

  return methods;
}

/**
 * Public method names on each of the two `models` namespace classes.
 *
 * The class list is fixed rather than discovered, so a third public namespace
 * class appearing in that module is a hard failure here instead of a surface
 * this check quietly does not look at.
 */
export function extractModelsMethods(source) {
  const declared = [...source.matchAll(/^class\s+([A-Za-z]\w*)\s*[(:]/gm)].map((m) => m[1]);
  const known = [...PYTHON_MODELS_CLASSES, ...PYTHON_MODELS_DATA_CLASSES];
  const unknown = declared.filter((name) => !known.includes(name));
  if (unknown.length > 0) {
    fail(
      `${PYTHON_SOURCE_FILES.models}: unrecognized public class(es) ${unknown.join(", ")}. ` +
        "If one of them is part of the `models` namespace surface, add it to " +
        "PYTHON_MODELS_CLASSES; if it is a result or data type with no methods to " +
        "compare, add it to PYTHON_MODELS_DATA_CLASSES (and declare any intentional " +
        "asymmetry in src/sdk/surface-parity.test.ts).",
    );
  }

  // A data class that no longer exists is rot, not tolerance: the entry would
  // go on excusing a name nothing declares and hide the next real one.
  const goneDataClasses = PYTHON_MODELS_DATA_CLASSES.filter((name) => !declared.includes(name));
  if (goneDataClasses.length > 0) {
    fail(
      `${PYTHON_SOURCE_FILES.models}: PYTHON_MODELS_DATA_CLASSES names ` +
        `${goneDataClasses.join(", ")}, which the module no longer defines. Delete the ` +
        "entry rather than leaving it to excuse a class that is gone.",
    );
  }

  const result = {};
  for (const className of PYTHON_MODELS_CLASSES) {
    const body = classBody(source, className);
    if (body === null) fail(`${PYTHON_SOURCE_FILES.models}: no \`class ${className}\` found.`);
    const methods = publicMethods(body);
    if (methods.length === 0) {
      fail(`${PYTHON_SOURCE_FILES.models}: \`${className}\` yielded zero public methods.`);
    }
    // Python overload declarations share one public method name.
    result[className] = [...new Set(methods)].sort();
  }
  return result;
}

/**
 * The `error_type` declared on a class body, or `null` if it declares none.
 *
 * `null` and `""` are different answers and the caller decides which is legal:
 * every class in the closed set must declare a NON-empty value, while the base
 * `RouterError` must declare the empty one. Returning `null` for "absent"
 * keeps that distinction readable at the call site.
 */
function declaredErrorType(body) {
  const assignment = body
    .map((line) => /^\s{4}error_type\s*(?::\s*str\s*)?=\s*"([^"]*)"/.exec(line))
    .find(Boolean);
  return assignment ? assignment[1] : null;
}

/**
 * The router error hierarchy: the class names, the wire `error_type` each one
 * maps to (**including the base class**), and the status -> bucket fallback
 * table.
 *
 * The order comes from the `ROUTER_EXCEPTIONS` tuple rather than from the
 * class definitions, because that tuple is what the Python SDK derives its
 * own `ROUTER_ERROR_TYPES` from — reading it here means the manifest records
 * the same list the Python SDK publishes, not a re-derivation that could
 * disagree with it.
 *
 * The base class is in `errorTypes` on purpose. It used to be left out, which
 * quietly excused the two SDKs disagreeing about what an UNRECOGNIZED bucket
 * reads as — the one case the base class exists for. Its value is the empty
 * string on both sides, and recording it is what lets the parity test compare
 * the two defaults instead of papering over them.
 */
export function extractRouterErrors(source) {
  if (!/^class RouterError\(/m.test(source)) {
    fail(`${PYTHON_SOURCE_FILES.routerExceptions}: no \`class RouterError\` found.`);
  }

  const tuple = /^ROUTER_EXCEPTIONS[^=]*=\s*\(([\s\S]*?)^\)/m.exec(source);
  if (!tuple) {
    fail(`${PYTHON_SOURCE_FILES.routerExceptions}: no \`ROUTER_EXCEPTIONS\` tuple found.`);
  }
  const ordered = tuple[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => /^[A-Z]\w*$/.test(entry));
  if (ordered.length === 0) {
    fail(`${PYTHON_SOURCE_FILES.routerExceptions}: \`ROUTER_EXCEPTIONS\` listed zero classes.`);
  }

  const baseBody = classBody(source, "RouterError");
  if (baseBody === null) {
    fail(`${PYTHON_SOURCE_FILES.routerExceptions}: \`RouterError\` has no readable body.`);
  }
  const baseErrorType = declaredErrorType(baseBody);
  if (baseErrorType === null) {
    fail(
      `${PYTHON_SOURCE_FILES.routerExceptions}: \`RouterError\` declares no \`error_type\`. ` +
        "The base class default is compared across the two SDKs, so an absent one is a " +
        "broken extraction rather than agreement.",
    );
  }

  const errorTypes = { RouterError: baseErrorType };
  for (const className of ordered) {
    const body = classBody(source, className);
    if (body === null) {
      fail(
        `${PYTHON_SOURCE_FILES.routerExceptions}: \`ROUTER_EXCEPTIONS\` names ${className}, ` +
          "but no such class is defined in the file.",
      );
    }
    const errorType = declaredErrorType(body);
    if (errorType === null || errorType === "") {
      fail(
        `${PYTHON_SOURCE_FILES.routerExceptions}: ${className} declares no non-empty ` +
          "`error_type`. Every class in the closed set maps to exactly one wire value.",
      );
    }
    errorTypes[className] = errorType;
  }

  return {
    // The base class first, then the closed set in declaration order.
    classes: ["RouterError", ...ordered],
    errorTypes,
    // `ROUTER_ERROR_TYPES` as the Python SDK publishes it: the tuple's order.
    errorTypeOrder: ordered.map((className) => errorTypes[className]),
  };
}

/**
 * The status -> bucket fallback table, read off `_ERROR_TYPE_BY_STATUS`.
 *
 * This is a BEHAVIOUR, not a name, and a name-only parity check cannot see it:
 * the two SDKs can spell every class identically and still raise different
 * classes for the same header-less response, which is exactly what `400` and
 * `422` used to do. Recording the table here is what lets
 * `surface-parity.test.ts` assert the two fallbacks agree.
 *
 * Keys are stringified statuses, because that is what they become in JSON
 * anyway — writing them that way keeps the manifest and the parsed object the
 * same shape.
 */
export function extractErrorTypeByStatus(source) {
  const table = /^_ERROR_TYPE_BY_STATUS[^=]*=\s*\{([\s\S]*?)^\}/m.exec(source);
  if (!table) {
    fail(`${PYTHON_SOURCE_FILES.routerExceptions}: no \`_ERROR_TYPE_BY_STATUS\` table found.`);
  }

  const byStatus = {};
  for (const [, status, errorType] of table[1].matchAll(/^\s*(\d+)\s*:\s*"([^"]+)"/gm)) {
    byStatus[status] = errorType;
  }
  if (Object.keys(byStatus).length === 0) {
    fail(
      `${PYTHON_SOURCE_FILES.routerExceptions}: \`_ERROR_TYPE_BY_STATUS\` yielded zero ` +
        "entries. An empty fallback table would read as agreement with anything.",
    );
  }
  return byStatus;
}

/**
 * The `RetryPolicy` dataclass's fields and their DEFAULTS, as source text.
 *
 * A behaviour, like the status fallback table, rather than a name: the two
 * SDKs can spell every class identically and still bound the same failure
 * differently. The collect loop is where that matters most, because its whole
 * correctness is a number — a budget shorter than one Router deadline window
 * can never start the attempt it exists for — so the parity test compares the
 * VALUE and not just the presence of the field.
 *
 * Defaults are kept as text rather than parsed here: `True` and `1200.0` are
 * Python literals, and turning them into JavaScript values is the comparison's
 * job, not the extraction's.
 */
export function extractRetryPolicyFields(source) {
  const body = classBody(source, "RetryPolicy");
  if (body === null) {
    fail(`${PYTHON_SOURCE_FILES.retry}: no \`class RetryPolicy\` found.`);
  }
  const fields = {};
  let inDocstring = false;
  for (const line of body) {
    // A docstring is prose. A line inside one that happens to look like a
    // field must not count as a live one, or stale documentation could keep a
    // removed field "present" and the parity assertion would pass falsely.
    const quotes = (line.match(/"""/g) ?? []).length;
    if (inDocstring) {
      if (quotes % 2 === 1) inDocstring = false;
      continue;
    }
    if (quotes >= 2) continue; // a one-line docstring
    if (quotes === 1) {
      inDocstring = true;
      continue;
    }
    // `name: type = default`. The default runs to the end of the line or to a
    // trailing comment, so `= 15.0  # seconds` and
    // `= field(default_factory=list)` are each one field rather than none.
    const match = /^\s{4}([a-z_]\w*)\s*:\s*[\w.|[\] ]+\s*=\s*(.+?)\s*(?:#.*)?$/.exec(line);
    if (match) fields[match[1]] = match[2];
  }
  if (Object.keys(fields).length === 0) {
    fail(
      `${PYTHON_SOURCE_FILES.retry}: \`RetryPolicy\` yielded zero defaulted fields. An empty ` +
        "policy would read as agreement with any budget.",
    );
  }
  return fields;
}

/**
 * How the Python client resolves its API key: the two environment variable
 * names, the Comfy Cloud base URL, the order the sources are tried in, the
 * error raised when they are exhausted against Comfy Cloud, and whether an
 * unresolved key stays legal off it.
 *
 * A BEHAVIOUR rather than a name, like the status fallback table: the two SDKs
 * can spell every symbol identically and still disagree about the single most
 * common first line of code. `new Comfy()` reading no environment while
 * `comfy_sdk.Comfy()` reads `COMFY_API_KEY` is precisely the drift this
 * records, so the parity test can derive the same facts from this SDK by
 * CONSTRUCTING clients and compare the two.
 *
 * The shapes read here are the resolver's contract rather than incidental
 * formatting — the candidate sequence IS the documented precedence, and the
 * cloud-guarded raise IS the "Comfy Cloud always requires a key" rule.
 *
 * `src/sdk/surface-parity.test.ts` compares each field against this SDK's
 * constants and its live constructions ("credential resolution").
 */
export function extractCredentialResolution(source) {
  const constant = (name) => {
    const match = new RegExp(`^${name}\\s*(?::[^=\\n]+)?=\\s*"([^"]+)"`, "m").exec(source);
    if (!match) {
      fail(`${PYTHON_SOURCE_FILES.client}: no \`${name}\` string constant found.`);
    }
    return match[1];
  };

  const body = functionBody(source, PYTHON_API_KEY_RESOLVER);
  if (body === null) {
    fail(`${PYTHON_SOURCE_FILES.client}: no \`def ${PYTHON_API_KEY_RESOLVER}\` found.`);
  }
  const text = body.join("\n");

  // `for candidate in (explicit, os.environ.get(API_KEY_ENV_VAR)):` — the
  // tuple's order is the precedence, so it is read rather than assumed.
  // The opening is found by regex and the closing by a depth scan, so a
  // candidate with nested calls (`os.environ.get(VAR, default())`) is one
  // candidate rather than a truncated tuple. Anchored to a statement line, so
  // a commented-out loop or a prose mention is not read as the live one.
  const opening = /^[ \t]*for\s+\w+\s+in\s+\(/m.exec(text);
  const close = opening ? matchingClose(text, opening.index + opening[0].length) : -1;
  const sequence =
    close !== -1 && /^\)\s*:/.test(text.slice(close))
      ? [null, text.slice(opening.index + opening[0].length, close)]
      : null;
  if (!sequence) {
    fail(
      `${PYTHON_SOURCE_FILES.client}: \`${PYTHON_API_KEY_RESOLVER}\` declares no ` +
        "`for ... in (...)` candidate sequence. That tuple IS the documented precedence; " +
        "an unread one would let the two SDKs try their sources in different orders.",
    );
  }
  const order = splitTopLevel(sequence[1])
    .map((expr) => expr.trim())
    .filter(Boolean)
    .map((expr) => {
      if (expr === "explicit") return "explicit";
      // The exact constant, as the first argument: a substring match would
      // read `LEGACY_API_KEY_ENV_VAR` as the same source.
      if (/^os\.environ\.get\(\s*API_KEY_ENV_VAR\s*[,)]/.test(expr)) return "environment";
      fail(
        `${PYTHON_SOURCE_FILES.client}: \`${PYTHON_API_KEY_RESOLVER}\` tries an unrecognized ` +
          `credential source \`${expr}\`. Teach this extractor what it is — a source it cannot ` +
          "name is a source the parity check cannot compare.",
      );
      return expr;
    });
  if (order.length < 2) {
    fail(
      `${PYTHON_SOURCE_FILES.client}: \`${PYTHON_API_KEY_RESOLVER}\` yielded ${String(order.length)} ` +
        "credential source(s). Fewer than two is a broken extraction, not a precedence.",
    );
  }
  if (new Set(order).size !== order.length) {
    fail(
      `${PYTHON_SOURCE_FILES.client}: \`${PYTHON_API_KEY_RESOLVER}\` tries the same credential ` +
        `source twice (${order.join(", ")}). Teach this extractor to tell them apart — two ` +
        "sources read as one kind would claim a parity the check never verified.",
    );
  }

  if (!/raise\s+\w+\(/.test(text)) {
    fail(
      `${PYTHON_SOURCE_FILES.client}: \`${PYTHON_API_KEY_RESOLVER}\` raises nothing. Comfy ` +
        "Cloud always requires a key, so exhausting every source there is a local error.",
    );
  }
  // The raise that counts is the one INSIDE the `if _same_deployment(...):`
  // block — not merely the first one after some mention of the check. A
  // negated guard (`if not ...`), a mention in a comment or docstring, or an
  // earlier type-check raise would otherwise read as the cloud-guarded error.
  const raise = cloudGuardedRaise(text);
  if (!raise) {
    fail(
      `${PYTHON_SOURCE_FILES.client}: \`${PYTHON_API_KEY_RESOLVER}\` does not guard its raise ` +
        "with a Comfy Cloud check. An unguarded one would make a keyless self-hosted " +
        "deployment an error, which is the flow both SDKs promise to keep working.",
    );
  }
  if (!/return\s+None\s*$/.test(text.trimEnd())) {
    fail(
      `${PYTHON_SOURCE_FILES.client}: \`${PYTHON_API_KEY_RESOLVER}\` does not end by returning ` +
        "`None`. Off Comfy Cloud an unresolved key means `send no credentials`, and a " +
        "resolver that stopped saying so would be a divergence this check must see.",
    );
  }

  return {
    resolver: PYTHON_API_KEY_RESOLVER,
    apiKeyEnvVar: constant("API_KEY_ENV_VAR"),
    baseUrlEnvVar: constant("BASE_URL_ENV_VAR"),
    cloudBaseUrl: constant("COMFY_CLOUD_BASE_URL"),
    order,
    missingKeyError: raise[1],
  };
}

/**
 * The `raise X(` directly inside an `if _same_deployment(..., COMFY_CLOUD_BASE_URL):`
 * block, or null.
 *
 * The call's close is found by depth (so `base_url.rstrip("/")` is one
 * argument) and the header may carry a trailing comment, but nothing else: a
 * condition extended with `and ...` no longer means "on Comfy Cloud". The
 * guard must also sit at the resolver body's own indentation: one nested
 * under a further condition (`if strict_mode:`) only fires under that
 * condition, so Cloud could still fall through to `return None`.
 */
function cloudGuardedRaise(text) {
  const bodyIndent = directIndent(text);
  for (const header of text.matchAll(/^([ \t]*)if\s+_same_deployment\(/gm)) {
    if (header[1].length !== bodyIndent) continue;
    const argsStart = header.index + header[0].length;
    const close = matchingClose(text, argsStart);
    if (close === -1) continue;
    if (!text.slice(argsStart, close).includes("COMFY_CLOUD_BASE_URL")) continue;
    const tail = /^\)\s*:[ \t]*(?:#[^\n]*)?(?:\n|$)/.exec(text.slice(close));
    if (!tail) continue;
    const raise = guardedRaise(text.slice(close + tail[0].length), header[1]);
    if (raise) return raise;
  }
  return null;
}

/**
 * The indentation of the first code line in `text` — a function body's own
 * statement level — or -1 if it has none. Blank and comment lines are skipped.
 */
function directIndent(text) {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    return /^[ \t]*/.exec(line)[0].length;
  }
  return -1;
}

/**
 * The first `raise X(` at the direct indentation of the block that follows an
 * `if` indented by `indent`, or null. Blank and comment lines are skipped, as
 * Python does; the block ends at the first other line indented no deeper than
 * the `if`. A raise nested under a further condition inside the block only
 * fires under that condition too, so it does not count.
 */
function guardedRaise(rest, indent) {
  let blockIndent = null;
  for (const line of rest.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const lineIndent = /^[ \t]*/.exec(line)[0];
    if (lineIndent.length <= indent.length) return null;
    blockIndent ??= lineIndent.length;
    if (lineIndent.length !== blockIndent) continue;
    const raise = /^\s*raise\s+(\w+)\(/.exec(line);
    if (raise) return raise;
  }
  return null;
}

/**
 * The index of the bracket closing the one opened just before `start`, or -1
 * if it never closes. The same depth tracking as {@link splitTopLevel}.
 */
function matchingClose(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

/** Split a Python tuple's text on its own commas, ignoring nested calls. */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

/** The names in a module's `__all__`, in declaration order. */
function dunderAll(source, file) {
  const block = /^__all__[^=]*=\s*\[([\s\S]*?)^\]/m.exec(source);
  if (!block) fail(`${file}: no \`__all__\` list found.`);
  const names = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  if (names.length === 0) fail(`${file}: \`__all__\` is empty.`);
  return names;
}

/**
 * Public names a module re-exports through a RELATIVE import.
 *
 * `exceptions.py` is the root's supplier of error names, and it supplies some
 * of them without defining them: `ComfyError` comes from `._errors`, and
 * `Forbidden` / `InsufficientCredits` / `Unauthorized` / `RouterError` from
 * `.router_exceptions`, which is how the Python SDK made the two modules share
 * ONE class object per name instead of two classes wearing one name.
 *
 * Reading only `class` statements missed all of those the day they moved, and
 * the miss did not read as a broken extraction — it read as "the Python root
 * dropped four error classes", which the parity test then reported as this SDK
 * leading. A false divergence is worse than a loud failure: it is the shape a
 * real one would take.
 *
 * Relative imports only. `from comfy_low...` reaches into the low-level
 * package for machinery (`ApiError`, `JobError`) that the SDK root does not
 * publish, and the `__all__` intersection below would drop those anyway — but
 * scoping to the SDK's own modules says so in the extraction rather than
 * relying on a filter downstream. Underscore-prefixed names are private.
 */
function relativeReexports(source) {
  const names = [];
  for (const [, block] of source.matchAll(/^from \.[\w.]*\s*import\s+\(([\s\S]*?)^\)/gm)) {
    names.push(...block.split(","));
  }
  for (const [, line] of source.matchAll(/^from \.[\w.]*\s*import\s+([^(\n]+)$/gm)) {
    names.push(...line.split(","));
  }
  return names.map((name) => name.trim()).filter((name) => /^[A-Za-z]\w*$/.test(name));
}

/**
 * Error classes the package root re-exports — the names `comfy_sdk.__all__`
 * publishes that `comfy_sdk/exceptions.py` supplies, whether by defining them
 * or by re-exporting them from a sibling module (see {@link relativeReexports}),
 * less the value types named in {@link PYTHON_EXCEPTIONS_VALUE_TYPES}.
 *
 * The router errors are NOT categorically excluded, and the note that used to
 * say so is why this needed fixing. The Python SDK now flattens the shared
 * buckets — `Forbidden`, `InsufficientCredits`, `Unauthorized`, plus
 * `RouterError` itself — into its root through this module. The TypeScript SDK
 * keeps them in a `routerErrors` namespace instead; that divergence is real,
 * and it belongs in the asymmetry allowlist in `src/sdk/surface-parity.test.ts`
 * where a reviewer can see it, not hidden in an extractor that cannot look.
 */
export function extractExportedErrorClasses(exceptionsSource, initSource) {
  const defined = [...exceptionsSource.matchAll(/^class\s+(\w+)\s*\(/gm)].map((m) => m[1]);
  const supplied = new Set([...defined, ...relativeReexports(exceptionsSource)]);
  if (supplied.size === 0) {
    fail(`${PYTHON_SOURCE_FILES.exceptions}: no classes defined or re-exported.`);
  }

  const exported = new Set(dunderAll(initSource, PYTHON_SOURCE_FILES.packageInit));
  const published = [...supplied].filter((name) => exported.has(name));

  // Same rot rule as PYTHON_MODELS_DATA_CLASSES: an entry that excludes nothing
  // would go on excusing the name, and hide the day it comes back as an error.
  const goneValueTypes = PYTHON_EXCEPTIONS_VALUE_TYPES.filter((name) => !published.includes(name));
  if (goneValueTypes.length > 0) {
    fail(
      `${PYTHON_SOURCE_FILES.exceptions}: PYTHON_EXCEPTIONS_VALUE_TYPES names ` +
        `${goneValueTypes.join(", ")}, which the package root no longer publishes through ` +
        "this module. Delete the entry rather than leaving it to excuse a name that is gone.",
    );
  }

  const names = published.filter((name) => !PYTHON_EXCEPTIONS_VALUE_TYPES.includes(name)).sort();
  if (names.length === 0) {
    fail(
      `${PYTHON_SOURCE_FILES.exceptions}: none of its error classes appear in ` +
        `${PYTHON_SOURCE_FILES.packageInit}'s \`__all__\`.`,
    );
  }
  return names;
}

/**
 * Build the whole manifest from the Python source files.
 *
 * `sources` is keyed by the keys of {@link PYTHON_SOURCE_FILES}.
 */
export function extractPythonSurface(sources, { repo, ref }) {
  for (const [key, file] of Object.entries(PYTHON_SOURCE_FILES)) {
    if (typeof sources[key] !== "string" || sources[key].trim() === "") {
      fail(`${file}: fetched empty.`);
    }
  }

  const routerErrors = extractRouterErrors(sources.routerExceptions);

  return {
    source: { repo, ref, files: Object.values(PYTHON_SOURCE_FILES) },
    modelsMethods: extractModelsMethods(sources.models),
    routerErrorClasses: routerErrors.classes,
    routerErrorTypes: routerErrors.errorTypes,
    routerErrorTypeOrder: routerErrors.errorTypeOrder,
    routerErrorTypeByStatus: extractErrorTypeByStatus(sources.routerExceptions),
    exportedErrorClasses: extractExportedErrorClasses(sources.exceptions, sources.packageInit),
    retryPolicyFields: extractRetryPolicyFields(sources.retry),
    credentialResolution: extractCredentialResolution(sources.client),
  };
}
