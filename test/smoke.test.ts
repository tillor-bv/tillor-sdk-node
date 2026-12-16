import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ClientContext, OperationMeta } from "../src/core/context.js";
import { Tillor, TillorApiError, TillorConfigurationError, TillorConnectionError, createTillorClient } from "../src/index.js";

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: string;
}

let seen: Seen[] = [];
let handler: (req: Seen, res: ServerResponse) => void = (_req, res) => res.end();
let baseUrl = "";
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    const s: Seen = { method: req.method ?? "", path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
    seen.push(s);
    handler(s, res);
  });
});

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const meta = (page: number, pageCount: number) => ({
  page, limit: 2, total: pageCount * 2, pageCount, from: 0, to: 0, durationMs: 1,
  hasNextPage: page < pageCount, hasPreviousPage: page > 1,
  nextPage: page < pageCount ? page + 1 : null, previousPage: page > 1 ? page - 1 : null,
});

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen = [];
});

const fast = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 };

describe("Tillor SDK against a mock server", () => {
  it("lists payment groups with include and withStats on the default organization (a slug)", async () => {
    handler = (_req, res) => json(res, 200, { items: [{ id: "pg_1", status: "OPEN" }], meta: meta(1, 1) });
    const tillor = createTillorClient({ apiKey: "key_test", organization: "camping-de-vlasaard", baseUrl, retry: fast });
    const page = await tillor.paymentGroups.page({ include: ["invoice", "payments"], withStats: true, limit: 2 });
    expect(page.items.map((p) => p.id)).toEqual(["pg_1"]);
    expect(seen[0].path).toBe("/orgs/camping-de-vlasaard/payment-groups");
    expect(seen[0].query.getAll("include")).toEqual(["invoice", "payments"]);
    expect(seen[0].query.get("withStats")).toBe("true");
    expect(seen[0].headers["x-api-key"]).toBe("key_test");
    expect(seen[0].headers["user-agent"]).toMatch(/^tillor-sdk-node\/\d+\.\d+\.\d+ node\//);
  });

  it("gets one item by id with a typed result", async () => {
    handler = (_req, res) => json(res, 200, { id: "pg_9", status: "ASSIGNED" });
    const tillor = new Tillor({ apiKey: "k", organization: "org_1", baseUrl });
    const group = await tillor.paymentGroups.get("pg_9", { include: ["payments"], withStats: true });
    expect(group.id).toBe("pg_9");
    expect(seen[0].path).toBe("/orgs/org_1/payment-groups/pg_9");
  });

  it("iterates every page and stops early with take()", async () => {
    handler = (req, res) => {
      const page = Number(req.query.get("page") ?? 1);
      json(res, 200, { items: [{ id: `c${page}a` }, { id: `c${page}b` }], meta: meta(page, 3) });
    };
    const tillor = new Tillor({ apiKey: "k", organization: "org_1", baseUrl });
    const all = await tillor.customers.iterate({ search: "jan", limit: 2 }).toArray();
    expect(all.map((c) => c.id)).toEqual(["c1a", "c1b", "c2a", "c2b", "c3a", "c3b"]);
    expect(seen.map((s) => s.query.get("page"))).toEqual([null, "2", "3"]);
    expect(seen.every((s) => s.query.get("search") === "jan")).toBe(true);

    seen = [];
    const three = await tillor.customers.iterate({ limit: 2 }).take(3).toArray();
    expect(three).toHaveLength(3);
    expect(seen).toHaveLength(2);
  });

  it("walks pages by hand with nextPage()", async () => {
    handler = (req, res) => {
      const page = Number(req.query.get("page") ?? 1);
      json(res, 200, { items: [{ id: `p${page}` }], meta: meta(page, 2) });
    };
    const tillor = new Tillor({ apiKey: "k", organization: "org_1", baseUrl });
    const first = await tillor.customers.page({ limit: 1 });
    const second = await first.nextPage();
    expect(second?.items[0].id).toBe("p2");
    expect(await second?.nextPage()).toBeNull();
  });

  it("throws TillorApiError with domainCode, traceId and the organization", async () => {
    handler = (_req, res) =>
      json(res, 409, { defined: true, code: "CONFLICT", status: 409, message: "Group is assigned", data: { domainCode: "PAYMENT_GROUP_ASSIGNED", traceId: "t-1", spanId: "s-1" } });
    const tillor = new Tillor({ apiKey: "k", baseUrl });
    const error = await tillor.organization("org_7").paymentGroups.delete("pg_1").catch((e) => e);
    expect(error).toBeInstanceOf(TillorApiError);
    expect(error).toMatchObject({ statusCode: 409, code: "CONFLICT", title: "Group is assigned", domainCode: "PAYMENT_GROUP_ASSIGNED", traceId: "t-1", spanId: "s-1", organizationId: "org_7" });
  });

  it("exposes validation issues and the first field", async () => {
    handler = (_req, res) =>
      json(res, 400, { defined: true, code: "BAD_REQUEST", status: 400, message: "Input validation failed", data: { traceId: "t", spanId: "s", issues: [{ path: ["email"], message: "Invalid email" }] } });
    const tillor = new Tillor({ apiKey: "k", organization: "o", baseUrl });
    const error = await tillor.customers.create({ firstName: "A" } as never).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 400, field: "email" });
  });

  it("retries a GET on 429 and honours Retry-After", async () => {
    let calls = 0;
    handler = (_req, res) => (++calls === 1 ? json(res, 429, { code: "TOO_MANY_REQUESTS", status: 429, message: "slow down", data: { traceId: "t", spanId: "s" } }, { "retry-after": "0" }) : json(res, 200, { id: "pg_1" }));
    const retries: number[] = [];
    const tillor = new Tillor({ apiKey: "k", organization: "o", baseUrl, retry: fast, hooks: { onRetry: (e) => retries.push(e.delayMs) } });
    await expect(tillor.paymentGroups.get("pg_1")).resolves.toMatchObject({ id: "pg_1" });
    expect(calls).toBe(2);
    expect(retries).toEqual([0]);
  });

  it("retries a GET on 503 with backoff, and gives up after maxRetries", async () => {
    handler = (_req, res) => json(res, 503, { code: "SERVICE_UNAVAILABLE", status: 503, message: "down", data: { traceId: "t", spanId: "s" } });
    const tillor = new Tillor({ apiKey: "k", organization: "o", baseUrl, retry: { ...fast, maxRetries: 2 } });
    const error = await tillor.paymentGroups.get("pg_1").catch((e) => e);
    expect(error).toMatchObject({ statusCode: 503 });
    expect(seen).toHaveLength(3);
  });

  it("does not retry a POST without an Idempotency-Key, and does with one", async () => {
    handler = (_req, res) => json(res, 503, { code: "SERVICE_UNAVAILABLE", status: 503, message: "down", data: { traceId: "t", spanId: "s" } });
    const tillor = new Tillor({ apiKey: "k", organization: "o", baseUrl, retry: fast });
    await tillor.paymentGroups.create({ name: "x" } as never).catch(() => undefined);
    expect(seen).toHaveLength(1);

    seen = [];
    await tillor.paymentGroups.create({ name: "x" } as never, { idempotencyKey: "abc" }).catch(() => undefined);
    expect(seen).toHaveLength(4);
    expect(seen[0].headers["idempotency-key"]).toBe("abc");
  });

  it("fails fast without an organization, and calls org-less operations on the root", async () => {
    handler = (_req, res) => json(res, 200, { items: [], meta: meta(1, 1) });
    const tillor = new Tillor({ apiKey: "k", baseUrl });
    await expect(tillor.customers.page()).rejects.toBeInstanceOf(TillorConfigurationError);
    expect(seen).toHaveLength(0);
    await tillor.customers.page({}, { organization: "org_2" });
    expect(seen[0].path).toBe("/orgs/org_2/customers");
  });

  it("scoped clients are immutable and carry their own credentials", async () => {
    handler = (_req, res) => json(res, 200, { items: [], meta: meta(1, 1) });
    const tillor = new Tillor({ apiKey: "k", organization: "org_a", baseUrl });
    const tenant = tillor.organization("org_b", { accessToken: "tok_b" });
    await Promise.all([tillor.customers.page(), tenant.customers.page()]);
    const byPath = Object.fromEntries(seen.map((s) => [s.path, s.headers]));
    expect(byPath["/orgs/org_a/customers"]["x-api-key"]).toBe("k");
    expect(byPath["/orgs/org_b/customers"].authorization).toBe("Bearer tok_b");
    expect(byPath["/orgs/org_b/customers"]["x-api-key"]).toBeUndefined();
    expect(tillor.organizationId).toBe("org_a");
    expect(Object.isFrozen(tenant)).toBe(true);
  });

  it("asks the credential provider per organization, caches, and refreshes once on 401", async () => {
    const asked: string[] = [];
    let generation = 0;
    const tillor = new Tillor({
      baseUrl,
      credentials: ({ organizationId, forceRefresh }) => {
        asked.push(`${organizationId}:${forceRefresh}`);
        return { accessToken: `${organizationId}-${forceRefresh ? ++generation : 0}`, expiresAt: Date.now() + 3_600_000 };
      },
    });
    handler = (req, res) => (req.headers.authorization === "Bearer org_x-0" && req.path.includes("payment-groups") ? json(res, 401, { code: "UNAUTHORIZED", status: 401, message: "expired", data: { traceId: "t", spanId: "s" } }) : json(res, 200, { items: [], meta: meta(1, 1) }));
    await tillor.organization("org_y").customers.page();
    await tillor.organization("org_y").customers.page();
    await tillor.organization("org_x").paymentGroups.page();
    expect(asked).toEqual(["org_y:false", "org_x:false", "org_x:true"]);
    expect(seen.at(-1)?.headers.authorization).toBe("Bearer org_x-1");
  });

  it("times out, retries, then throws TillorConnectionError", async () => {
    handler = () => undefined;
    const tillor = new Tillor({ apiKey: "k", organization: "o", baseUrl, timeoutMs: 50, retry: { ...fast, maxRetries: 1 } });
    const error = await tillor.paymentGroups.get("pg_1").catch((e) => e);
    expect(error).toBeInstanceOf(TillorConnectionError);
    expect(error.timedOut).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it("cancels with an AbortSignal", async () => {
    handler = () => undefined;
    const tillor = new Tillor({ apiKey: "k", organization: "o", baseUrl });
    const controller = new AbortController();
    const pending = tillor.paymentGroups.get("pg_1", {}, { signal: controller.signal }).catch((e) => e);
    setTimeout(() => controller.abort(), 20);
    expect(await pending).toBeInstanceOf(TillorConnectionError);
  });

  it("uploads a document as multipart", async () => {
    handler = (_req, res) => json(res, 200, { id: "doc_1" });
    const tillor = new Tillor({ apiKey: "k", organization: "o", baseUrl });
    await tillor.documents.upload({ file: { data: new TextEncoder().encode("%PDF-1.7"), filename: "contract.pdf", contentType: "application/pdf" }, customerId: "cus_1" });
    expect(seen[0].path).toBe("/orgs/o/documents/upload");
    expect(seen[0].headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen[0].body).toContain('filename="contract.pdf"');
    expect(seen[0].body).toContain("%PDF-1.7");
    expect(seen[0].body).toContain("cus_1");
  });

  it("emits hooks with the organization", async () => {
    handler = (_req, res) => json(res, 200, { id: "pg_1" });
    const events: string[] = [];
    const tillor = new Tillor({ apiKey: "k", baseUrl, hooks: { onRequest: (e) => events.push(`req ${e.organizationId}`), onResponse: (e) => events.push(`res ${e.status} ${e.organizationId}`) } });
    await tillor.organization("org_h").paymentGroups.get("pg_1");
    expect(events).toEqual(["req org_h", "res 200 org_h"]);
  });

  it("throws TillorApiError when a file download is refused before the redirect", async () => {
    handler = (_req, res) => json(res, 404, { defined: true, code: "NOT_FOUND", status: 404, message: "No such document", data: { domainCode: "DOCUMENT_NOT_FOUND", traceId: "t-9" } });
    const tillor = new Tillor({ apiKey: "k", organization: "org_7", baseUrl, retry: fast });
    const error = await tillor.documents.getPdf("doc_x").catch((e) => e);
    expect(error).toBeInstanceOf(TillorApiError);
    expect(error).toMatchObject({ statusCode: 404, domainCode: "DOCUMENT_NOT_FOUND", traceId: "t-9", organizationId: "org_7" });
  });

  it("returns the redirect target of a location operation without following it", async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: "https://pay.google.com/gp/v/save/eyJhbGciOi" });
      res.end();
    };
    const tillor = new Tillor({ apiKey: "secret_key", organization: "o", baseUrl });
    const ctx = (tillor as unknown as { ctx: ClientContext }).ctx;
    const op: OperationMeta = { key: "walletPass.google", method: "GET", path: "/orgs/{organizationId}/wallet/{id}/google", orgScoped: true, pathParams: ["id"], query: [], body: null, response: "location", idempotent: true };
    await expect(ctx.send<string>(op, ["am_1"], undefined, undefined, undefined)).resolves.toBe("https://pay.google.com/gp/v/save/eyJhbGciOi");
    expect(seen).toHaveLength(1);

    handler = (_req, res) => {
      res.writeHead(302, { location: "/api/wallet/landing?x=1" });
      res.end();
    };
    await expect(ctx.send<string>(op, ["am_1"], undefined, undefined, undefined)).resolves.toBe(`${new URL(baseUrl).origin}/api/wallet/landing?x=1`);

    handler = (_req, res) => json(res, 404, { defined: true, code: "NOT_FOUND", status: 404, message: "No such pass", data: { domainCode: "ACCESS_METHOD_NOT_FOUND" } });
    const error = await ctx.send(op, ["am_x"], undefined, undefined, undefined).catch((e) => e);
    expect(error).toBeInstanceOf(TillorApiError);
    expect(error).toMatchObject({ statusCode: 404, domainCode: "ACCESS_METHOD_NOT_FOUND" });
  });

  it("follows a redirect to the file without sending credentials to its host", async () => {
    const storageSeen: IncomingMessage["headers"][] = [];
    const storage = createServer((req, res) => {
      storageSeen.push(req.headers);
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end("%PDF-1.7");
    });
    await new Promise<void>((r) => storage.listen(0, "127.0.0.1", r));
    const storageUrl = `http://127.0.0.1:${(storage.address() as AddressInfo).port}/doc_1.pdf?sig=abc`;
    handler = (_req, res) => {
      res.writeHead(307, { location: storageUrl });
      res.end();
    };
    try {
      const tillor = new Tillor({ apiKey: "secret_key", organization: "o", baseUrl });
      const file = await tillor.documents.getPdf("doc_1");
      expect(new TextDecoder().decode(file)).toBe("%PDF-1.7");
      expect(seen[0].headers["x-api-key"]).toBe("secret_key");
      expect(storageSeen).toHaveLength(1);
      expect(storageSeen[0]["x-api-key"]).toBeUndefined();
      expect(storageSeen[0].authorization).toBeUndefined();
    } finally {
      await new Promise<void>((r) => storage.close(() => r()));
    }
  });
});
