require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { db, reset } = require('./lib/db');
const { GOLD, labelItem, judge } = require('./lib/engine');
const sp = require('./lib/stripe');
const { verifyUrl, normalizeRules } = require('./lib/verify');

const MODE = process.env.APP_MODE;
const GATE = ['gate', 'citepay', 'assure'].includes(MODE); // second product from the same code: Spendgate, a spend firewall for AI agents
const app = express();
const PORT = process.env.PORT || 3000;
const baseUrl = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
const getCustomer = (key) => db.prepare('SELECT * FROM customers WHERE key=?').get(key);
let lastEvent = null;
// Demo-grade session: a random token in an httpOnly cookie. Log-in is by email only (no password).
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((x) => x.trim().split('='))
  .filter((a) => a[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const currentUser = (req) => { const t = cookies(req).om_token; return t ? db.prepare('SELECT * FROM customers WHERE token=?').get(t) : null; };
const setSession = (req, res, token) => res.cookie('om_token', token, { httpOnly: true, sameSite: 'lax',
  maxAge: 7 * 864e5, secure: req.headers['x-forwarded-proto'] === 'https' });
// Passwords: scrypt with a random salt. Operator (the person who deployed this) has one password from the OPERATOR_PASSWORD env var.
const hashPw = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex'); };
const checkPw = (pw, stored) => { if (!stored) return false; const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, salt, 32); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const opToken = () => process.env.OPERATOR_PASSWORD ? crypto.createHash('sha256').update('om-op:' + process.env.OPERATOR_PASSWORD).digest('hex') : null;
const isOperator = (req) => { const t = opToken(); return !!t && cookies(req).om_op === t; };
// Illustrative cost to deliver one SEO deliverable (AI plus human review time), used for the margin view.
const DELIVERY_COST_CENTS = 1500;
// Net billed amount so far (approved pages times price, minus credits).
const netBilled = (c) => {
  const n = db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=? AND billed=1').get(c.key).n;
  const cr = db.prepare('SELECT COALESCE(SUM(cents),0) s FROM credit_grants WHERE customer_key=?').get(c.key).s;
  return Math.max(0, Math.round(sp.grossFor(c, n)) - cr);
};
// Price of the next approved page (flat price, or the current volume tier).
const unitNow = (c) => sp.priceAt(c, db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=? AND billed=1').get(c.key).n);
// Low balance alert: when a prepaid wallet can pay for fewer than 2 more deliverables, log one alert event until the next top-up.
function checkLowWallet(key) {
  const c = getCustomer(key);
  if (!c || !c.prepaid || c.low_alert) return;
  if (c.wallet_cents < 2 * unitNow(c)) {
    db.prepare('UPDATE customers SET low_alert=1 WHERE key=?').run(key);
    db.prepare('INSERT OR IGNORE INTO events(id,type,summary,received_at) VALUES (?,?,?,?)')
      .run(`alert-${key}-${Date.now()}`, 'alert.wallet_low', `Low wallet alert for ${c.name}: ${usdc(c.wallet_cents)} left (${Math.floor(c.wallet_cents / unitNow(c))} deliverable(s) of work)`, new Date().toISOString());
  }
}
const usdc = (c) => '$' + (c / 100).toFixed(2);

// Which client does a payment event belong to? Real events carry the Stripe customer id; mock events carry the key.
const payCustomer = (o) => (o.customer_key && getCustomer(o.customer_key)) || (o.customer && db.prepare('SELECT * FROM customers WHERE stripe_customer_id=?').get(o.customer)) || null;

// ---- Webhook handling: verified, de-duplicated, and it changes what the app shows ----
function handleEvent(evt) {
  lastEvent = evt;
  const o = (evt.data && evt.data.object) || {};
  let summary = evt.type;
  let topup = null;
  if (evt.type === 'checkout.session.completed' && o.metadata && o.metadata.type === 'wallet_topup') {
    const cents = Number(o.metadata.amount_cents || o.amount_total || 0);
    topup = { key: o.metadata.customer_key, cents, session: o.id };
    summary = `Wallet topped up ${usdc(cents)} for ${topup.key}`;
  } else if (evt.type === 'checkout.session.completed') {
    const key = o.client_reference_id || (o.metadata && o.metadata.customer_key);
    if (key) {
      db.prepare('UPDATE customers SET active=1 WHERE key=?').run(key);
      const cu = getCustomer(key);
      if (cu && o.subscription && o.customer && o.customer === cu.stripe_customer_id) {
        db.prepare('UPDATE customers SET subscription_id=? WHERE key=?').run(o.subscription, key);
      }
      summary = `Subscription active for ${key}`;
    }
  } else if (evt.type === 'billing.credit_grant.created') {
    const amt = o.amount_cents || (o.amount && o.amount.monetary && o.amount.monetary.value);
    summary = `Credit grant ${o.id} created${amt ? ` (${amt}c)` : ''}`;
  } else if (evt.type === 'invoice.paid') {
    const pc = payCustomer(o);
    if (pc) db.prepare('UPDATE customers SET pay_failed=0 WHERE key=?').run(pc.key);
    summary = `Invoice paid ${(o.amount_paid || 0) / 100} ${o.currency || ''}${pc ? `. Billing resumed for ${pc.name}` : ''}`;
  } else if (evt.type === 'invoice.payment_failed') {
    const pc = payCustomer(o);
    if (pc) db.prepare('UPDATE customers SET pay_failed=1 WHERE key=?').run(pc.key);
    summary = `Invoice payment failed${pc ? `. Billing paused for ${pc.name} until the card is fixed` : '. Customer must update card'}`;
  }
  const r = db.prepare('INSERT OR IGNORE INTO events(id,type,summary,received_at) VALUES (?,?,?,?)')
    .run(evt.id, evt.type, summary, new Date().toISOString());
  const result = Number(r.changes) === 0 ? 'duplicate' : 'processed';
  // De-duplication matters most here: a replayed event must never add money to the wallet twice.
  if (result === 'processed' && topup && getCustomer(topup.key)) applyTopup(topup);
  return result;
}
function applyTopup({ key, cents, session }) {
  const c = getCustomer(key);
  db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ?, prepaid = 1, low_alert = 0 WHERE key=?').run(cents, key);
  sp.createTopupGrant(c, cents, session)
    .then((gid) => db.prepare('INSERT OR IGNORE INTO wallet_topups(id,customer_key,cents,grant_id,created_at) VALUES (?,?,?,?,?)')
      .run(session, key, cents, gid, new Date().toISOString()))
    .catch((e) => console.error('Top-up credit grant failed:', e.message));
}
sp.onEvent(handleEvent);
// Stripe rejects repeated meter event identifiers, so every app start (and reset) gets a fresh tag.
let RUN_TAG = Date.now().toString(36);

// Raw body is required to verify the Stripe signature, so this route comes before express.json().
app.post('/webhook', express.raw({ type: '*/*' }), (req, res) => {
  let evt;
  try { evt = sp.verifyWebhook(req.body, req.headers['stripe-signature']); }
  catch (e) { return res.status(400).send(`Webhook error: ${e.message}`); }
  res.json({ received: true, result: handleEvent(evt) });
});

app.use(express.json());
// Front door: the dashboard needs a login. Visitors land on the sign-up / log-in page.
// "Explore the demo workspace" sets a guest cookie and shows the seeded demo accounts only.
app.get('/guest', (req, res) => { res.cookie('om_guest', '1', { sameSite: 'lax', maxAge: 6 * 3600 * 1000 }); res.redirect('/'); });
app.get(['/', '/index.html'], (req, res, next) => {
  if (isOperator(req) || currentUser(req) || cookies(req).om_guest === '1') return GATE ? res.sendFile(path.join(__dirname, 'public', MODE === 'citepay' ? 'citepay.html' : MODE === 'assure' ? 'assure.html' : 'gate.html')) : next();
  res.redirect('/signup.html');
});
if (GATE) app.get('/signup.html', (req, res) => {
  const html = require('fs').readFileSync(path.join(__dirname, 'public', 'signup.html'), 'utf8')
    .replace(/Outcome Meter/g, MODE === 'citepay' ? 'Citepay' : MODE === 'assure' ? 'Assure' : 'Spendgate').replace('Pay only for AI work that passes your quality check.', MODE === 'citepay' ? 'Pay publishers every time an AI answer uses their work.' : MODE === 'assure' ? 'Pay-per-action cover for AI agents. Risky agents pay more, careful ones pay less.' : 'A spend firewall for AI agents. Budgets, loop detection and usage billing through Stripe.');
  res.type('html').send(html);
});
app.use(express.static(path.join(__dirname, 'public')));

// ---- Core loop: label -> QC judge -> meter only verified outcomes ----
app.post('/api/batch', async (req, res) => {
  try {
    const c = getCustomer(req.body.customerKey);
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    const size = Math.min(Math.max(parseInt(req.body.size) || 10, 1), 30);

    // Budget guard (a Stripe meter does not enforce limits, so the backend does).
    const spent = db.prepare('SELECT COALESCE(SUM(cost_cents),0) s FROM labels WHERE customer_key=?').get(c.key).s;
    if (spent + size * c.cost_mult * 0.8 > c.cost_cap_cents) {
      return res.status(402).json({ error: `Budget guard: AI cost cap of ${c.cost_cap_cents}c reached for ${c.name}. Batch not started.` });
    }

    // Prepaid wallet guard: the meter will happily record usage past the balance, so the backend stops work.
    if (c.prepaid && c.wallet_cents < c.price_cents) {
      return res.status(402).json({ error: `Wallet empty for ${c.name}. Work paused until they top up.` });
    }

    const runNo = db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=?').get(c.key).n;
    const batchId = sp.rid('batch');
    let passed = 0, failed = 0, metered = 0, stopped = false;
    for (let i = 0; i < size; i++) {
      if (c.prepaid) {
        const w = getCustomer(c.key).wallet_cents;
        if (w < c.price_cents) { stopped = true; break; }
      }
      const item = GOLD[(runNo + i) % GOLD.length];
      const { label, cost_cents } = labelItem(c, item, runNo + i);
      const verdict = judge(item, label);
      const id = `${c.key}-${RUN_TAG}-${runNo + i}`;
      let billed = 0;
      if (verdict === 'pass') {
        await sp.sendMeterEvent(c, id); // identifier = label id, so a retry can never bill twice
        if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents - ? WHERE key=?').run(c.price_cents, c.key);
        billed = 1; passed++; metered++;
      } else failed++;
      db.prepare(`INSERT INTO labels(id,customer_key,batch_id,item_id,text,gold,label,verdict,cost_cents,billed,created_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, c.key, batchId, item.id, item.text, item.gold, label, verdict, cost_cents, billed, new Date().toISOString());
    }
    res.json({ batchId, size, passed, failed, metered, stopped });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- Real verification: fetch a live client page, run hard checks, bill only if ALL pass ----
const verifyHits = [];
// Core of one deliverable: guards, live check, and (unless dryRun) the Stripe meter event and the stored receipt.
// Returns { code, body } so both the single and the batch endpoints share exactly the same rules.
async function runDeliverable(c, url, keyword, dryRun) {
  if (!url) return { code: 400, body: { error: 'Enter the page URL to verify.' } };
  const unit = unitNow(c);
  if (!dryRun && c.pay_failed) {
    return { code: 402, body: { error: `Billing is paused for ${c.name}: the last invoice payment failed. Update the card with "Manage billing". Free checks still work.` } };
  }
  if (c.prepaid && c.wallet_cents < unit) {
    return { code: 402, body: { error: `Wallet empty for ${c.name}. Work paused until they top up.` } };
  }
  const spent = db.prepare('SELECT COALESCE(SUM(cost_cents),0) s FROM labels WHERE customer_key=?').get(c.key).s;
  if (spent + DELIVERY_COST_CENTS > c.cost_cap_cents) return { code: 402, body: { error: `Budget guard: cost cap reached for ${c.name}.` } };
  if (c.spend_limit_cents > 0) {
    const billedNow = netBilled(c);
    if (billedNow + unit > c.spend_limit_cents) {
      return { code: 402, body: { error: `Spend limit reached for ${c.name}: ${usdc(billedNow)} of ${usdc(c.spend_limit_cents)} used. Raise the limit in "Agreed standard and spend limit" to continue.` } };
    }
  }
  const rules = normalizeRules(c.rules ? JSON.parse(c.rules) : null);
  let r;
  try { r = await verifyUrl(url, keyword, rules); } catch (e) { return { code: 400, body: { error: e.message } }; }

  // Free preview: run the checks and show the result without billing or logging anything.
  if (dryRun) return { code: 200, body: { dryRun: true, url: r.url, passed: r.passed, score: r.score, checks: r.checks, billed: false, price_cents: unit } };

  const n = db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=?').get(c.key).n;
  const id = `${c.key}-${RUN_TAG}-d${n}`;
  let billed = 0;
  if (r.passed) {
    await sp.sendMeterEvent(c, id);
    if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents - ? WHERE key=?').run(unit, c.key);
    billed = 1;
  }
  const at = new Date().toISOString();
  // Receipt: the exact evidence record is stored with its SHA-256 fingerprint, under an unguessable proof link.
  const proofPayload = JSON.stringify({ id, url: r.url, checkedAt: at, rules, checks: r.checks });
  const proofHash = crypto.createHash('sha256').update(proofPayload).digest('hex');
  const proofToken = crypto.randomBytes(9).toString('hex');
  db.prepare(`INSERT INTO labels(id,customer_key,batch_id,item_id,text,gold,label,verdict,cost_cents,billed,created_at,evidence,keyword,rules,proof_token,proof_hash,proof_payload)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, c.key, 'deliverable', 0, r.url, 'all checks pass', `${r.score} checks`, r.passed ? 'pass' : 'fail', DELIVERY_COST_CENTS, billed,
      at, JSON.stringify(r.checks), keyword, JSON.stringify(rules), proofToken, proofHash, proofPayload);
  if (billed) checkLowWallet(c.key);
  let stripeProof = null;
  if (billed) {
    let upcoming = null;
    try { const inv = await sp.upcomingInvoice(getCustomer(c.key)); upcoming = inv.total_cents; } catch (e) { /* preview is best effort */ }
    stripeProof = { event_name: sp.EVENT_NAME, identifier: id, upcoming_total_cents: upcoming };
  }
  return { code: 200, body: { id, url: r.url, passed: r.passed, score: r.score, checks: r.checks, billed: !!billed, stripe: stripeProof, proof: billed ? `/proof.html?t=${proofToken}` : null } };
}
const hitLimit = (n = 1) => {
  const now = Date.now();
  while (verifyHits.length && now - verifyHits[0] > 60000) verifyHits.shift();
  if (verifyHits.length + n > 20) return true;
  for (let i = 0; i < n; i++) verifyHits.push(now);
  return false;
};

app.post('/api/deliverable', async (req, res) => {
  try {
    if (hitLimit()) return res.status(429).json({ error: 'Too many verifications this minute. Try again shortly.' });
    const c = getCustomer(req.body.customerKey);
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    if (!canManage(c, req)) return res.status(403).json({ error: 'Log in as this client to check or bill pages.' });
    const out = await runDeliverable(c, String(req.body.url || '').trim(), String(req.body.keyword || '').trim().slice(0, 80), !!req.body.dryRun);
    res.status(out.code).json(out.body);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- Agent API: an AI agent submits finished work with a Bearer key and is billed only if it passes ----
const keyHash = (k) => crypto.createHash('sha256').update('om-key:' + k).digest('hex');
app.post('/api/apikey', (req, res) => {
  const c = getCustomer(String(req.body.customerKey || ''));
  if (!c) return res.status(404).json({ error: 'Unknown customer' });
  if (!canManage(c, req)) return res.status(403).json({ error: 'Log in as this client to create an API key.' });
  const key = 'om_key_' + crypto.randomBytes(18).toString('hex');
  db.prepare('UPDATE customers SET api_key_hash=? WHERE key=?').run(keyHash(key), c.key); // only the hash is stored
  res.json({ apiKey: key, note: 'Shown once. Creating a new key replaces the old one.' });
});
function agentAuth(req, res, next) {
  const m = /^Bearer\s+(om_key_[0-9a-f]{36})$/.exec(req.headers.authorization || '');
  const c = m && db.prepare('SELECT * FROM customers WHERE api_key_hash=?').get(keyHash(m[1]));
  if (!c) return res.status(401).json({ error: 'Missing or invalid API key. Send Authorization: Bearer <key>.' });
  req.agentCustomer = c; next();
}
// One call: check the page and, with bill:true, bill it if every agreed check passes.
// Failed checks come back with a fix instruction so the agent can repair the page and resubmit.
app.post('/api/v1/outcomes', agentAuth, async (req, res) => {
  try {
    if (hitLimit()) return res.status(429).json({ error: 'Too many verifications this minute. Try again shortly.' });
    const c = req.agentCustomer;
    const priceNow = unitNow(c);
    const out = await runDeliverable(c, String(req.body.url || '').trim(), String(req.body.keyword || '').trim().slice(0, 80), req.body.bill !== true);
    const b = out.body;
    if (out.code !== 200) return res.status(out.code).json(b);
    res.json({ url: b.url, passed: b.passed, billed: !!b.billed, price_cents: priceNow, proof_url: b.proof ? baseUrl + b.proof : null,
      failed_checks: (b.checks || []).filter((x) => !x.pass).map((x) => ({ id: x.id, found: x.evidence, fix: x.fix })),
      next: b.passed ? (b.billed ? 'Billed. Share proof_url as evidence.' : 'Passes. Resubmit with "bill": true to be billed.') : 'Fix the failed checks, then resubmit. Nothing is billed for a failing page.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Several pages at once. dryRun checks them all for free; otherwise each page is re-checked and billed one by one,
// stopping if the wallet or spend limit runs out.
app.post('/api/deliverables', async (req, res) => {
  try {
    const c = getCustomer(req.body.customerKey);
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    if (!canManage(c, req)) return res.status(403).json({ error: 'Log in as this client to check or bill pages.' });
    const urls = [...new Set((Array.isArray(req.body.urls) ? req.body.urls : []).map((u) => String(u).trim()).filter(Boolean))];
    if (!urls.length) return res.status(400).json({ error: 'Enter at least one page URL.' });
    if (urls.length > 10) return res.status(400).json({ error: 'Up to 10 pages at a time.' });
    if (hitLimit(urls.length)) return res.status(429).json({ error: 'Too many verifications this minute. Try again shortly.' });
    const keyword = String(req.body.keyword || '').trim().slice(0, 80);
    const dryRun = !!req.body.dryRun;
    const results = []; let stopped = null;
    for (const url of urls) {
      if (stopped) { results.push({ url, skipped: true, error: stopped }); continue; }
      const out = await runDeliverable(getCustomer(c.key), url, keyword, dryRun);
      if (out.code === 402) { stopped = out.body.error; results.push({ url, skipped: true, error: stopped }); continue; }
      results.push(out.code === 200 ? { url, ...out.body } : { url, error: out.body.error });
    }
    const passed = results.filter((x) => x.passed);
    const n0 = db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=? AND billed=1').get(c.key).n;
    const total_cents = sp.grossFor(c, n0 + passed.length) - sp.grossFor(c, n0);
    res.json({ dryRun, price_cents: unitNow(c), total_cents, results, passed: passed.length, billed: results.filter((x) => x.billed).length, stopped });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Customer disputes a delivered (billed) label -> credit grant, not a refund.
// One credit for one billed page: Stripe credit grant, wallet refund, ledger row. Used by disputes and by the watchdog.
async function applyCredit(l, c, reason) {
  const idx = Math.max(0, db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=? AND billed=1 AND rowid<=(SELECT rowid FROM labels WHERE id=?)').get(c.key, l.id).n - 1);
  const g = await sp.createCreditGrant(c, l, sp.priceAt(c, idx));
  db.prepare('UPDATE labels SET disputed=1, credit_reason=? WHERE id=?').run(reason, l.id);
  if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ? WHERE key=?').run(g.cents, c.key);
  db.prepare('INSERT INTO credit_grants(id,customer_key,label_id,cents,created_at) VALUES (?,?,?,?,?)')
    .run(g.id, c.key, l.id, g.cents, new Date().toISOString());
  return g;
}
const logEvent = (id, type, summary) => db.prepare('INSERT OR IGNORE INTO events(id,type,summary,received_at) VALUES (?,?,?,?)').run(id, type, summary, new Date().toISOString());

// ---- Watchdog: re-checks billed pages during the guarantee window, with a fix window before any automatic credit ----
let watchBusy = false;
async function watchTick() {
  if (watchBusy) return; watchBusy = true;
  try {
    const rows = db.prepare(`SELECT l.* FROM labels l JOIN customers c ON c.key = l.customer_key
      WHERE l.billed=1 AND l.disputed=0 AND l.batch_id='deliverable' AND c.guarantee_days > 0
      AND l.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || c.guarantee_days || ' days')
      AND (l.watch_checked_at IS NULL OR l.watch_checked_at <= datetime('now', '-' || c.watch_every_min || ' minutes'))
      ORDER BY COALESCE(l.watch_checked_at, '') LIMIT 10`).all();
    for (const l of rows) {
      const c = getCustomer(l.customer_key);
      let r;
      try { r = await verifyUrl(l.text, l.keyword || '', l.rules ? JSON.parse(l.rules) : null); }
      catch (e) { db.prepare("UPDATE labels SET watch_checked_at=datetime('now') WHERE id=?").run(l.id); continue; } // unreachable is not proof of a broken page
      db.prepare("UPDATE labels SET watch_checked_at=datetime('now') WHERE id=?").run(l.id);
      const failed = r.checks.filter((x) => !x.pass);
      if (!failed.length) {
        if (l.first_fail_at) { db.prepare('UPDATE labels SET first_fail_at=NULL WHERE id=?').run(l.id); logEvent(`watch-ok-${l.id}-${Date.now()}`, 'watchdog.recovered', `Page fixed in time, no credit: ${l.text}`); }
        continue;
      }
      if (!l.first_fail_at) {
        db.prepare("UPDATE labels SET first_fail_at=? WHERE id=?").run(new Date().toISOString(), l.id);
        logEvent(`watch-fail-${l.id}-${Date.now()}`, 'watchdog.page_failing', `Billed page now fails ${failed.length} check(s): ${l.text}. Credit in ${c.fix_minutes} min unless fixed.`);
        continue;
      }
      if (Date.now() - new Date(l.first_fail_at).getTime() >= c.fix_minutes * 60000) {
        try {
          const g = await applyCredit(l, c, `Watchdog: still failing ${failed.length} check(s) after the ${c.fix_minutes} minute fix window`);
          db.prepare('UPDATE labels SET evidence=? WHERE id=?').run(JSON.stringify(r.checks), l.id);
          logEvent(`watch-credit-${l.id}`, 'watchdog.auto_credit', `Automatic credit ${usdc(g.cents)} for ${c.name}: ${l.text} was not fixed in ${c.fix_minutes} min`);
        } catch (e) { console.error('Watchdog credit failed:', e.message); }
      }
    }
  } catch (e) { console.error('Watchdog error:', e.message); } finally { watchBusy = false; }
}
setInterval(watchTick, 20000).unref();
app.post('/api/watch-now', (req, res) => { if (!isOperator(req) && cookies(req).om_guest !== '1') return res.status(403).json({ error: 'Not allowed.' }); watchTick().then(() => res.json({ ok: true })); });

// Demo page that can be switched between a passing and a broken state, to show the watchdog live.
let demoBroken = false;
app.get('/demo-page', (req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(demoBroken
    ? '<!doctype html><html><head><title>Wallets</title><meta name="robots" content="noindex"></head><body><h1>Wallets</h1><h1>Oops</h1><img src="x.gif"></body></html>'
    : `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Handmade Leather Wallets for Men | Acme Goods</title>
<meta name="description" content="Shop handmade leather wallets for men. Full grain leather, lifetime warranty, free returns and fast worldwide shipping from our studio.">
<link rel="canonical" href="${baseUrl}/demo-page"><meta name="robots" content="index,follow">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"CollectionPage","name":"Handmade Leather Wallets for Men"}</script></head>
<body style="font-family:sans-serif;max-width:640px;margin:40px auto"><h1>Handmade leather wallets for men</h1><p>Demo client page for the watchdog.</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Brown leather bifold wallet"></body></html>`);
});
app.post('/api/demo/flip', (req, res) => {
  if (!isOperator(req) && cookies(req).om_guest !== '1' && !currentUser(req)) return res.status(403).json({ error: 'Not allowed.' });
  demoBroken = !!(req.body || {}).broken; res.json({ broken: demoBroken });
});
app.get('/api/demo/state', (req, res) => res.json({ broken: demoBroken, url: `${baseUrl}/demo-page` }));

app.post('/api/dispute', async (req, res) => {
  try {
    const l = db.prepare('SELECT * FROM labels WHERE id=?').get(req.body.labelId);
    if (!l) return res.status(404).json({ error: 'Unknown label' });
    if (!l.billed) return res.status(400).json({ error: 'This label was never billed' });
    if (l.disputed) return res.status(400).json({ error: 'Already disputed and credited' });
    const c = getCustomer(l.customer_key);
    // Trust mechanism: a disputed deliverable is re-checked against the live page. If it still
    // passes every agreed check, the dispute is rejected with proof. If it now fails, credit is automatic.
    let reason = null;
    if (l.batch_id === 'deliverable') {
      try {
        const r = await verifyUrl(l.text, l.keyword || '', l.rules ? JSON.parse(l.rules) : (c.rules ? JSON.parse(c.rules) : null));
        if (r.passed) {
          return res.status(409).json({ error: `Dispute rejected: re-checked just now and the page still passes all ${r.checks.length} agreed checks.`, checks: r.checks });
        }
        reason = `Re-check failed ${r.checks.filter((x) => !x.pass).length} of ${r.checks.length} checks`;
        db.prepare('UPDATE labels SET evidence=? WHERE id=?').run(JSON.stringify(r.checks), l.id);
      } catch (e) { reason = `Page could not be re-checked (${e.message})`; }
    }
    const g = await applyCredit(l, c, reason || 'Disputed by the client');
    res.json({ creditGrant: g.id, cents: g.cents, reason });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/checkout', async (req, res) => {
  try { res.json({ url: await sp.createCheckout(getCustomer(req.body.customerKey), baseUrl) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- Sign-up flow: company details -> Stripe customer -> Checkout subscription -> own workspace ----
const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'client';
app.post('/api/signup', async (req, res) => {
  try {
    const b = req.body || {};
    const company = String(b.company || '').trim(), email = String(b.email || '').trim().toLowerCase();
    const country = String(b.country || '').trim().toUpperCase();
    const password = String(b.password || '');
    if (password.length < 8) return res.status(400).json({ error: 'Choose a password of at least 8 characters.' });
    const line1 = String(b.line1 || '').trim(), city = String(b.city || '').trim(), postal = String(b.postal || '').trim();
    if (company.length < 2 || company.length > 60) return res.status(400).json({ error: 'Enter your company name.' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid work email.' });
    if (!/^[A-Z]{2}$/.test(country) || !line1 || !city || !postal) return res.status(400).json({ error: 'Enter your full billing address.' });
    if (db.prepare('SELECT 1 FROM customers WHERE email=?').get(email)) return res.status(409).json({ error: 'That email is already registered. Use Log in instead.' });
    const cid = await sp.createCustomer({ name: company, email, address: { line1, city, postal_code: postal, country } });
    const key = `${slug(company)}-${crypto.randomBytes(2).toString('hex')}`;
    const token = crypto.randomBytes(24).toString('hex');
    db.prepare(`INSERT INTO customers(key,name,country,price_cents,cost_mult,accuracy,cost_cap_cents,stripe_customer_id,email,token,pw_hash)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(key, company, country, GATE ? 1 : 10000, 1.0, 0.85, 150000, cid, email, token, hashPw(password));
    const cur = sp.currencyFor(country); // stays 'usd' unless ENABLE_CURRENCIES=1 and the country has a configured price
    if (cur !== 'usd') db.prepare('UPDATE customers SET currency=?, price_cents=? WHERE key=?').run(cur, sp.features.currencies[cur], key);
    setSession(req, res, token);
    res.json({ url: await sp.createSignupCheckout(getCustomer(key), baseUrl) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/login', (req, res) => {
  const b = req.body || {};
  const c = db.prepare('SELECT * FROM customers WHERE email=?').get(String(b.email || '').trim().toLowerCase());
  if (!c || !checkPw(String(b.password || ''), c.pw_hash)) return res.status(401).json({ error: 'Wrong email or password.' });
  if (!c.token) { c.token = crypto.randomBytes(24).toString('hex'); db.prepare('UPDATE customers SET token=? WHERE key=?').run(c.token, c.key); }
  setSession(req, res, c.token);
  res.json({ ok: true });
});
// Operator (deployer) quick login: one password from the OPERATOR_PASSWORD env var; sees every workspace.
app.post('/api/operator-login', (req, res) => {
  const t = opToken();
  if (!t) return res.status(503).json({ error: 'Operator login is not set up. Add OPERATOR_PASSWORD to the environment.' });
  const given = crypto.createHash('sha256').update('om-op:' + String((req.body || {}).password || '')).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(given), Buffer.from(t))) return res.status(401).json({ error: 'Wrong operator password.' });
  res.cookie('om_op', t, { httpOnly: true, sameSite: 'lax', maxAge: 12 * 3600 * 1000, secure: req.headers['x-forwarded-proto'] === 'https' });
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.clearCookie('om_token'); res.clearCookie('om_op'); res.clearCookie('om_guest'); res.json({ ok: true }); });

// Object ids (no secrets) for the "How Stripe is used" page. Any signed-in person, guest or operator can read it.
app.get('/api/stripe-map', (req, res) => {
  if (!(isOperator(req) || currentUser(req) || cookies(req).om_guest === '1')) return res.status(401).json({ error: 'Open the demo first.' });
  const ids = sp.ids || null;
  res.json({ mode: sp.mode, meterId: ids && ids.meterId, meterEvent: ids && ids.meterEvent, testClockId: ids && ids.testClockId,
    prices: ids ? ids.customers.map((c) => c.priceId) : [], features: { tax: sp.features.tax, tiers: !!sp.features.tiers, currencies: sp.features.currencies ? Object.keys(sp.features.currencies) : null } });
});

// Which optional features are switched on, and any Stripe refusals that made one fall back (operator only).
app.get('/api/features', (req, res) => {
  if (!isOperator(req) && sp.mode !== 'mock') return res.status(403).json({ error: 'Operator only.' });
  res.json({ tax: sp.features.tax, tiers: sp.features.tiers, currencies: sp.features.currencies, fallbacks: sp.featureErrors });
});

// ---- Client-facing statement: every billed item with its evidence, credits, and the live Stripe preview ----
app.get('/api/statement', async (req, res) => {
  try {
    const c = getCustomer(String(req.query.customerKey || ''));
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    const u = currentUser(req);
    if (c.token && !isOperator(req) && (!u || u.key !== c.key)) return res.status(403).json({ error: 'Log in to view this statement.' });
    const rows = db.prepare('SELECT * FROM labels WHERE customer_key=? ORDER BY rowid DESC').all(c.key);
    const credits = db.prepare('SELECT COALESCE(SUM(cents),0) s FROM credit_grants WHERE customer_key=?').get(c.key).s;
    let invoice = null;
    try { invoice = await sp.upcomingInvoice(c); } catch (e) { invoice = { error: e.message }; }
    const items = rows.map((l) => ({ id: l.id, what: l.text, result: l.label, verdict: l.verdict, billed: !!l.billed, disputed: !!l.disputed,
      kind: l.batch_id === 'deliverable' ? 'Live page check' : 'Labelled item', at: l.created_at, proof: l.proof_token ? `/proof.html?t=${l.proof_token}` : null,
      checks: l.evidence ? JSON.parse(l.evidence) : null }));
    const verified = rows.filter((l) => l.billed).length;
    const stripe_invoices = await sp.listInvoices(c);
    res.json({ stripe_invoices, tiered: !!sp.features.tiers, customer: { key: c.key, name: c.name, country: c.country, cur: c.currency || 'usd', price_cents: unitNow(c), prepaid: !!c.prepaid, wallet_cents: c.wallet_cents || 0 },
      items, verified, rejected: rows.filter((l) => l.verdict === 'fail').length,
      gross_cents: +sp.grossFor(c, verified).toFixed(2), credits_cents: credits, invoice, mode: sp.mode });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Who may change a workspace: its own client, the operator, or (for the two shared demo accounts) a guest.
const canManage = (c, req) => isOperator(req) || (currentUser(req) && currentUser(req).key === c.key) || (!c.token && cookies(req).om_guest === '1');

// The client's agreed standard (check rules) and optional spend limit.
app.post('/api/rules', (req, res) => {
  try {
    const c = getCustomer(String((req.body || {}).customerKey || ''));
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    if (!canManage(c, req)) return res.status(403).json({ error: 'You can only change your own standard.' });
    const rules = normalizeRules((req.body || {}).rules);
    const limitUsd = Number((req.body || {}).spendLimitUsd || 0);
    if (!Number.isFinite(limitUsd) || limitUsd < 0 || limitUsd > 100000) return res.status(400).json({ error: 'Spend limit must be between $0 and $100,000 (0 means no limit).' });
    const clampInt = (v, d, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
    const b = req.body || {};
    const gDays = clampInt(b.guaranteeDays, c.guarantee_days || 0, 0, 365), fixMin = clampInt(b.fixMinutes, c.fix_minutes || 1440, 1, 10080), every = clampInt(b.watchEveryMin, c.watch_every_min || 60, 1, 1440);
    db.prepare('UPDATE customers SET rules=?, spend_limit_cents=?, guarantee_days=?, fix_minutes=?, watch_every_min=? WHERE key=?')
      .run(JSON.stringify(rules), Math.round(limitUsd * 100), gDays, fixMin, every, c.key);
    res.json({ ok: true, rules, spend_limit_cents: Math.round(limitUsd * 100), guarantee_days: gDays, fix_minutes: fixMin, watch_every_min: every });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Stripe billing portal: the client manages cards and sees invoices on a Stripe-hosted page.
app.post('/api/portal', async (req, res) => {
  try {
    const c = getCustomer(String((req.body || {}).customerKey || ''));
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    if (!canManage(c, req)) return res.status(403).json({ error: 'You can only open your own billing page.' });
    res.json({ url: await sp.createPortalSession(c, baseUrl) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Public receipt for one billed page. The link is unguessable; it exposes only that page's evidence, never account data.
app.get('/api/proof/:token', (req, res) => {
  const l = db.prepare('SELECT * FROM labels WHERE proof_token=?').get(String(req.params.token || ''));
  if (!l || !l.proof_payload) return res.status(404).json({ error: 'Proof not found.' });
  const c = getCustomer(l.customer_key);
  res.json({ client: c ? c.name : '', cur: c ? (c.currency || 'usd') : 'usd', tiered: !!sp.features.tiers, price_cents: c ? c.price_cents : 0, url: l.text, checkedAt: l.created_at, billed: !!l.billed, disputed: !!l.disputed,
    meterEventId: l.billed ? l.id : null, eventName: sp.EVENT_NAME, payload: l.proof_payload, hash: l.proof_hash, checks: JSON.parse(l.evidence || '[]') });
});
// Anyone with the link can re-run the checks live against the stored rules. This never bills or changes anything.
app.post('/api/proof/:token/recheck', async (req, res) => {
  try {
    const l = db.prepare('SELECT * FROM labels WHERE proof_token=?').get(String(req.params.token || ''));
    if (!l) return res.status(404).json({ error: 'Proof not found.' });
    const now = Date.now();
    while (verifyHits.length && now - verifyHits[0] > 60000) verifyHits.shift();
    if (verifyHits.length >= 20) return res.status(429).json({ error: 'Too many checks this minute. Try again shortly.' });
    verifyHits.push(now);
    const r = await verifyUrl(l.text, l.keyword || '', l.rules ? JSON.parse(l.rules) : null);
    res.json({ checkedAt: new Date().toISOString(), passed: r.passed, score: r.score, checks: r.checks });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/topup', async (req, res) => {
  try {
    const c = getCustomer(req.body.customerKey);
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    const cents = Math.round(Number(req.body.cents));
    if (!(cents >= 50 && cents <= 50000)) return res.status(400).json({ error: 'Top-up must be between $0.50 and $500 (Stripe minimum charge is $0.50).' });
    res.json({ url: await sp.createTopupCheckout(c, cents, baseUrl) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/mock-topup', (req, res) => {
  if (sp.mode !== 'mock') return res.status(404).end();
  handleEvent({ id: sp.rid('evt'), type: 'checkout.session.completed',
    data: { object: { id: sp.rid('cs'), metadata: { type: 'wallet_topup', customer_key: req.query.key, amount_cents: req.query.cents } } } });
  res.redirect('/?topup=' + req.query.key);
});

app.get('/api/mock-payfail', (req, res) => {
  if (sp.mode !== 'mock') return res.status(404).end();
  handleEvent({ id: sp.rid('evt'), type: req.query.ok ? 'invoice.paid' : 'invoice.payment_failed', data: { object: { customer_key: String(req.query.key || ''), amount_paid: 0, currency: 'usd' } } });
  res.json({ ok: true });
});
app.get('/api/mock-checkout', (req, res) => {
  if (sp.mode !== 'mock') return res.status(404).end();
  handleEvent({ id: sp.rid('evt'), type: 'checkout.session.completed',
    data: { object: { client_reference_id: req.query.key } } });
  res.redirect(req.query.welcome ? '/?welcome=1' : '/?paid=' + req.query.key);
});

app.post('/api/replay-last-event', (req, res) => {
  if (!lastEvent) return res.status(400).json({ error: 'No event yet' });
  res.json({ result: handleEvent(lastEvent) }); // same event id again -> "duplicate"
});

app.post('/api/reset', (req, res) => {
  // Wipes every workspace, so only the operator (or the offline mock) may do it.
  if (sp.mode !== 'mock' && !isOperator(req)) return res.status(403).json({ error: 'Only the operator can reset the demo.' });
  reset(); lastEvent = null; RUN_TAG = Date.now().toString(36); res.json({ ok: true }); });

app.get('/api/state', async (req, res) => {
  try {
    const u0 = currentUser(req);
    const allCustomers = db.prepare('SELECT * FROM customers').all();
    // A signed-in client sees only their own workspace. Visitors see only the demo accounts, never other clients.
    const op = isOperator(req);
    const customers = op ? allCustomers : (u0 ? allCustomers.filter((c) => c.key === u0.key) : allCustomers.filter((c) => !c.token));
    const out = [];
    for (const c of customers) {
      const verified = db.prepare("SELECT COUNT(*) n FROM labels WHERE customer_key=? AND billed=1").get(c.key).n;
      const rejected = db.prepare("SELECT COUNT(*) n FROM labels WHERE customer_key=? AND verdict='fail'").get(c.key).n;
      const cost = db.prepare('SELECT COALESCE(SUM(cost_cents),0) s FROM labels WHERE customer_key=?').get(c.key).s;
      const credits = db.prepare('SELECT COALESCE(SUM(cents),0) s FROM credit_grants WHERE customer_key=?').get(c.key).s;
      const revenue = sp.grossFor(c, verified) - credits;
      let invoice = null;
      try { invoice = await sp.upcomingInvoice(c); } catch (e) { invoice = { error: e.message }; }
      out.push({ wallet_cents: +(c.wallet_cents || 0).toFixed(2), prepaid: !!c.prepaid,
        low_wallet: !!c.prepaid && c.wallet_cents < 2 * unitNow(c), pay_failed: !!c.pay_failed, cur: c.currency || 'usd', spend_limit_cents: c.spend_limit_cents || 0, net_billed_cents: netBilled(c), guarantee_days: c.guarantee_days || 0, fix_minutes: c.fix_minutes || 1440, watch_every_min: c.watch_every_min || 60,
        rules: normalizeRules(c.rules ? JSON.parse(c.rules) : null), key: c.key, name: c.name, country: c.country, price_cents: unitNow(c), active: !!c.active,
        verified, rejected, cost_cents: +cost.toFixed(2), credits_cents: credits,
        revenue_cents: +revenue.toFixed(2), margin_cents: +(revenue - cost).toFixed(2),
        losing_money: revenue - cost < 0 && (verified + rejected) > 0, invoice });
    }
    const keys = customers.map((c) => c.key);
    const labels = keys.length
      ? db.prepare(`SELECT * FROM labels WHERE customer_key IN (${keys.map(() => '?').join(',')}) ORDER BY rowid DESC LIMIT 40`).all(...keys).map(({ proof_payload, ...rest }) => rest)
      : [];
    const events = db.prepare('SELECT * FROM events ORDER BY rowid DESC LIMIT 12').all();
    const u = currentUser(req);
    if (u) out.sort((a, b) => (b.key === u.key) - (a.key === u.key));
    res.json({ mode: sp.mode, features: { tax: sp.features.tax, tiers: sp.features.tiers, currencies: sp.features.currencies ? Object.keys(sp.features.currencies) : null }, operator: op, customers: out, labels, events, me: u ? { key: u.key, email: u.email, name: u.name } : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

if (GATE) {
  db.prepare('UPDATE customers SET price_cents=1').run(); // one metered unit = one cent of agent spend
  require('./lib/citepay')(app, { db, sp, getCustomer, canManage, cookies, isOperator, currentUser, keyHash });
  require('./lib/assure')(app, { db, sp, getCustomer, canManage, cookies, isOperator, currentUser, logEvent: (id, t, s) => logEvent(id, t, s) });
  require('./lib/gate')(app, { db, sp, getCustomer, canManage, cookies, isOperator, currentUser, logEvent: (id, t, s) => logEvent(id, t, s) });
}
app.listen(PORT, () => console.log(`${MODE === 'citepay' ? 'Citepay' : MODE === 'assure' ? 'Assure' : GATE ? 'Spendgate' : 'Outcome Meter'} on ${baseUrl} (Stripe mode: ${sp.mode})`));
