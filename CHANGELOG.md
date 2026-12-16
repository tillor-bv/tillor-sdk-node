# Changelog

## 0.3.0 (2026-12-16)

- Breaking: requests and responses are plain JSON typed from the spec: required fields are required, `null` only where the spec allows it, dates stay ISO strings, free-form JSON is a plain object. Every spec type is exported by name; the Kiota `models` export is gone.
- Fix: deepObject query parameters (`metadata`, `{in, notIn}`, `{from, to}`, numeric ranges) were silently left out of the request. They are now sent in the bracket notation the API reads (`metadata[externalShiftId]=…`, `status[in][0]=…`), and a value a query string cannot carry throws instead of being dropped.
- Query parameters are typed from the spec (value | list | `{in, notIn}` | `{from, to}` | record); a list needs no cast.
- `baseUrl` accepts `https://tillor.eu/api` or any base with a path; the bare `https://tillor.eu` gets `/api`.
- An operation the API answers with a redirect (a document's PDF or download) follows it and returns the file; credentials stay on the API host.
- The package is about 260 kB instead of 1.7 MB.

## 0.2.0 (2026-12-16)

- Sync with API spec 3cc21107e667 (info.version 1.0.0).
- Breaking: 2 change(s) found by oasdiff, e.g. GET /orgs/{organizationId}/documents/{documentId}/download: removed the media type `application/json` for the response with the status `307`.

## 0.1.0

- First release, generated from the Tillor API spec.
