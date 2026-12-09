// Local test harness: node test-local.js <dataTableName> <key>
// Credentials come from env GC_ID / GC_SECRET / GC_REGION (never committed).
const { handler } = require('./src/index.js');
(async () => {
  const ctx = { clientContext: { 'x-gc-id': process.env.GC_ID, 'x-gc-secret': process.env.GC_SECRET, 'x-gc-region': process.env.GC_REGION } };
  const out = await handler({ dataTableName: process.argv[2], key: process.argv[3] }, ctx);
  console.log(JSON.stringify(out, null, 2));
})();
