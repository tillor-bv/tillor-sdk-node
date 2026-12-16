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
const first = await tillor.customers.page({ status: "ACTIVE" });
const second = await first.nextPage();          // null on the last page

for await (const customer of tillor.customers.iterate({ status: "ACTIVE" })) {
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

Credentials and your extra headers go only to the API's own host, never to the host a redirect
points at (signed download URLs).

## How this SDK is made

Everything under `src/generated/` and `src/resources.ts` is generated; do not edit it by hand.

- `codegen/` holds the generator setup, identical in all four Tillor SDK repos: the pinned
  [Kiota](https://github.com/microsoft/kiota) version (1.39.0, checked by SHA-256), the spec
  check and the facade emitter for each language.
- `openapi/openapi.json` is the spec the code was generated from.
- `node codegen/generate.mjs --lang typescript` regenerates from https://tillor.eu/api/openapi.json
  (`--spec <file>` for a local copy). Node.js 20 or newer. The run stops with a list when the spec
  has a shape the generator cannot handle; that is fixed in the spec, never patched here.
- The nightly workflow `.forgejo/workflows/regen.yml` does the same, and when the SDK changed it
  bumps the minor version, builds, runs the smoke tests and opens a pull request from
  `regen/openapi`.

## Releasing

Releases are manual: push a tag `vX.Y.Z` on Forgejo that matches the version in the repo
(`node codegen/version.mjs --lang typescript` prints it). `.forgejo/workflows/release.yml` then
builds, tests and stages the package on npm with `npm stage publish`. The owner approves the staged release on npmjs.com with 2FA.

| Secret | What |
|---|---|
| `NPM_STAGE_TOKEN` | npm granular access token that can only stage releases of `@tillor/sdk` |

The workflow fails with the name of the missing secret when one is not set.
