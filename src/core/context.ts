import type { ErrorMappings, RequestAdapter, RequestConfiguration, RequestInformation } from "@microsoft/kiota-abstractions";
import { TillorConfigurationError, toApiError } from "./errors.js";
import { type MultipartInput, toMultipartBody } from "./multipart.js";
import { type Credentials, RequestContextOption } from "./transport.js";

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
  orgScoped: boolean;
  idempotent: boolean;
  placeholders: string[];
  organizationPlaceholder: string | null;
}

/** Pagination fields every paged list returns. */
export interface PaginationMeta {
  page?: number | null;
  limit?: number | null;
  total?: number | null;
  pageCount?: number | null;
  hasNextPage?: boolean | null;
  hasPreviousPage?: boolean | null;
  nextPage?: number | null;
  previousPage?: number | null;
}

type ItemOf<R> = R extends { items?: (infer I)[] | null } ? I : never;
type PageQuery = { page?: number | null } & object;
type Build<B> = (adapter: RequestAdapter, pathParameters: Record<string, unknown>) => B;
type Run<B, R> = (builder: B, config: RequestConfiguration<object>) => Promise<R>;

/** One page of a list. Iterate it for its items; `nextPage()` loads the next one. */
export class Page<T> implements Iterable<T> {
  constructor(
    readonly items: T[],
    readonly meta: PaginationMeta,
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
    readonly adapter: RequestAdapter,
    readonly organizationId: string | undefined,
    readonly credentials: Credentials,
  ) {}

  resource<T>(name: string, create: () => T): T {
    let r = this.resources.get(name) as T | undefined;
    if (!r) this.resources.set(name, (r = create()));
    return r;
  }

  multipart(input: MultipartInput) {
    return toMultipartBody(input);
  }

  /** Sends a request the API answers with a redirect and returns the file at its Location (the transport follows it). */
  async file(info: RequestInformation, errorMappings: ErrorMappings | undefined): Promise<ArrayBuffer> {
    return (await this.adapter.sendPrimitive<ArrayBuffer>(info, "ArrayBuffer", errorMappings)) ?? new ArrayBuffer(0);
  }

  async send<B, R>(meta: OperationMeta, pathValues: string[], build: Build<B>, run: Run<B, R>, query: object | undefined, request: RequestOptions | undefined): Promise<NonNullable<R>> {
    const organizationId = this.organizationFor(meta, request);
    const pathParameters: Record<string, unknown> = { baseurl: this.adapter.baseUrl };
    if (meta.organizationPlaceholder) pathParameters[meta.organizationPlaceholder] = organizationId;
    meta.placeholders.forEach((name, i) => {
      if (pathValues[i] === undefined || pathValues[i] === "") throw new TillorConfigurationError(`${meta.key}: path parameter ${name} is empty`);
      pathParameters[name] = pathValues[i];
    });
    const headers: Record<string, string> = { ...(request?.headers ?? {}) };
    if (request?.idempotencyKey) headers["Idempotency-Key"] = request.idempotencyKey;
    const retryable = meta.idempotent || Object.keys(headers).some((h) => h.toLowerCase() === "idempotency-key");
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
    try {
      return (await run(build(this.adapter, pathParameters), { queryParameters: query, options: [option] })) as NonNullable<R>;
    } catch (error) {
      throw toApiError(error, organizationId);
    }
  }

  async page<B, R, Q extends PageQuery>(meta: OperationMeta, pathValues: string[], build: Build<B>, run: Run<B, R>, query: Q | undefined, request: RequestOptions | undefined): Promise<Page<ItemOf<NonNullable<R>>>> {
    const load = async (page: number | undefined): Promise<Page<ItemOf<NonNullable<R>>>> => {
      const q = page === undefined ? query : ({ ...(query ?? {}), page } as Q);
      const result = (await this.send(meta, pathValues, build, run, q, request)) as { items?: unknown[] | null; meta?: PaginationMeta | null };
      return new Page((result.items ?? []) as ItemOf<NonNullable<R>>[], result.meta ?? {}, (p) => load(p));
    };
    return load(undefined);
  }

  iterate<B, R, Q extends PageQuery>(meta: OperationMeta, pathValues: string[], build: Build<B>, run: Run<B, R>, query: Q | undefined, request: RequestOptions | undefined): PageIterator<ItemOf<NonNullable<R>>> {
    const self = this;
    return new PageIterator(async function* () {
      let page: Page<ItemOf<NonNullable<R>>> | null = await self.page(meta, pathValues, build, run, query, request);
      while (page) {
        yield* page.items;
        page = await page.nextPage();
      }
    });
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
