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

This is deliberate: Genesys Cloud ignores any `statusCode` a function returns. The only way to
make an action fail is to throw an error, and that surfaces as a generic HTTP 500 with the message
buried in the error details, so the flow cannot tell "row not found" from a real failure. Returning
normally with a `status` code keeps every outcome inspectable in Architect.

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

The runtime is **not** defined in this repo: it is a setting of the action's function (the
**Runtime** field on the action's Setup > Function tab in the Genesys UI) and takes effect when
the action is published. The code is plain CommonJS using the built-in `fetch`, so it needs
Node 18 or later; it has been tested on Node 24.

### Deploying through the Genesys Cloud UI

1. Build the package:

   ```bash
   npm run zip     # builds get-datatable-row.zip (src/ + package.json)
   ```

2. **Create the integration.** Go to Admin > Integrations > **Integrations**, click
   **+ Integrations**, install **Function Data Actions** and give it a name
   (for example "Genesys Cloud Functions").
3. **Add the credential.** Open the integration's **Configuration** tab > **Credentials** >
   **Configure**, choose **Function Credentials** (user defined), add the fields `x-gc-id`,
   `x-gc-secret` and `x-gc-region` with their values, and save it.
4. **Activate** the integration (toggle the status to Active).
5. **Create the action.** Open the **Actions** tab > **Add Action** > **Custom Action**, enter a
   name (for example "Get DataTable Row Function") and a category (for example
   "Genesys Cloud Functions"), then continue.
6. **Define the contract.** Under **Setup > Contract**, add the input fields `dataTableName` and
   `key` (both strings) and the output fields `status` and `row` (both strings).
7. **Upload the function.** Under **Setup > Function**, upload `get-datatable-row.zip`, then set
   **Runtime** to `nodejs24.x`, **Handler** to `src/index.handler` and **Timeout** to 15 seconds.
8. **Map the credentials to headers.** In the action's request configuration, add the headers
   `x-gc-id`, `x-gc-secret` and `x-gc-region` with the values
   `$credentials.get('x-gc-id')`, `$credentials.get('x-gc-secret')` and
   `$credentials.get('x-gc-region')`. Without this mapping the function receives no credentials.
9. **Test.** Under **Test**, enter a data table name and row key and run it. The output should be
   `status: SUCCESS` with the row in `row`.
10. **Save & Publish** the action. It can then be used from Architect (Call Data Action).

To deploy a code change, repeat step 1, upload the new zip in step 7, test, and publish again.

Notes:
- The action contract (step 6) cannot be changed once published; create a new action instead.
- After publishing a new version, expect a short window (about 10-15 min) with occasional
  HTTP 400 "Function not found ... :<version>" errors from Genesys; avoid republishing under load.

## Local testing

`test-local.js` runs the function handler on your machine against the real Genesys Cloud API,
without deploying it. It needs Node 18 or later and no dependencies. The OAuth client needs
read access to Architect data tables.

Run it from the project folder. Credentials are read from environment variables, which stand in
for the `x-gc-*` headers; don't commit them.

| Variable    | Header        |
|-------------|---------------|
| `GC_ID`     | `x-gc-id`     |
| `GC_SECRET` | `x-gc-secret` |
| `GC_REGION` | `x-gc-region` |

```bash
export GC_ID='<client id>'
export GC_SECRET='<client secret>'
export GC_REGION='eu-central-1'
node test-local.js '<dataTableName>' '<key>'
```

It prints what the data action would return, for example:

```json
{
  "status": "SUCCESS",
  "row": "{\"key\":\"<key>\", ...}"
}
```

Any other `status` is one of the codes in [Status codes](#status-codes), with the failure detail
logged to the console.
