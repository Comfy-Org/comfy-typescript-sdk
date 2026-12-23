/**
 * Project-id handling shared by `./transport.ts` and `../sdk`. Internal: not
 * re-exported from `./index.ts`, so it is not part of the `./low` entry point.
 */

/** Request header that scopes a call to a Comfy Cloud project. */
export const PROJECT_ID_HEADER = "X-Comfy-Project-ID";
const PROJECT_ID_RE = /^[\x21-\x7e]{1,128}$/;

/**
 * A project id as this SDK sends it: `undefined`, `null` and `""` mean unset;
 * anything else must be 1 to 128 visible ASCII characters, checked here so a
 * bad id fails before any request goes out.
 */
export function normalizeProjectId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !PROJECT_ID_RE.test(value)) {
    throw new TypeError("projectId must be a string of 1 to 128 visible ASCII characters");
  }
  return value;
}

/**
 * A URL path segment holding an id; a `project` segment is also
 * checked as a project id. `encodeURIComponent` leaves `.` and `..` as they
 * are and fetch collapses them, so they would address a different route (with
 * the API key attached); they are rejected instead.
 */
export function pathSegment(
  value: unknown,
  name: string,
  kind: "project" | "user" | "asset" | "job",
): string {
  const segment = kind === "project" ? normalizeProjectId(value) : value;
  if (typeof segment !== "string" || segment === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  if (segment === "." || segment === "..") {
    throw new TypeError(`${name} must not be "." or ".." — it would traverse the request path`);
  }
  return encodeURIComponent(segment);
}
