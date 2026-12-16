import type { RequestOption } from "@microsoft/kiota-abstractions";
import type { Middleware } from "@microsoft/kiota-http-fetchlibrary";
import { TillorConnectionError, parseRetryAfter } from "./errors.js";

/** A bearer token, optionally with the moment it expires (Date or epoch milliseconds). */
export type AccessToken = string | { accessToken: string; expiresAt?: Date | number };

/**
 * Returns the access token for an organization. Called per request; the SDK caches the result
 * until `expiresAt` (or until the API answers 401, which calls it again with `forceRefresh`).
 */
export type CredentialProvider = (context: { organizationId: string | undefined; forceRefresh: boolean }) => AccessToken | Promise<AccessToken>;

export interface Credentials {
  /** An API key, sent as `x-api-key`. */
  apiKey?: string;
  /** A fixed OAuth access token, sent as `Authorization: Bearer`. */
  accessToken?: string;
  /** A callback that returns the access token for an organization. */
  credentials?: CredentialProvider;
}

export interface RequestEvent {
  method: string;
  url: string;
  organizationId: string | undefined;
  /** 0 for the first try, 1 for the first retry. */
  attempt: number;
}
export interface ResponseEvent extends RequestEvent {
  status: number;
  durationMs: number;
}
export interface RetryEvent extends RequestEvent {
  delayMs: number;
  reason: string;
}
export interface ErrorEvent extends RequestEvent {
  error: unknown;
}

/** Observe every request; a hook that throws does not break the request. */
export interface Hooks {
  onRequest?: (event: RequestEvent) => void;
  onResponse?: (event: ResponseEvent) => void;
  onRetry?: (event: RetryEvent) => void;
  onError?: (event: ErrorEvent) => void;
}

export interface RetryOptions {
  /** Retries after the first try. Default 3; 0 turns retries off. */
  maxRetries?: number;
  /** First backoff delay; it doubles per retry, with full jitter. Default 500 ms. */
  baseDelayMs?: number;
  /** Upper bound for one backoff delay. Default 30 s. */
  maxDelayMs?: number;
  /** A Retry-After longer than this fails at once instead of waiting. Default 60 s. */
  maxRetryAfterMs?: number;
}

export interface TransportOptions {
  timeoutMs: number;
  retry: Required<RetryOptions>;
  userAgent: string;
  hooks: Hooks;
  /** Origin of the API base URL; credentials and caller headers go there only. */
  apiOrigin: string;
}

/** Per-call settings the facade hands to the transport. */
export interface RequestContext {
  organizationId: string | undefined;
  method: string;
  /** GET/HEAD/PUT/DELETE, or the caller sent an Idempotency-Key. */
  retryable: boolean;
  credentials: Credentials;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
  headers?: Record<string, string>;
}

export const REQUEST_CONTEXT_KEY = "TillorRequestContext";

export class RequestContextOption implements RequestOption {
  constructor(readonly context: RequestContext) {}
  getKey(): string {
    return REQUEST_CONTEXT_KEY;
  }
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

/** Caches provider tokens per provider and organization, and shares one refresh between callers. */
class TokenCache {
  private readonly entries = new WeakMap<CredentialProvider, Map<string, Promise<{ token: string; expiresAt?: number }>>>();

  async get(provider: CredentialProvider, organizationId: string | undefined, forceRefresh: boolean): Promise<string> {
    let perOrg = this.entries.get(provider);
    if (!perOrg) this.entries.set(provider, (perOrg = new Map()));
    const key = organizationId ?? "";
    const cached = perOrg.get(key);
    if (cached && !forceRefresh) {
      const entry = await cached.catch(() => undefined);
      if (entry && (entry.expiresAt === undefined || entry.expiresAt - 30_000 > Date.now())) return entry.token;
    }
    const pending = Promise.resolve(provider({ organizationId, forceRefresh: forceRefresh || !!cached })).then((t) =>
      typeof t === "string" ? { token: t } : { token: t.accessToken, expiresAt: t.expiresAt === undefined ? undefined : +t.expiresAt },
    );
    perOrg.set(key, pending);
    pending.catch(() => perOrg.delete(key));
    return (await pending).token;
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });

function safely(fn: (() => void) | undefined) {
  try {
    fn?.();
  } catch {
    // A failing hook must not fail the request.
  }
}

/**
 * Auth, User-Agent, timeouts, retries with backoff and hooks, as one Kiota middleware.
 * Holds no per-tenant state except the token cache, so one tenant's 429 never delays another.
 */
export class TillorMiddleware implements Middleware {
  next: Middleware | undefined;
  private readonly tokens = new TokenCache();

