# get-datatable-row

Genesys Cloud **Function Data Action** that replaces the pair of data actions
"Get DataTable Id" + "Get DataTable Row". Given a data table name and a row key it
resolves the table id, retrieves the row and returns it together with a status.

## Behaviour

1. `GET /api/v2/flows/datatables?name=<dataTableName>` → table id (exact name match, case-insensitive fallback).
2. `GET /api/v2/flows/datatables/{id}/rows/{key}?showbrief=false` → the row.

Both calls use a bearer token obtained with the OAuth **client credentials** grant.
The token is cached in memory and reused while the container is warm (until ~60 s before
expiry, refreshed once on a 401).

If an API call fails and the response carries a `Retry-After` header, the function waits
and retries that call **once** (only if the wait fits in the 15 s execution budget,
otherwise it returns `RATE_LIMITED`).

The function **always returns normally (HTTP 200)**; failures are reported in `status`.

### Input

| Field           | Type   | Description                      |
|-----------------|--------|----------------------------------|
| `dataTableName` | string | Name of the Architect data table |
| `key`           | string | Key of the row to retrieve       |

### Output

| Field    | Type   | Description                                                         |
|----------|--------|---------------------------------------------------------------------|
| `status` | string | One of the codes below                                              |
| `row`    | string | The row as a JSON-encoded string (like the old action); `"{}"` on failure |

### Status codes

| Status                        | When                                                                                   |
|-------------------------------|----------------------------------------------------------------------------------------|
| `SUCCESS`                     | The row was found; `row` holds the JSON-encoded row.                                   |
| `DATATABLE_NOT_FOUND`         | No data table has that name.                                                           |
| `ROW_NOT_FOUND`               | The table exists but the key doesn't.                                                  |
| `INVALID_INPUT`               | `dataTableName` or `key` is missing or blank.                                          |
| `INVALID_CREDENTIALS_CONTEXT` | `x-gc-id`, `x-gc-secret` or `x-gc-region` is missing, or the region isn't recognised.  |
| `AUTH_FAILED`                 | The token request failed, or the API returned 401 even after a fresh token.            |
| `FORBIDDEN`                   | The API returned 403: the OAuth client lacks the required permission.                  |
| `RATE_LIMITED`                | The API returned 429 with no `Retry-After`, or the wait didn't fit the time budget.    |
| `API_ERROR`                   | Any other non-OK API response.                                                         |
| `UNEXPECTED_ERROR`            | An unexpected exception, such as a network failure or timeout.                         |

Statuses are bare codes; failure detail is written to the function log only. On any
status other than `SUCCESS`, `row` is `"{}"`.

`status` is never empty when the function returns. If the function does not return at all
(Lambda crash, the 15 s timeout, or Genesys-side errors such as the HTTP 400 "Function not
found" seen for 10-15 minutes after a publish), the action itself fails and its output
variables are not set, so flows should handle the action's failure path as well as `status`.

## Credentials

Client id, secret and region reach the function as client-context headers:

| Header         | Value                                                   |
|----------------|---------------------------------------------------------|
| `x-gc-id`      | OAuth client id (needs read access to Architect data tables) |
| `x-gc-secret`  | OAuth client secret                                     |
| `x-gc-region`  | Genesys domain (`mypurecloud.de`) or AWS region (`eu-central-1`) |

In the Function Data Actions integration:

1. Create a **Function Credentials** (`userDefined`) credential with fields `x-gc-id`, `x-gc-secret`, `x-gc-region`.
2. In the action's request configuration, map them to headers:
   `x-gc-id: $credentials.get('x-gc-id')` (same for `x-gc-secret`, `x-gc-region`).

Without the header mapping the credential fields are **not** passed to the function.

## Deployment

Runtime `nodejs24.x`, handler `src/index.handler`, timeout 15 s, no dependencies.

The runtime is **not** defined in this repo: it is a setting of the action's function
(`PUT /api/v2/integrations/actions/{id}/draft/function`, field `runtime`) and takes effect when
the draft is published. Valid runtimes can be listed with
`GET /api/v2/integrations/actions/functions/runtimes`. The code is plain CommonJS using the
built-in `fetch`, so it needs Node 18 or later; it has been tested on Node 24.

```bash
npm run zip     # builds get-datatable-row.zip (src/ + package.json)
```

Using the Platform API (`/api/v2/integrations/actions/...`): create the draft action
(`POST /drafts`, request template `${input.rawRequest}`, success template `${rawResult}`),
set `PUT /{id}/draft/function` (runtime/handler), `POST /{id}/draft/function/upload` and PUT
the zip to the presigned URL, then `POST /{id}/draft/publish`.

Notes:
- The action contract cannot be changed once published; create a new action instead.
- After publishing a new version, expect a short window (≈10–15 min) with occasional
  HTTP 400 "Function not found ... :<version>" errors from Genesys; avoid republishing under load.

## Local testing

```bash
node test-retry.js                      # stubbed-fetch tests: Retry-After, status codes, token cache
GC_ID=... GC_SECRET=... GC_REGION=eu-central-1 node test-local.js <dataTableName> <key>
```
