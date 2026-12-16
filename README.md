# Tillor SDK for Node.js and TypeScript

The official client for the [Tillor API](https://docs.tillor.eu/ontwikkelaars), generated from
the public OpenAPI spec. Typed requests and responses, one error type, auto-pagination, retries
and per-organization clients.

## Install

```bash
npm install @tillor/sdk
```

Node.js 20 or newer. ESM only.

## Quick start

```ts
import { createTillorClient } from "@tillor/sdk";

const tillor = createTillorClient({ apiKey: process.env.TILLOR_API_KEY, organization: "camping-de-wilg" });
const page = await tillor.customers.page({ search: "Peeters", limit: 25 });
```

`organization` takes the organization's id or its slug.

`baseUrl` is the API root, the part of the URL before `/orgs/...`. It defaults to
`https://api.tillor.eu`; `https://tillor.eu/api` works too. For any other host (staging, a local
server, a proxy) pass the whole root including its path, e.g. `baseUrl: "https://tillor.test/api"`: the SDK adds nothing to it, so
`https://tillor.test` calls `https://tillor.test/orgs/...`. The one shortcut is the bare
`https://tillor.eu`, which gets the `/api` the site serves the API under. A trailing slash is ignored;
a query or fragment is refused.

## Types and values

Requests and responses are plain JSON, typed from the OpenAPI spec: a field the spec marks as
required is not optional, `null` appears only where the spec allows it, and dates stay ISO
strings, exactly as the API sends them. Free-form JSON (`metadata`, translations) is a plain
object. Every spec type is exported by name:

```ts
import type { PaymentGroup } from "@tillor/sdk";

const group: PaymentGroup = await tillor.paymentGroups.get("pg_123");
group.createdAt; // "2026-12-16T10:00:00.000Z"
group.metadata?.externalShiftId;
```

## Filters

List filters take the shapes the spec declares: a value, a list of values, `{ in, notIn }`,
`{ from, to }`, numeric `{ min, max, eq }` or `{ or: [...] }`, `null` for "is empty", and an
object for JSON fields such as `metadata`. They are sent in the bracket notation the API reads:

```ts
await tillor.paymentGroups.page({ metadata: { externalShiftId: "shift-12" }, limit: 5, sortBy: "createdAt" });
// GET /orgs/{org}/payment-groups?metadata[externalShiftId]=shift-12&limit=5&sortBy=createdAt

await tillor.invoices.page({ paymentStatus: ["UNPAID", "PARTIALLY_PAID"], createdAt: { from: "2026-01-01T00:00:00Z" } });
// ?paymentStatus=UNPAID&paymentStatus=PARTIALLY_PAID&createdAt[from]=2026-01-01T00%3A00%3A00Z
```

A value that a query string cannot carry (an empty filter list, a function, an unknown parameter)
throws `TillorConfigurationError` before the request is sent; nothing is dropped silently. An empty
`include` or `fields` list is left out, since it only asks for nothing extra; an empty filter list
(`status: []`, `{ in: [] }`) throws, because leaving a filter out would widen the result.

## Organizations and credentials

Every organization-scoped call needs an organization: set a default on the client, or make a
scoped client. A call without one throws `TillorConfigurationError` before any request is sent.

```ts
const tillor = createTillorClient({ apiKey: process.env.TILLOR_API_KEY });
const wilg = tillor.organization("camping-de-wilg");
await wilg.invoices.get("inv_123");
```

Scoped clients are immutable and share one connection pool. For an integration that acts for
many organizations with OAuth, give each its own token, or a callback the SDK calls per
organization (cached until `expiresAt`, called again once on a 401):

```ts
const tenant = tillor.organization(orgId, { accessToken: tokenFor(orgId) });

const platform = createTillorClient({
  credentials: async ({ organizationId, forceRefresh }) => tokens.get(organizationId, { forceRefresh }),
});
```

## Pagination

```ts
const first = await tillor.customers.page({ status: "VIP" });
const second = await first.nextPage();          // null on the last page

for await (const customer of tillor.customers.iterate({ status: "VIP" })) {
  console.log(customer.id);
}
const ten = await tillor.customers.iterate().take(10).toArray();
```

## Errors

```ts
import { TillorApiError } from "@tillor/sdk";

try {
  await tillor.paymentGroups.delete("pg_1");
} catch (error) {
  if (error instanceof TillorApiError) {
    console.log(error.statusCode, error.domainCode, error.title, error.traceId, error.organizationId);
  }
}
```

`domainCode` names the specific error and stays stable across messages; `field` and `issues`
describe a validation error; `traceId` is what Tillor support asks for. Network failures and
timeouts throw `TillorConnectionError` (`timedOut`), setup mistakes `TillorConfigurationError`.

## Retries, timeouts and hooks

GET, HEAD, PUT and DELETE are retried on 429, 500, 502, 503, 504 and network errors, with
exponential backoff and full jitter; `Retry-After` is honoured up to 60 s. Defaults: 3 retries,
30 s per attempt.

```ts
const tillor = createTillorClient({
  apiKey,
  timeoutMs: 10_000,
  retry: { maxRetries: 5 },
  hooks: { onRetry: (e) => log.warn("retry", e), onError: (e) => log.error("failed", e) },
});
await tillor.payments.create(body, { idempotencyKey: crypto.randomUUID(), signal });
```

> The Tillor API does not deduplicate on `Idempotency-Key` yet. Passing one makes the SDK retry a POST or PATCH, so a request that reached the server before the connection dropped can run twice. Only pass it where a duplicate is harmless.

An operation the API answers with a redirect (a document's PDF or download) follows it and returns
the file: `const pdf = await tillor.documents.getPdf(documentId); // ArrayBuffer`. Credentials and your extra headers go only to the API's own host, never to the host a
redirect points at (signed download URLs). An operation whose redirect leads to a page meant for a browser (marked `x-tillor-sdk.redirect: "location"` in the spec) is not followed: it returns the URL the redirect points at, as a string.

## How this SDK is made

`src/types.ts`, `src/resources.ts` and `src/version.ts` are generated; do not edit them by hand.

- `codegen/` holds the generator setup, identical in all four Tillor SDK repos: the spec check
  and the facade emitter for each language, plus the pinned
  [Kiota](https://github.com/microsoft/kiota) version (1.39.0, checked by SHA-256) the C#, Java
  and PHP SDKs are built on. This SDK takes its types straight from the spec and sends requests
  through Kiota's fetch pipeline (`@microsoft/kiota-http-fetchlibrary`).
- `openapi/openapi.json` is the spec the code was generated from.
- `node codegen/generate.mjs --lang typescript` regenerates from https://tillor.eu/api/openapi.json
  (`--spec <file>` for a local copy). Node.js 20 or newer. The run stops with a list when the spec
  has a shape the generator cannot handle; that is fixed in the spec, never patched here.
- `.forgejo/workflows/sync.yml` keeps the SDK in step with the API on its own (see Releasing).

## Releasing

Releases are automatic; nobody tags by hand. `.forgejo/workflows/sync.yml` runs every hour (and on
demand) and compares https://tillor.eu/api/openapi.json with `openapi/openapi.json`. When the spec
changed it:

1. regenerates the code (`node codegen/sync.mjs apply --lang typescript`);
2. bumps the version: while the SDK is 0.x, minor when [oasdiff](https://github.com/oasdiff/oasdiff)
   finds a breaking change and patch otherwise (`node codegen/version.mjs --lang typescript` prints it);
3. adds an entry to `CHANGELOG.md`;
4. builds and runs the tests, then commits `sync with API spec <hash>`, tags `vX.Y.Z` and pushes both;
5. stages the package on npm with `npm stage publish` (npm 11.15 or newer); the owner approves the staged release on npmjs.com with 2FA.

A failing build or test leaves no commit and no tag. One sync runs at a time. A finished release gets
a Forgejo release on its tag; a tag without one (a publish that failed halfway) is published again
on the next run. A version in the repo that has no tag yet (the first release) is tagged and
published the same way. A change to the SDK's own code without a spec change does not release by
itself.

| Secret | What |
|---|---|
| `NPM_STAGE_TOKEN` | npm granular access token that can only stage releases of `@tillor/sdk`. Checked against npm before anything is tagged |

A secret that is missing or rejected fails the job in its first steps, before anything is committed, tagged or published.
