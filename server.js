require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { db, reset } = require('./lib/db');
const { GOLD, labelItem, judge } = require('./lib/engine');
const sp = require('./lib/stripe');
const { verifyUrl } = require('./lib/verify');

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
  db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ?, prepaid = 1 WHERE key=?').run(cents, key);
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
    if (spent + 0.5 > c.cost_cap_cents) return res.status(402).json({ error: `Budget guard: cost cap reached for ${c.name}.` });

    let r;
    try { r = await verifyUrl(url, keyword); } catch (e) { return res.status(400).json({ error: e.message }); }

    const n = db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=?').get(c.key).n;
    const id = `${c.key}-${RUN_TAG}-d${n}`;
    let billed = 0;
    if (r.passed) {
      await sp.sendMeterEvent(c, id);
      if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents - ? WHERE key=?').run(c.price_cents, c.key);
      billed = 1;
    }
    db.prepare(`INSERT INTO labels(id,customer_key,batch_id,item_id,text,gold,label,verdict,cost_cents,billed,created_at,evidence)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, c.key, 'deliverable', 0, r.url, 'all checks pass', `${r.score} checks`, r.passed ? 'pass' : 'fail', 0.5, billed,
        new Date().toISOString(), JSON.stringify(r.checks));
    res.json({ id, url: r.url, passed: r.passed, score: r.score, checks: r.checks, billed: !!billed });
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
    const g = await sp.createCreditGrant(c, l, c.price_cents);
    db.prepare('UPDATE labels SET disputed=1 WHERE id=?').run(l.id);
    if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ? WHERE key=?').run(g.cents, c.key);
    db.prepare('INSERT INTO credit_grants(id,customer_key,label_id,cents,created_at) VALUES (?,?,?,?,?)')
      .run(g.id, c.key, l.id, g.cents, new Date().toISOString());
    res.json({ creditGrant: g.id, cents: g.cents });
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
    const line1 = String(b.line1 || '').trim(), city = String(b.city || '').trim(), postal = String(b.postal || '').trim();
    if (company.length < 2 || company.length > 60) return res.status(400).json({ error: 'Enter your company name.' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid work email.' });
    if (!/^[A-Z]{2}$/.test(country) || !line1 || !city || !postal) return res.status(400).json({ error: 'Enter your full billing address.' });
    if (db.prepare('SELECT 1 FROM customers WHERE email=?').get(email)) return res.status(409).json({ error: 'That email is already registered. Use Log in instead.' });
    const cid = await sp.createCustomer({ name: company, email, address: { line1, city, postal_code: postal, country } });
    const key = `${slug(company)}-${crypto.randomBytes(2).toString('hex')}`;
    const token = crypto.randomBytes(24).toString('hex');
    db.prepare(`INSERT INTO customers(key,name,country,price_cents,cost_mult,accuracy,cost_cap_cents,stripe_customer_id,email,token)
                VALUES (?,?,?,?,?,?,?,?,?,?)`).run(key, company, country, 5, 1.0, 0.85, 150, cid, email, token);
    setSession(req, res, token);
    res.json({ url: await sp.createSignupCheckout(getCustomer(key), baseUrl) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/login', (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE email=?').get(String((req.body || {}).email || '').trim().toLowerCase());
  if (!c) return res.status(404).json({ error: 'No account with that email. Sign up first.' });
  if (!c.token) { c.token = crypto.randomBytes(24).toString('hex'); db.prepare('UPDATE customers SET token=? WHERE key=?').run(c.token, c.key); }
  setSession(req, res, c.token);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.clearCookie('om_token'); res.json({ ok: true }); });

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

app.post('/api/reset', (req, res) => { reset(); lastEvent = null; RUN_TAG = Date.now().toString(36); res.json({ ok: true }); });

app.get('/api/state', async (req, res) => {
  try {
    const customers = db.prepare('SELECT * FROM customers').all();
    const out = [];
    for (const c of customers) {
      const verified = db.prepare("SELECT COUNT(*) n FROM labels WHERE customer_key=? AND billed=1").get(c.key).n;
      const rejected = db.prepare("SELECT COUNT(*) n FROM labels WHERE customer_key=? AND verdict='fail'").get(c.key).n;
      const cost = db.prepare('SELECT COALESCE(SUM(cost_cents),0) s FROM labels WHERE customer_key=?').get(c.key).s;
      const credits = db.prepare('SELECT COALESCE(SUM(cents),0) s FROM credit_grants WHERE customer_key=?').get(c.key).s;
      const revenue = verified * c.price_cents - credits;
      let invoice = null;
      try { invoice = await sp.upcomingInvoice(c); } catch (e) { invoice = { error: e.message }; }
      out.push({ wallet_cents: +(c.wallet_cents || 0).toFixed(2), prepaid: !!c.prepaid, key: c.key, name: c.name, country: c.country, price_cents: c.price_cents, active: !!c.active,
        verified, rejected, cost_cents: +cost.toFixed(2), credits_cents: credits,
        revenue_cents: +revenue.toFixed(2), margin_cents: +(revenue - cost).toFixed(2),
        losing_money: revenue - cost < 0 && (verified + rejected) > 0, invoice });
    }
    const labels = db.prepare('SELECT * FROM labels ORDER BY rowid DESC LIMIT 40').all();
    const events = db.prepare('SELECT * FROM events ORDER BY rowid DESC LIMIT 12').all();
    const u = currentUser(req);
    if (u) out.sort((a, b) => (b.key === u.key) - (a.key === u.key));
    res.json({ mode: sp.mode, customers: out, labels, events, me: u ? { key: u.key, email: u.email, name: u.name } : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => console.log(`Outcome Meter on ${baseUrl} (Stripe mode: ${sp.mode})`));
