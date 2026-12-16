import { HttpClient, RedirectHandler } from "@microsoft/kiota-http-fetchlibrary";
import { ClientContext } from "./core/context.js";
import { TillorConfigurationError } from "./core/errors.js";
import { type Credentials, type Hooks, type RetryOptions, TillorMiddleware } from "./core/transport.js";
import { TillorResources } from "./resources.js";
import { SDK_NAME, SDK_VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://api.tillor.eu";

export interface TillorOptions extends Credentials {
  /** Default organization for organization calls: its id or its slug. */
  organization?: string;
  /**
   * Where the API lives: the part of the URL before `/orgs/...`. Default `https://api.tillor.eu`;
   * `https://tillor.eu/api` works too (a trailing slash is ignored, and `https://tillor.eu` gets `/api`).
   */
  baseUrl?: string;
  /** Timeout per attempt. Default 30 s. */
  timeoutMs?: number;
  /** Retries for 429, 5xx and network errors on idempotent calls. */
  retry?: RetryOptions;
  /** Observe requests, responses, retries and errors (each event carries the organizationId). */
  hooks?: Hooks;
  /** Your app's name and version, appended to the User-Agent, e.g. `my-app/1.2.0`. */
  appInfo?: string;
  /** A custom fetch (a proxy, an undici dispatcher, a test double). Default the global fetch. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

/** Credentials for a scoped client; when given they replace the parent's. */
export type ScopeOptions = Credentials;

/**
 * The Tillor API client. Build it once and share it: `organization(id)` returns a light,
 * immutable copy bound to another organization that reuses the same connections and settings.
 */
export class Tillor extends TillorResources {
  private readonly http: HttpClient;
  private readonly baseUrl: string;

  constructor(options: TillorOptions = {}) {
    if (!options.apiKey && !options.accessToken && !options.credentials) {
      throw new TillorConfigurationError("Pass apiKey, accessToken or credentials to the Tillor client.");
    }
    const baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    const middleware = new TillorMiddleware({
      apiOrigin: new URL(baseUrl).origin,
      timeoutMs: options.timeoutMs ?? 30_000,
      retry: {
        maxRetries: options.retry?.maxRetries ?? 3,
        baseDelayMs: options.retry?.baseDelayMs ?? 500,
        maxDelayMs: options.retry?.maxDelayMs ?? 30_000,
        maxRetryAfterMs: options.retry?.maxRetryAfterMs ?? 60_000,
      },
      userAgent: `${SDK_NAME.replace("@tillor/sdk", "tillor-sdk-node")}/${SDK_VERSION} node/${process.versions?.node ?? "unknown"}${options.appInfo ? ` ${options.appInfo}` : ""}`,
      hooks: options.hooks ?? {},
    });
    const fetchImpl = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
    const http = new HttpClient(fetchImpl, new RedirectHandler(), middleware);
    super(new ClientContext(http, baseUrl, options.organization, pickCredentials(options)));
    this.http = http;
    this.baseUrl = baseUrl;
  }

  /** The organization this client calls by default, if any. */
  get organizationId(): string | undefined {
    return this.ctx.organizationId;
  }

  /**
   * A client bound to `organization` (id or slug). It shares this client's connections, retries,
   * timeouts and hooks; pass credentials to call as that tenant. Never changes this client.
   */
  organization(organization: string, credentials?: ScopeOptions): Tillor {
    if (!organization) throw new TillorConfigurationError("organization(id) needs an id or slug.");
    const scoped = Object.create(Tillor.prototype) as Tillor;
    const creds = credentials && (credentials.apiKey || credentials.accessToken || credentials.credentials) ? pickCredentials(credentials) : this.ctx.credentials;
    Object.defineProperty(scoped, "ctx", { value: new ClientContext(this.http, this.baseUrl, organization, creds) });
    Object.defineProperty(scoped, "http", { value: this.http });
    Object.defineProperty(scoped, "baseUrl", { value: this.baseUrl });
    return Object.freeze(scoped) as Tillor;
  }
}

/** The API prefix without a trailing slash; the bare site host gets the `/api` it serves the API under. */
export function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TillorConfigurationError(`baseUrl "${value}" is not an absolute URL`);
  }
  if (url.search || url.hash) throw new TillorConfigurationError(`baseUrl "${value}" must not have a query or fragment`);
  let path = url.pathname.replace(/\/+$/, "");
  if (!path && (url.hostname === "tillor.eu" || url.hostname === "www.tillor.eu")) path = "/api";
  return `${url.origin}${path}`;
}

function pickCredentials(c: Credentials): Credentials {
  return Object.freeze({ apiKey: c.apiKey, accessToken: c.accessToken, credentials: c.credentials });
}

/** Same as `new Tillor(options)`. */
export function createTillorClient(options: TillorOptions): Tillor {
  return new Tillor(options);
}
