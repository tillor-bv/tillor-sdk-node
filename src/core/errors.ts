import { isUntypedNode } from "@microsoft/kiota-abstractions";

/** Base class of every error the SDK throws. */
export class TillorError extends Error {
  override name = "TillorError";
}

/** The SDK is used in a way it cannot serve, for example an organization call without an organization. */
export class TillorConfigurationError extends TillorError {
  override name = "TillorConfigurationError";
}

/** The request never got an HTTP response: DNS, connection, TLS, timeout or abort. */
export class TillorConnectionError extends TillorError {
  override name = "TillorConnectionError";
  /** The organization the request was for, when it was scoped to one. */
  readonly organizationId: string | undefined;
  /** True when the request timed out (after all retries). */
  readonly timedOut: boolean;

  constructor(message: string, options: { cause?: unknown; organizationId?: string; timedOut?: boolean }) {
    super(message, { cause: options.cause });
    this.organizationId = options.organizationId;
    this.timedOut = options.timedOut ?? false;
  }
}

export interface TillorApiErrorInit {
  statusCode: number;
  code?: string;
  title?: string;
  domainCode?: string;
  issues?: unknown;
  traceId?: string;
  spanId?: string;
  organizationId?: string;
  retryAfterSeconds?: number;
  headers?: Record<string, string[]>;
  data?: Record<string, unknown>;
  cause?: unknown;
}

/**
 * The API answered with an error status. Match on `domainCode` for a specific error and on
 * `statusCode` for a class of errors; quote `traceId` when you contact Tillor support.
 */
export class TillorApiError extends TillorError {
  override name = "TillorApiError";
  /** HTTP status, e.g. 404. */
  readonly statusCode: number;
  /** Error code that follows the status, e.g. `NOT_FOUND`. */
  readonly code: string | undefined;
  /** Human-readable message from the API. */
  readonly title: string;
  /** The specific error, stable across messages (4xx only), e.g. `INVOICE_ALREADY_BOOKED`. */
  readonly domainCode: string | undefined;
  /** What was wrong with the input (400 only). */
  readonly issues: unknown;
  /** The first field the API complained about, when `issues` names one. */
  readonly field: string | undefined;
  readonly traceId: string | undefined;
  readonly spanId: string | undefined;
  /** The organization the request was for, when it was scoped to one. */
  readonly organizationId: string | undefined;
  /** Seconds the API asked to wait (429 / 503). */
  readonly retryAfterSeconds: number | undefined;
  readonly headers: Record<string, string[]>;
  /** The full `data` object of the error body, including error-specific fields. */
  readonly data: Record<string, unknown>;

  constructor(init: TillorApiErrorInit) {
    const title = init.title ?? `HTTP ${init.statusCode}`;
    super(`${init.statusCode}${init.domainCode ? ` ${init.domainCode}` : init.code ? ` ${init.code}` : ""}: ${title}`, { cause: init.cause });
    this.statusCode = init.statusCode;
    this.code = init.code;
    this.title = title;
    this.domainCode = init.domainCode;
    this.issues = init.issues;
    this.field = firstField(init.issues);
    this.traceId = init.traceId;
    this.spanId = init.spanId;
    this.organizationId = init.organizationId;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.headers = init.headers ?? {};
    this.data = init.data ?? {};
  }
}

/** Kiota keeps schema-less JSON as UntypedNode trees; turn them back into plain values. */
function plain(value: unknown): unknown {
  if (value && typeof value === "object" && isUntypedNode(value as never)) return plain((value as { getValue(): unknown }).getValue());
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

function firstField(issues: unknown): string | undefined {
  if (!Array.isArray(issues)) return undefined;
  const path = (issues[0] as { path?: unknown } | undefined)?.path;
  return Array.isArray(path) && path.length ? path.map(String).join(".") : undefined;
}

interface KiotaError {
  responseStatusCode?: number;
  responseHeaders?: Record<string, string[]>;
  code?: string | null;
  messageEscaped?: string | null;
  message?: string;
  data?: (Record<string, unknown> & { additionalData?: Record<string, unknown> }) | null;
}

/** Turns what Kiota throws for an error status into a TillorApiError. */
export function toApiError(error: unknown, organizationId: string | undefined): unknown {
  const e = error as KiotaError;
  if (!e || typeof e !== "object" || typeof e.responseStatusCode !== "number") return error;
  const headers = e.responseHeaders ?? {};
  const raw = e.data ?? {};
  const { additionalData, ...known } = raw;
  const data = plain({ ...(additionalData ?? {}), ...known }) as Record<string, unknown>;
  const header = (name: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1]?.[0];
  return new TillorApiError({
    statusCode: e.responseStatusCode,
    code: e.code ?? undefined,
    title: e.messageEscaped ?? (e.code ? undefined : undefined),
    domainCode: (data.domainCode as string | undefined) ?? undefined,
    issues: data.issues,
    traceId: (data.traceId as string | undefined) ?? undefined,
    spanId: (data.spanId as string | undefined) ?? undefined,
    organizationId,
    retryAfterSeconds: parseRetryAfter(header("retry-after")),
    headers,
    data,
    cause: error,
  });
}

export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, (date - Date.now()) / 1000);
}
