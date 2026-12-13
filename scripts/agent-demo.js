// A tiny "AI agent" that submits work to Outcome Meter with an API key.
// Usage: OM_KEY=om_key_... node scripts/agent-demo.js https://your-app.onrender.com
// Round 1 submits a failing page (nothing is charged, the agent reads the fix hints).
// Round 2 submits the corrected page, which passes and is billed through Stripe.
const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const key = process.env.OM_KEY;
if (!key) { console.error('Set OM_KEY to an API key from the dashboard.'); process.exit(1); }
const submit = async (url) => {
  const r = await fetch(base + '/api/v1/outcomes', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ url, bill: true }) });
  return r.json();
};
(async () => {
  console.log('Agent: submitting draft page...');
  let r = await submit(base + '/sample-bad.html');
  console.log('  passed:', r.passed, '| billed:', r.billed);
  for (const f of (r.failed_checks || [])) console.log('  - ' + f.id + ': ' + f.fix);
  console.log('Agent: fixing the page and resubmitting...');
  r = await submit(base + '/sample-good.html');
  console.log('  passed:', r.passed, '| billed:', r.billed, '| price:', (r.price_cents / 100).toFixed(2));
  if (r.proof_url) console.log('  proof:', r.proof_url);
})().catch((e) => { console.error(e.message); process.exit(1); });
