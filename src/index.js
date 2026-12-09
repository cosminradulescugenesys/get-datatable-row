/**
 * Genesys Cloud Function Data Action: get-datatable-row
 *
 * Replaces the "Get DataTable Id" + "Get DataTable Row" data actions.
 *
 * Input  (event):          { dataTableName: string, key: string }
 * Context (clientContext): x-gc-id, x-gc-secret, x-gc-region
 *   x-gc-region accepts a Genesys domain (mypurecloud.de) or an AWS region (eu-central-1).
 * Output:                  { status: string, row: string }  (row is a JSON-encoded string, '{}' on failure)
 *
 * The function ALWAYS returns normally (HTTP 200); failures are reported in `status`.
 * status values (bare codes, details are only written to the log):
 *   SUCCESS, INVALID_INPUT, INVALID_CREDENTIALS_CONTEXT, AUTH_FAILED, DATATABLE_NOT_FOUND,
 *   ROW_NOT_FOUND, RATE_LIMITED, FORBIDDEN, API_ERROR, UNEXPECTED_ERROR
 */

const REGION_TO_DOMAIN = {
    'us-east-1': 'mypurecloud.com',
    'us-east-2': 'use2.us-gov-pure.cloud',
    'us-west-2': 'usw2.pure.cloud',
    'ca-central-1': 'cac1.pure.cloud',
    'sa-east-1': 'sae1.pure.cloud',
    'eu-west-1': 'mypurecloud.ie',
    'eu-west-2': 'euw2.pure.cloud',
    'eu-central-1': 'mypurecloud.de',
    'eu-central-2': 'euc2.pure.cloud',
    'me-central-1': 'mec1.pure.cloud',
    'ap-southeast-2': 'mypurecloud.com.au',
    'ap-northeast-1': 'mypurecloud.jp',
    'ap-northeast-2': 'apne2.pure.cloud',
    'ap-northeast-3': 'apne3.pure.cloud',
    'ap-south-1': 'aps1.pure.cloud'
};

// Lambda-side timeout for Function Data Actions is max 15 s.
const TOTAL_BUDGET_MS = 14000;
const SAFETY_MARGIN_MS = 2500;
const REQUEST_TIMEOUT_MS = 8000;

// Warm-container token cache, keyed by domain + client id.
const tokenCache = new Map();

function resolveDomain(region) {
    const r = String(region || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^(api|login)\./, '').replace(/\/+$/, '');
    if (!r) return null;
    if (REGION_TO_DOMAIN[r]) return REGION_TO_DOMAIN[r];
    return /^[a-z0-9.-]+$/.test(r) && r.includes('.') ? r : null;
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** Parses a Retry-After header (delta-seconds or HTTP-date) into milliseconds, or null. */
function parseRetryAfter(value) {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const v = String(value).trim();
    if (/^\d+(\.\d+)?$/.test(v)) return Math.round(parseFloat(v) * 1000);
    const date = Date.parse(v);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
    return null;
}

class StatusError extends Error {
    constructor(status) {
        super(status);
        this.status = status;
    }
}

/** fetch with a timeout; resolves with { status, headers, body (parsed JSON or text) }. */
async function httpRequest(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        const res = await fetch(url, { ...options, signal: controller.signal });
        const text = await res.text();
        let body = text;
        try { body = text ? JSON.parse(text) : null; } catch (e) { /* keep text */ }
        return { status: res.status, ok: res.ok, headers: res.headers, body };
    } finally {
        clearTimeout(timer);
    }
}

function describeError(res) {
    const b = res.body;
    const msg = b && typeof b === 'object' ? (b.message || b.error_description || b.error || '') : String(b || '');
    return `HTTP ${res.status}${msg ? ' - ' + String(msg).slice(0, 200) : ''}`;
}

/**
 * Executes a Genesys API call. On a failed response carrying a Retry-After header,
 * waits for the indicated time and retries exactly once (as long as the wait fits in the
 * remaining execution budget). Returns the final response.
 */
async function callWithRetry(makeCall, deadline, log) {
    let res = await makeCall();
    if (res.ok) return res;

    const waitMs = parseRetryAfter(res.headers.get('retry-after'));
    if (waitMs === null) return res;

    const remaining = deadline - Date.now();
    if (waitMs > remaining - SAFETY_MARGIN_MS) {
        log(`Retry-After ${waitMs}ms exceeds remaining budget ${remaining}ms, not retrying`);
        res.retryAfterSkipped = true;
        res.retryAfterMs = waitMs;
        return res;
    }
    log(`HTTP ${res.status} with Retry-After, waiting ${waitMs}ms before retrying once`);
    await sleep(waitMs);
    res = await makeCall();
    return res;
}