  constructor(private readonly options: TransportOptions) {}

  async execute(url: string, init: RequestInit, requestOptions?: Record<string, RequestOption>): Promise<Response> {
    const ctx = (requestOptions?.[REQUEST_CONTEXT_KEY] as RequestContextOption | undefined)?.context;
    const method = (init.method ?? ctx?.method ?? "GET").toUpperCase();
    const organizationId = ctx?.organizationId;
    const maxRetries = ctx?.retryable ? (ctx.maxRetries ?? this.options.retry.maxRetries) : 0;
    const timeoutMs = ctx?.timeoutMs ?? this.options.timeoutMs;
    const { hooks, retry } = this.options;
    let refreshed = false;
    // A redirect re-enters this middleware per hop: only the API's own origin gets credentials.
    const trusted = new URL(url).origin === this.options.apiOrigin;

    for (let attempt = 0; ; attempt++) {
      const event: RequestEvent = { method, url, organizationId, attempt };
      const headers = new Headers(init.headers as HeadersInit | undefined);
      headers.set("user-agent", this.options.userAgent);
      if (trusted) for (const [k, v] of Object.entries(ctx?.headers ?? {})) headers.set(k, v);
      if (ctx && trusted) await this.authenticate(headers, ctx, refreshed);

      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = ctx?.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      safely(() => hooks.onRequest?.(event));
      const started = Date.now();
      let response: Response;
      try {
        response = await this.next!.execute(url, { ...init, headers, signal }, requestOptions);
      } catch (error) {
        if (ctx?.signal?.aborted) {
          safely(() => hooks.onError?.({ ...event, error }));
          throw new TillorConnectionError(`${method} ${url}: aborted`, { cause: error, organizationId });
        }
        const timedOut = timeout.aborted;
        if (attempt < maxRetries) {
          const delayMs = this.backoff(attempt);
          safely(() => hooks.onRetry?.({ ...event, delayMs, reason: timedOut ? "timeout" : "network error" }));
          await sleep(delayMs, ctx?.signal);
          continue;
        }
        safely(() => hooks.onError?.({ ...event, error }));
        throw new TillorConnectionError(`${method} ${url}: ${timedOut ? `timed out after ${timeoutMs} ms` : (error as Error)?.message ?? "network error"}`, {
          cause: error,
          organizationId,
          timedOut,
        });
      }
      safely(() => hooks.onResponse?.({ ...event, status: response.status, durationMs: Date.now() - started }));

      if (response.status === 401 && trusted && ctx?.credentials.credentials && !ctx.credentials.accessToken && !refreshed) {
        refreshed = true;
        await response.body?.cancel().catch(() => undefined);
        attempt--;
        continue;
      }
      if (RETRY_STATUS.has(response.status) && attempt < maxRetries) {
        const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
        if (retryAfter !== undefined && retryAfter * 1000 > retry.maxRetryAfterMs) return response;
        const delayMs = retryAfter !== undefined ? retryAfter * 1000 : this.backoff(attempt);
        safely(() => hooks.onRetry?.({ ...event, delayMs, reason: `HTTP ${response.status}` }));
        await response.body?.cancel().catch(() => undefined);
        await sleep(delayMs, ctx?.signal);
        continue;
      }
      return response;
    }
  }

  private backoff(attempt: number): number {
    const { baseDelayMs, maxDelayMs } = this.options.retry;
    return Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  }

  private async authenticate(headers: Headers, ctx: RequestContext, forceRefresh: boolean) {
    const c = ctx.credentials;
    if (c.accessToken) headers.set("authorization", `Bearer ${c.accessToken}`);
    else if (c.credentials) headers.set("authorization", `Bearer ${await this.tokens.get(c.credentials, ctx.organizationId, forceRefresh)}`);
    else if (c.apiKey) headers.set("x-api-key", c.apiKey);
  }
}
