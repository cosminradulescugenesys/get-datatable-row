// Stubbed-fetch tests for Retry-After behaviour: node test-retry.js
const assert = require('assert');
const { handler } = require('./src/index.js');
const ctx = { clientContext: { 'x-gc-id': 'id', 'x-gc-secret': 's', 'x-gc-region': 'eu-central-1' } };
const resp = (status, body, headers = {}) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers });
function stub(script) { let i = 0; const calls = []; global.fetch = async (url) => { calls.push(url); return script[i++](url); }; return calls; }
(async () => {
  // 1. first lookup 429 + Retry-After:1 -> retried once -> success
  let calls = stub([
    () => resp(200, { access_token: 't', expires_in: 3600 }),
    () => resp(429, { message: 'slow down' }, { 'Retry-After': '1' }),
    () => resp(200, { entities: [{ id: 'abc', name: 'T' }] }),
    () => resp(200, { key: 'k', v: 1 })
  ]);
  const t0 = Date.now();
  let out = await handler({ dataTableName: 'T', key: 'k' }, ctx);
  assert.strictEqual(out.status, 'SUCCESS'); assert.strictEqual(calls.length, 4); assert(Date.now() - t0 >= 950);
  // 2. failure without Retry-After -> no retry
  global.fetch = undefined;
  calls = stub([() => resp(200, { access_token: 't2', expires_in: 3600 }), () => resp(500, { message: 'boom' })]);
  // token cached from previous test -> first call is the lookup
  calls = stub([() => resp(500, { message: 'boom' })]);
  out = await handler({ dataTableName: 'T', key: 'k' }, ctx);
  assert(out.status === 'API_ERROR', out.status); assert.strictEqual(calls.length, 1);
  // 3. Retry-After too long for budget -> no wait, RATE_LIMITED
  calls = stub([() => resp(429, {}, { 'Retry-After': '60' })]);
  out = await handler({ dataTableName: 'T', key: 'k' }, ctx);
  assert(out.status === 'RATE_LIMITED', out.status); assert.strictEqual(calls.length, 1);
  // 4. retry also fails -> only ONE retry
  calls = stub([() => resp(503, {}, { 'Retry-After': '0' }), () => resp(503, {}, { 'Retry-After': '0' }), () => resp(200, {})]);
  out = await handler({ dataTableName: 'T', key: 'k' }, ctx);
  assert(out.status === 'API_ERROR', out.status); assert.strictEqual(calls.length, 2);
  // 5. token cached across invocations: no token request when a valid token is cached
  calls = stub([() => resp(200, { entities: [{ id: 'abc', name: 'T' }] }), () => resp(200, { a: 1 }), () => resp(200, { entities: [{ id: 'abc', name: 'T' }] }), () => resp(200, { a: 1 })]);
  await handler({ dataTableName: 'T', key: 'k' }, ctx); await handler({ dataTableName: 'T', key: 'k' }, ctx);
  assert(!calls.some((u) => u.includes('/oauth/token')), 'token should be cached');
  // 6. fresh container: exactly one token request for several executions
  const fresh = { clientContext: { 'x-gc-id': 'other', 'x-gc-secret': 's', 'x-gc-region': 'eu-central-1' } };
  calls = stub([() => resp(200, { access_token: 'tt', expires_in: 3600 }), () => resp(200, { entities: [{ id: 'abc', name: 'T' }] }), () => resp(200, { a: 1 }), () => resp(200, { entities: [{ id: 'abc', name: 'T' }] }), () => resp(200, { a: 1 })]);
  await handler({ dataTableName: 'T', key: 'k' }, fresh); await handler({ dataTableName: 'T', key: 'k' }, fresh);
  assert.strictEqual(calls.filter((u) => u.includes('/oauth/token')).length, 1);
  console.log('all retry tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
