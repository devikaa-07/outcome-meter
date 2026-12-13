require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { db, reset } = require('./lib/db');
const { GOLD, labelItem, judge } = require('./lib/engine');
const sp = require('./lib/stripe');
const { verifyUrl, normalizeRules } = require('./lib/verify');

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
  return Math.max(0, n * c.price_cents - cr);
};
// Low balance alert: when a prepaid wallet can pay for fewer than 2 more deliverables, log one alert event until the next top-up.
function checkLowWallet(key) {
  const c = getCustomer(key);
  if (!c || !c.prepaid || c.low_alert) return;
  if (c.wallet_cents < 2 * c.price_cents) {
    db.prepare('UPDATE customers SET low_alert=1 WHERE key=?').run(key);
    db.prepare('INSERT OR IGNORE INTO events(id,type,summary,received_at) VALUES (?,?,?,?)')
      .run(`alert-${key}-${Date.now()}`, 'alert.wallet_low', `Low wallet alert for ${c.name}: ${usdc(c.wallet_cents)} left (${Math.floor(c.wallet_cents / c.price_cents)} deliverable(s) of work)`, new Date().toISOString());
  }
}
const usdc = (c) => '$' + (c / 100).toFixed(2);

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
    summary = `Invoice paid ${(o.amount_paid || 0) / 100} ${o.currency || ''}`;
  } else if (evt.type === 'invoice.payment_failed') {
    summary = 'Invoice payment failed. Customer must update card';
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
  if (isOperator(req) || currentUser(req) || cookies(req).om_guest === '1') return next();
  res.redirect('/signup.html');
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
app.post('/api/deliverable', async (req, res) => {
  try {
    const now = Date.now();
    while (verifyHits.length && now - verifyHits[0] > 60000) verifyHits.shift();
    if (verifyHits.length >= 20) return res.status(429).json({ error: 'Too many verifications this minute. Try again shortly.' });
    verifyHits.push(now);

    const c = getCustomer(req.body.customerKey);
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    const url = String(req.body.url || '').trim();
    if (!url) return res.status(400).json({ error: 'Enter the page URL to verify.' });
    const keyword = String(req.body.keyword || '').trim().slice(0, 80);
    if (c.prepaid && c.wallet_cents < c.price_cents) {
      return res.status(402).json({ error: `Wallet empty for ${c.name}. Work paused until they top up.` });
    }
    const spent = db.prepare('SELECT COALESCE(SUM(cost_cents),0) s FROM labels WHERE customer_key=?').get(c.key).s;
    if (spent + DELIVERY_COST_CENTS > c.cost_cap_cents) return res.status(402).json({ error: `Budget guard: cost cap reached for ${c.name}.` });
    if (c.spend_limit_cents > 0) {
      const billedNow = netBilled(c);
      if (billedNow + c.price_cents > c.spend_limit_cents) {
        return res.status(402).json({ error: `Spend limit reached for ${c.name}: ${usdc(billedNow)} of ${usdc(c.spend_limit_cents)} used. Raise the limit in "Agreed standard and spend limit" to continue.` });
      }
    }

    const rules = normalizeRules(c.rules ? JSON.parse(c.rules) : null);
    let r;
    try { r = await verifyUrl(url, keyword, rules); } catch (e) { return res.status(400).json({ error: e.message }); }

    // Free preview: run the checks and show the result without billing or logging anything.
    if (req.body.dryRun) return res.json({ dryRun: true, url: r.url, passed: r.passed, score: r.score, checks: r.checks, billed: false, price_cents: c.price_cents });

    const n = db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=?').get(c.key).n;
    const id = `${c.key}-${RUN_TAG}-d${n}`;
    let billed = 0;
    if (r.passed) {
      await sp.sendMeterEvent(c, id);
      if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents - ? WHERE key=?').run(c.price_cents, c.key);
      billed = 1;
    }
    db.prepare(`INSERT INTO labels(id,customer_key,batch_id,item_id,text,gold,label,verdict,cost_cents,billed,created_at,evidence,keyword,rules)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, c.key, 'deliverable', 0, r.url, 'all checks pass', `${r.score} checks`, r.passed ? 'pass' : 'fail', DELIVERY_COST_CENTS, billed,
        new Date().toISOString(), JSON.stringify(r.checks), keyword, JSON.stringify(rules));
    if (billed) checkLowWallet(c.key);
    let stripeProof = null;
    if (billed) {
      let upcoming = null;
      try { const inv = await sp.upcomingInvoice(getCustomer(c.key)); upcoming = inv.total_cents; } catch (e) { /* preview is best effort */ }
      stripeProof = { event_name: sp.EVENT_NAME, identifier: id, upcoming_total_cents: upcoming };
    }
    res.json({ id, url: r.url, passed: r.passed, score: r.score, checks: r.checks, billed: !!billed, stripe: stripeProof });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Customer disputes a delivered (billed) label -> credit grant, not a refund.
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
    const g = await sp.createCreditGrant(c, l, c.price_cents);
    db.prepare('UPDATE labels SET disputed=1 WHERE id=?').run(l.id);
    if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ? WHERE key=?').run(g.cents, c.key);
    db.prepare('INSERT INTO credit_grants(id,customer_key,label_id,cents,created_at) VALUES (?,?,?,?,?)')
      .run(g.id, c.key, l.id, g.cents, new Date().toISOString());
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
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(key, company, country, 10000, 1.0, 0.85, 150000, cid, email, token, hashPw(password));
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
      kind: l.batch_id === 'deliverable' ? 'Live page check' : 'Labelled item', at: l.created_at,
      checks: l.evidence ? JSON.parse(l.evidence) : null }));
    const verified = rows.filter((l) => l.billed).length;
    res.json({ customer: { key: c.key, name: c.name, country: c.country, price_cents: c.price_cents, prepaid: !!c.prepaid, wallet_cents: c.wallet_cents || 0 },
      items, verified, rejected: rows.filter((l) => l.verdict === 'fail').length,
      gross_cents: +(verified * c.price_cents).toFixed(2), credits_cents: credits, invoice, mode: sp.mode });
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
    db.prepare('UPDATE customers SET rules=?, spend_limit_cents=? WHERE key=?').run(JSON.stringify(rules), Math.round(limitUsd * 100), c.key);
    res.json({ ok: true, rules, spend_limit_cents: Math.round(limitUsd * 100) });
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
      const revenue = verified * c.price_cents - credits;
      let invoice = null;
      try { invoice = await sp.upcomingInvoice(c); } catch (e) { invoice = { error: e.message }; }
      out.push({ wallet_cents: +(c.wallet_cents || 0).toFixed(2), prepaid: !!c.prepaid,
        low_wallet: !!c.prepaid && c.wallet_cents < 2 * c.price_cents, spend_limit_cents: c.spend_limit_cents || 0, net_billed_cents: netBilled(c),
        rules: normalizeRules(c.rules ? JSON.parse(c.rules) : null), key: c.key, name: c.name, country: c.country, price_cents: c.price_cents, active: !!c.active,
        verified, rejected, cost_cents: +cost.toFixed(2), credits_cents: credits,
        revenue_cents: +revenue.toFixed(2), margin_cents: +(revenue - cost).toFixed(2),
        losing_money: revenue - cost < 0 && (verified + rejected) > 0, invoice });
    }
    const keys = customers.map((c) => c.key);
    const labels = keys.length
      ? db.prepare(`SELECT * FROM labels WHERE customer_key IN (${keys.map(() => '?').join(',')}) ORDER BY rowid DESC LIMIT 40`).all(...keys)
      : [];
    const events = db.prepare('SELECT * FROM events ORDER BY rowid DESC LIMIT 12').all();
    const u = currentUser(req);
    if (u) out.sort((a, b) => (b.key === u.key) - (a.key === u.key));
    res.json({ mode: sp.mode, operator: op, customers: out, labels, events, me: u ? { key: u.key, email: u.email, name: u.name } : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => console.log(`Outcome Meter on ${baseUrl} (Stripe mode: ${sp.mode})`));
