import { type HttpClient, RedirectHandlerOptionKey, RedirectHandlerOptions } from "@microsoft/kiota-http-fetchlibrary";
import { toFormData } from "./body.js";
import { TillorApiError, TillorConfigurationError, parseRetryAfter } from "./errors.js";
import { serializeQuery } from "./query.js";
import { type Credentials, REQUEST_CONTEXT_KEY, RequestContextOption } from "./transport.js";
import type { PaginationMeta } from "../types.js";

/** Per-call settings, the last argument of every method. */
export interface RequestOptions {
  /** Cancels the request (and any retry wait). */
  signal?: AbortSignal;
  /** Timeout per attempt, overriding the client's. */
  timeoutMs?: number;
  /** Retries for this call, overriding the client's. */
  maxRetries?: number;
  /**
   * Sent as `Idempotency-Key`; makes a POST or PATCH retryable. The Tillor API does not dedupe on
   * this header today, so only pass it for calls that are safe to repeat.
   */
  idempotencyKey?: string;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Organization (id or slug) for this call, overriding the client's. */
  organization?: string;
}

/** @internal Describes one operation for the runtime; the generated resources pass it. */
export interface OperationMeta {
  key: string;
  method: string;
  /** Path template from the spec, e.g. `/orgs/{organizationId}/invoices/{id}`. */
  path: string;
  orgScoped: boolean;
  /** Path placeholders the caller fills, in order (the organization excluded). */
  pathParams: string[];
  /** Query parameter names the operation accepts. */
  query: string[];
  body: "json" | "multipart" | "binary" | null;
  /**
   * `binary` returns the bytes (a file, or the file a redirect points at); `location` returns the URL a redirect
   * points at without following it (a page meant for a browser).
   */
  response: "json" | "binary" | "location" | "none";
  idempotent: boolean;
}

/** One page of a list. Iterate it for its items; `nextPage()` loads the next one. */
export class Page<T> implements Iterable<T> {
  constructor(
    readonly items: T[],
    readonly meta: Partial<PaginationMeta>,
    private readonly load: (page: number) => Promise<Page<T>>,
  ) {}

  get hasNextPage(): boolean {
    return this.meta.hasNextPage ?? (this.meta.page != null && this.meta.pageCount != null && this.meta.page < this.meta.pageCount);
  }

  get hasPreviousPage(): boolean {
    return this.meta.hasPreviousPage ?? (this.meta.page != null && this.meta.page > 1);
  }

  /** The next page, or null on the last one. */
  async nextPage(): Promise<Page<T> | null> {
    if (!this.hasNextPage) return null;
    return this.load(this.meta.nextPage ?? (this.meta.page ?? 1) + 1);
  }

  /** The previous page, or null on the first one. */
  async previousPage(): Promise<Page<T> | null> {
    if (!this.hasPreviousPage) return null;
    return this.load(this.meta.previousPage ?? (this.meta.page ?? 2) - 1);
  }

  [Symbol.iterator](): Iterator<T> {
    return this.items[Symbol.iterator]();
  }
}

/** Every item of a list, loaded page by page while you iterate. */
export class PageIterator<T> implements AsyncIterable<T> {
  constructor(private readonly source: () => AsyncGenerator<T>) {}

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this.source();
  }

  /** Stops after `count` items (and stops loading pages). */
  take(count: number): PageIterator<T> {
    const source = this.source;
    return new PageIterator(async function* () {
      if (count <= 0) return;
      let n = 0;
      for await (const item of source()) {
        yield item;
        if (++n >= count) return;
      }
    });
  }

  filter(predicate: (item: T) => boolean): PageIterator<T> {
    const source = this.source;
    return new PageIterator(async function* () {
      for await (const item of source()) if (predicate(item)) yield item;
    });
  }

  map<U>(fn: (item: T) => U): PageIterator<U> {
    const source = this.source;
    return new PageIterator(async function* () {
      for await (const item of source()) yield fn(item);
    });
  }

  async toArray(): Promise<T[]> {
    const all: T[] = [];
    for await (const item of this) all.push(item);
    return all;
  }
}

/** @internal What a client instance shares with its resources: transport, organization, credentials. */
export class ClientContext {
  private readonly resources = new Map<string, unknown>();

  constructor(
    readonly http: HttpClient,
    readonly baseUrl: string,
    readonly organizationId: string | undefined,
    readonly credentials: Credentials,
  ) {}

  resource<T>(name: string, create: () => T): T {
    let r = this.resources.get(name) as T | undefined;
    if (!r) this.resources.set(name, (r = create()));
    return r;
  }

