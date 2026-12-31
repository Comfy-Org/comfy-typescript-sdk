/**
 * `sdk` — the idiomatic, hand-written layer integrators import (the
 * package's default export surface, re-exported from the package root).
 * Mirrors `comfy_sdk`'s `__init__.py` in the Python SDK, minus the
 * sync/async duplication (JS is async-native).
 */

export { Comfy, BASE_URL_ENV_VAR, COMFY_CLOUD_BASE_URL, type ComfyOptions } from "./client.js";
export { comfy } from "./comfy.js";
export {
  config,
  COMFY_ROUTER_BASE_URL,
  CREDENTIALS_ENV_VAR,
  resolveBaseUrl,
  resolveCredentials,
  ROUTER_BASE_URL_ENV_VAR,
  type ComfyConfig,
} from "./credentials.js";
export {
  CONTENT_TYPE_HEADER,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_RUN_TIMEOUT_MS,
  ERROR_TYPE_HEADER,
  ETAG_HEADER,
  IF_NONE_MATCH_HEADER,
  models,
  REQUEST_ID_HEADER,
  type CatalogModel,
  type DiscoveryOptions,
  type ListOptions,
  type ModelList,
  type ModelPage,
  type Models,
  type RunBinaryResult,
  type RunJsonResult,
  type RunOptions,
  type RunResult,
  type SchemaDocument,
  type SchemaOptions,
  type SchemaResult,
  type SchemaUnchanged,
} from "./models.js";
export {
  CANCEL_TIMEOUT_MS,
  COMPLETED,
  DEFAULT_ESTIMATE_TIMEOUT_MS,
  DEFAULT_SUBMIT_TIMEOUT_MS,
  MAX_RETRY_AFTER_MS,
  MIN_REQUEST_TIMEOUT_MS,
  nextPollDelayMs,
  RequestHandle,
  type CostEstimate,
  type DetachedRequest,
  type DetachingSubscribeOptions,
  type EstimateOptions,
  type QueueUpdate,
  type GetOptions,
  type RouterWarning,
  type SubmitOptions,
  type SubscribeOptions,
  type WaitOptions,
} from "./modelRequests.js";
export { MAX_REQUEST_ID_LENGTH } from "./modelRoutes.js";
export {
  DEFAULT_REALTIME_CONNECT_TIMEOUT_MS,
  readRealtimeBlock,
  realtime,
  REALTIME_BEARER_SUBPROTOCOL_PREFIX,
  REALTIME_CLOSE_CODES,
  REALTIME_SUBPROTOCOL,
  type RealtimeAuthMethod,
  type RealtimeCloseEvent,
  type RealtimeConnection,
  type RealtimeConnectOptions,
  type RealtimeEvent,
  type RealtimeMessageEvent,
  type RealtimeSession,
  type RealtimeSocket,
  type RealtimeTransport,
} from "./realtime.js";
export {
  DEFAULT_COLLECT_BUDGET_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_BUDGET_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  type RetryOptions,
} from "./retry.js";
export { Asset, AssetFactory } from "./assets.js";
export {
  Projects,
  type Project,
  type ProjectCallOptions,
  type ProjectList,
  type ProjectMember,
  type ProjectMemberList,
} from "./projects.js";
export { Workflow, WorkflowFactory, type WorkflowGraph } from "./workflows.js";
export { Job, JobFactory, type JobSummary } from "./jobs.js";
export { Output } from "./outputs.js";
export type { ComfyEvent, Log, OutputReady, Preview, Progress, StatusChange } from "./events.js";
export {
  BlobNotFound,
  ComfyError,
  type ComfyErrorOptions,
  type FailureCategory,
  Forbidden,
  HashMismatch,
  IdempotencyKeyReuse,
  InsufficientCredits,
  InvalidWorkflow,
  JobFailed,
  MissingAsset,
  MissingCredentials,
  NotFound,
  QueueFull,
  RateLimited,
  RealtimeUpgradeFailed,
  Unauthorized,
  WorkflowFormatUi,
} from "./exceptions.js";

/**
 * `routerErrors` — the typed exceptions for the Comfy Router error contract
 * (`comfy.models.run`), one class per `error_type`, all descending from
 * `routerErrors.RouterError`. Also reachable as `@comfyorg/sdk/errors`.
 *
 * They are namespaced rather than flattened into the exports above because
 * four of the twenty-five names (`Unauthorized`, `Forbidden`,
 * `InsufficientCredits`, `RateLimited`) are already taken here by the workflow-API
 * exceptions, which descend from `ComfyError`. See `./routerErrors.ts`.
 */
export * as routerErrors from "./routerErrors.js";