async function getAccessToken(domain, clientId, clientSecret, deadline, log) {
    const cacheKey = `${domain}|${clientId}`;
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt - 60000 > Date.now()) return cached.token;

    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const res = await callWithRetry(() => httpRequest(`https://login.${domain}/oauth/token`, {
        method: 'POST',
        headers: {
            'Authorization': `Basic ${basic}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'application/json'
        },
        body: 'grant_type=client_credentials'
    }), deadline, log);

    if (!res.ok || !res.body || !res.body.access_token) {
        log(`Token request failed: ${describeError(res)}`);
        if (res.status === 429) throw new StatusError(`RATE_LIMITED: token request ${describeError(res)}`);
        throw new StatusError(`AUTH_FAILED: ${describeError(res)}`);
    }
    tokenCache.set(cacheKey, {
        token: res.body.access_token,
        expiresAt: Date.now() + (Number(res.body.expires_in) || 3600) * 1000
    });
    return res.body.access_token;
}

/** Maps a non-OK API response to a status string (not-found cases are handled by callers). */
function statusForFailure(res, what) {
    if (res.status === 429) {
        return res.retryAfterSkipped
            ? `RATE_LIMITED: ${what} throttled, retry after ${Math.ceil(res.retryAfterMs / 1000)}s`
            : `RATE_LIMITED: ${what} still throttled after retry`;
    }
    if (res.status === 401) return `AUTH_FAILED: ${what} ${describeError(res)}`;
    if (res.status === 403) return `FORBIDDEN: ${what} ${describeError(res)}`;
    return `API_ERROR: ${what} ${describeError(res)}`;
}

exports.handler = async (event, context) => {
    const startedAt = Date.now();
    const deadline = startedAt + TOTAL_BUDGET_MS;
    const log = (m) => console.log(`[get-datatable-row] ${m}`);
    // Detail after ':' is only logged; the returned status is the bare code.
    const fail = (status) => {
        log(`Returning failure: ${status}`);
        return { status: String(status).split(':')[0].trim(), row: '{}' };
    };

    try {
        const clientContext = (context && context.clientContext) || {};
        // Header names may arrive in different casing depending on the caller.
        const ctx = {};
        for (const k of Object.keys(clientContext)) ctx[k.toLowerCase()] = clientContext[k];

        const dataTableName = event && event.dataTableName !== undefined && event.dataTableName !== null
            ? String(event.dataTableName).trim() : '';
        const key = event && event.key !== undefined && event.key !== null ? String(event.key) : '';

        if (!dataTableName) return fail('INVALID_INPUT: dataTableName is required');
        if (!key.trim()) return fail('INVALID_INPUT: key is required');

        const clientId = ctx['x-gc-id'];
        const clientSecret = ctx['x-gc-secret'];
        const domain = resolveDomain(ctx['x-gc-region']);
        if (!clientId || !clientSecret) return fail(`INVALID_CREDENTIALS_CONTEXT: x-gc-id and x-gc-secret headers are required (context keys received: ${Object.keys(ctx).join(', ') || 'none'})`);
        if (!domain) return fail('INVALID_CREDENTIALS_CONTEXT: x-gc-region header missing or not recognised');

        const apiBase = `https://api.${domain}`;
        let token = await getAccessToken(domain, clientId, clientSecret, deadline, log);

        const authedGet = (path) => async () => httpRequest(`${apiBase}${path}`, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
        });

        // ---- Call 1: resolve the data table id from its name ----
        const tablesPath = `/api/v2/flows/datatables?name=${encodeURIComponent(dataTableName)}`;
        let tablesRes = await callWithRetry(authedGet(tablesPath), deadline, log);

        if (tablesRes.status === 401) {
            // Cached token may have been revoked/expired: refresh once.
            tokenCache.clear();
            token = await getAccessToken(domain, clientId, clientSecret, deadline, log);
            tablesRes = await callWithRetry(authedGet(tablesPath), deadline, log);
        }
        if (!tablesRes.ok) {
            log(`Datatable lookup failed: ${describeError(tablesRes)}`);
            return fail(statusForFailure(tablesRes, 'datatable lookup'));
        }

        const tables = (tablesRes.body && Array.isArray(tablesRes.body.entities)) ? tablesRes.body.entities : [];
        const table = tables.find((t) => t.name === dataTableName)
            || tables.find((t) => String(t.name || '').toLowerCase() === dataTableName.toLowerCase());
        if (!table || !table.id) {
            log(`Datatable '${dataTableName}' not found (${tables.length} candidate(s) returned)`);
            return fail(`DATATABLE_NOT_FOUND: '${dataTableName}'`);
        }

        // ---- Call 2: retrieve the row ----
        const rowPath = `/api/v2/flows/datatables/${encodeURIComponent(table.id)}/rows/${encodeURIComponent(key)}?showbrief=false`;
        const rowRes = await callWithRetry(authedGet(rowPath), deadline, log);

        if (rowRes.status === 404) {
            log(`Row '${key}' not found in datatable '${dataTableName}' (${table.id})`);
            return fail(`ROW_NOT_FOUND: key '${key}' in '${dataTableName}'`);
        }
        if (!rowRes.ok) {
            log(`Row retrieval failed: ${describeError(rowRes)}`);
            return fail(statusForFailure(rowRes, 'row retrieval'));
        }

        const row = rowRes.body && typeof rowRes.body === 'object' ? rowRes.body : {};
        log(`Row '${key}' retrieved from '${dataTableName}' in ${Date.now() - startedAt}ms`);
        return { status: 'SUCCESS', row: JSON.stringify(row) };
    } catch (err) {
        if (err instanceof StatusError) return fail(err.status);
        console.error('Unexpected error:', err);
        const msg = err && err.name === 'AbortError' ? 'request timed out' : (err && err.message) || 'unknown';
        return fail(`UNEXPECTED_ERROR: ${String(msg).slice(0, 200)}`);
    }
};