  /** Sends one request and returns the parsed JSON (or the bytes, or nothing). */
  async send<R>(meta: OperationMeta, pathValues: string[], query: object | undefined, body: unknown, request: RequestOptions | undefined): Promise<R> {
    const organizationId = this.organizationFor(meta, request);
    const url = this.url(meta, pathValues, organizationId, query);
    const headers: Record<string, string> = { ...(request?.headers ?? {}) };
    if (request?.idempotencyKey) headers["Idempotency-Key"] = request.idempotencyKey;
    const retryable = meta.idempotent || Object.keys(headers).some((h) => h.toLowerCase() === "idempotency-key");
    const init: RequestInit = { method: meta.method, headers: { accept: meta.response === "json" ? "application/json" : "*/*" } };
    if (body !== undefined && meta.body) {
      if (meta.body === "json") {
        (init.headers as Record<string, string>)["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      } else if (meta.body === "multipart") {
        init.body = toFormData(meta.key, body);
      } else {
        (init.headers as Record<string, string>)["content-type"] = body instanceof Blob && body.type ? body.type : "application/octet-stream";
        init.body = body as BodyInit;
      }
    }
    const option = new RequestContextOption({
      organizationId,
      method: meta.method,
      retryable,
      credentials: this.credentials,
      signal: request?.signal,
      timeoutMs: request?.timeoutMs,
      maxRetries: request?.maxRetries,
      headers,
    });
    const options: Record<string, RequestContextOption | RedirectHandlerOptions> = { [REQUEST_CONTEXT_KEY]: option };
    if (meta.response === "location") options[RedirectHandlerOptionKey] = new RedirectHandlerOptions({ shouldRedirect: () => false });
    const response = await this.http.executeFetch(url, init, options);
    if (meta.response === "location") {
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (location) return new URL(location, url).href as R;
      throw await apiError(response, organizationId);
    }
    if (response.status >= 300) throw await apiError(response, organizationId);
    if (meta.response === "binary") return (await response.arrayBuffer()) as R;
    const text = await response.text();
    if (meta.response === "none" || !text) return undefined as R;
    return JSON.parse(text) as R;
  }

  async page<T>(meta: OperationMeta, pathValues: string[], query: object | undefined, body: unknown, request: RequestOptions | undefined): Promise<Page<T>> {
    const load = async (page: number | undefined): Promise<Page<T>> => {
      const q = page === undefined ? query : { ...(query ?? {}), page };
      const result = await this.send<{ items?: T[] | null; meta?: Partial<PaginationMeta> | null }>(meta, pathValues, q, body, request);
      return new Page(result?.items ?? [], result?.meta ?? {}, (p) => load(p));
    };
    return load(undefined);
  }

  iterate<T>(meta: OperationMeta, pathValues: string[], query: object | undefined, body: unknown, request: RequestOptions | undefined): PageIterator<T> {
    const self = this;
    return new PageIterator(async function* () {
      let page: Page<T> | null = await self.page<T>(meta, pathValues, query, body, request);
      while (page) {
        yield* page.items;
        page = await page.nextPage();
      }
    });
  }

  private url(meta: OperationMeta, pathValues: string[], organizationId: string | undefined, query: object | undefined): string {
    let i = 0;
    const path = meta.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      if (meta.orgScoped && name === "organizationId" && i === 0 && meta.path.startsWith("/orgs/{organizationId}")) return encodeURIComponent(organizationId!);
      const value = pathValues[i];
      if (value === undefined || value === null || value === "") throw new TillorConfigurationError(`${meta.key}: path parameter ${meta.pathParams[i] ?? name} is empty`);
      i++;
      return encodeURIComponent(value);
    });
    const qs = serializeQuery(meta.key, meta.query, query);
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ""}`;
  }

  private organizationFor(meta: OperationMeta, request: RequestOptions | undefined): string | undefined {
    if (!meta.orgScoped) return undefined;
    const organizationId = request?.organization ?? this.organizationId;
    if (!organizationId) {
      throw new TillorConfigurationError(
        `${meta.key} needs an organization. Pass { organization: "<id or slug>" } to createTillorClient, call tillor.organization("<id or slug>"), or pass { organization } in the request options.`,
      );
    }
    return organizationId;
  }
}

/** Reads an error response into a TillorApiError. */
async function apiError(response: Response, organizationId: string | undefined): Promise<TillorApiError> {
  const text = await response.text().catch(() => "");
  let body: { code?: unknown; message?: unknown; data?: unknown } | undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  const data = body?.data && typeof body.data === "object" && !Array.isArray(body.data) ? (body.data as Record<string, unknown>) : {};
  const headers: Record<string, string[]> = {};
  response.headers.forEach((value, name) => {
    (headers[name] ??= []).push(value);
  });
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return new TillorApiError({
    statusCode: response.status,
    code: str(body?.code),
    title: str(body?.message),
    domainCode: str(data.domainCode),
    issues: data.issues,
    traceId: str(data.traceId),
    spanId: str(data.spanId),
    organizationId,
    retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")),
    headers,
    data,
  });
}
