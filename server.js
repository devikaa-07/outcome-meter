require('dotenv').config();
const express = require('express');
const path = require('path');
const { db, reset } = require('./lib/db');
const { GOLD, labelItem, judge } = require('./lib/engine');
const sp = require('./lib/stripe');

const app = express();
const PORT = process.env.PORT || 3000;
const baseUrl = process.env.BASE_URL || `http://localhost:${PORT}`;
const getCustomer = (key) => db.prepare('SELECT * FROM customers WHERE key=?').get(key);
let lastEvent = null;

// ---- Webhook handling: verified, de-duplicated, and it changes what the app shows ----
function handleEvent(evt) {
  lastEvent = evt;
  const o = (evt.data && evt.data.object) || {};
  let summary = evt.type;
  if (evt.type === 'checkout.session.completed') {
    const key = o.client_reference_id || (o.metadata && o.metadata.customer_key);
    if (key) { db.prepare('UPDATE customers SET active=1 WHERE key=?').run(key); summary = `Subscription active for ${key}`; }
  } else if (evt.type === 'billing.credit_grant.created') {
    summary = `Credit grant ${o.id} created${o.amount_cents ? ` (${o.amount_cents}c)` : ''}`;
  } else if (evt.type === 'invoice.paid') {
    summary = `Invoice paid ${(o.amount_paid || 0) / 100} ${o.currency || ''}`;
  } else if (evt.type === 'invoice.payment_failed') {
    summary = 'Invoice payment failed. Customer must update card';
  }
  const r = db.prepare('INSERT OR IGNORE INTO events(id,type,summary,received_at) VALUES (?,?,?,?)')
    .run(evt.id, evt.type, summary, new Date().toISOString());
  return Number(r.changes) === 0 ? 'duplicate' : 'processed';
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

    const runNo = db.prepare('SELECT COUNT(*) n FROM labels WHERE customer_key=?').get(c.key).n;
    const batchId = sp.rid('batch');
    let passed = 0, failed = 0, metered = 0;
    for (let i = 0; i < size; i++) {
      const item = GOLD[(runNo + i) % GOLD.length];
      const { label, cost_cents } = labelItem(c, item, runNo + i);
      const verdict = judge(item, label);
      const id = `${c.key}-${RUN_TAG}-${runNo + i}`;
      let billed = 0;
      if (verdict === 'pass') {
        await sp.sendMeterEvent(c, id); // identifier = label id, so a retry can never bill twice
        billed = 1; passed++; metered++;
      } else failed++;
      db.prepare(`INSERT INTO labels(id,customer_key,batch_id,item_id,text,gold,label,verdict,cost_cents,billed,created_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, c.key, batchId, item.id, item.text, item.gold, label, verdict, cost_cents, billed, new Date().toISOString());
    }
    res.json({ batchId, size, passed, failed, metered });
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
    db.prepare('INSERT INTO credit_grants(id,customer_key,label_id,cents,created_at) VALUES (?,?,?,?,?)')
      .run(g.id, c.key, l.id, g.cents, new Date().toISOString());
    res.json({ creditGrant: g.id, cents: g.cents });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/checkout', async (req, res) => {
  try { res.json({ url: await sp.createCheckout(getCustomer(req.body.customerKey), baseUrl) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/mock-checkout', (req, res) => {
  if (sp.mode !== 'mock') return res.status(404).end();
  handleEvent({ id: sp.rid('evt'), type: 'checkout.session.completed',
    data: { object: { client_reference_id: req.query.key } } });
  res.redirect('/?paid=' + req.query.key);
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
      out.push({ key: c.key, name: c.name, country: c.country, price_cents: c.price_cents, active: !!c.active,
        verified, rejected, cost_cents: +cost.toFixed(2), credits_cents: credits,
        revenue_cents: +revenue.toFixed(2), margin_cents: +(revenue - cost).toFixed(2),
        losing_money: revenue - cost < 0 && (verified + rejected) > 0, invoice });
    }
    const labels = db.prepare('SELECT * FROM labels ORDER BY rowid DESC LIMIT 40').all();
    const events = db.prepare('SELECT * FROM events ORDER BY rowid DESC LIMIT 12').all();
    res.json({ mode: sp.mode, customers: out, labels, events });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => console.log(`Outcome Meter on ${baseUrl} (Stripe mode: ${sp.mode})`));
