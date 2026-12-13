// Stripe adapter. Real mode talks to the Stripe test environment; mock mode keeps the
// demo runnable with no keys so the loop can be rehearsed offline.
const fs = require('fs');
const path = require('path');
const { db } = require('./db');

const key = process.env.STRIPE_SECRET_KEY || '';
if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) {
  throw new Error('Refusing to start with a LIVE Stripe key. Use a test key (sk_test_ or rk_test_).');
}
const REAL = key.startsWith('sk_test_') || key.startsWith('rk_test_');
const stripe = REAL ? require('stripe')(key) : null;
const IDS_FILE = path.join(__dirname, '..', 'stripe-ids.json');

function loadIds() {
  if (!REAL && !process.env.STRIPE_IDS_JSON) return null; // mock mode can still read ids (used by offline tests)
  // Locally the ids come from stripe-ids.json (written by npm run setup). On a host there is no
  // such file, so the same JSON can be supplied in the STRIPE_IDS_JSON environment variable.
  let raw = null;
  if (fs.existsSync(IDS_FILE)) raw = fs.readFileSync(IDS_FILE, 'utf8');
  else if (process.env.STRIPE_IDS_JSON) raw = process.env.STRIPE_IDS_JSON;
  if (!raw) return null;
  const ids = JSON.parse(raw);
  for (const c of ids.customers) {
    db.prepare('UPDATE customers SET stripe_customer_id=?, subscription_id=? WHERE key=?')
      .run(c.customerId, c.subscriptionId, c.key);
  }
  return ids;
}
const ids = loadIds();
// ---- Optional features (all off unless switched on; the default flow is unchanged) ----
// Tiered pricing is on when stripe-ids carries tiers (made by SETUP_TIERS=1 npm run setup).
const TIERS = ids && Array.isArray(ids.tiers) && ids.tiers.length ? ids.tiers : null; // [{upTo:10,cents:10000},{upTo:25,cents:8500},{upTo:null,cents:7000}]
const TAX = process.env.ENABLE_TAX === '1';
// Multi-currency is on with ENABLE_CURRENCIES=1 and a currencies map in stripe-ids (flat pricing only).
const CURRENCIES = process.env.ENABLE_CURRENCIES === '1' && !TIERS && ids && ids.currencies ? ids.currencies : null; // {eur:9200,gbp:7900}
const EU = new Set(['AT','BE','CY','DE','EE','ES','FI','FR','GR','HR','IE','IT','LT','LU','LV','MT','NL','PT','SI','SK']);
const currencyFor = (country) => {
  if (!CURRENCIES) return 'usd';
  const cur = country === 'GB' ? 'gbp' : (EU.has(country) ? 'eur' : 'usd');
  return cur === 'usd' || CURRENCIES[cur] ? cur : 'usd';
};
const SYMBOL = { usd: '$', eur: '\u20ac', gbp: '\u00a3' };
// Price of the page at 0-based position idx in the billing period (graduated tiers), else the flat price.
function priceAt(customer, idx) {
  if (!TIERS) return customer.price_cents;
  let before = 0;
  for (const t of TIERS) { if (t.upTo == null || idx < t.upTo) return t.cents; before = t.upTo; }
  return TIERS[TIERS.length - 1].cents;
}
function grossFor(customer, n) {
  if (!TIERS) return n * customer.price_cents;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += priceAt(customer, i);
  return sum;
}
const features = { tax: TAX, tiers: TIERS, currencies: CURRENCIES, symbols: SYMBOL };
// Create a Checkout session. If an optional feature (tax or currency) is rejected by Stripe, log it and retry
// without those options so the core payment flow never breaks.
async function createSession(params, opts = {}) {
  const extra = {};
  if (TAX) { extra.automatic_tax = { enabled: true }; if (opts.existingCustomer) extra.customer_update = { address: 'auto', name: 'auto' }; }
  if (opts.currency && opts.currency !== 'usd') extra.currency = opts.currency;
  if (!Object.keys(extra).length) return stripe.checkout.sessions.create(params);
  try { return await stripe.checkout.sessions.create({ ...params, ...extra }); }
  catch (e) {
    console.warn('Optional Checkout feature refused by Stripe, retrying without it:', e.message);
    featureErrors.push(e.message.slice(0, 200));
    return stripe.checkout.sessions.create(params);
  }
}
const featureErrors = [];
const EVENT_NAME = (ids && ids.meterEvent) || 'approved_deliverable'; // set by npm run setup

let emit = () => {}; // set by server: mock mode delivers its own webhook events through this
function onEvent(fn) { emit = fn; }
const rid = (p) => `${p}_${Math.random().toString(36).slice(2, 12)}`;
const nowIso = () => new Date().toISOString();

const clockCache = { at: 0, time: 0 };
async function sendMeterEvent(customer, identifier, value = 1) {
  if (REAL) {
    // Stripe de-duplicates on identifier, so retrying the same label never double-bills.
    const ev = {
      event_name: EVENT_NAME,
      identifier,
      payload: { stripe_customer_id: customer.stripe_customer_id, value: String(Math.max(1, Math.round(value))) },
    };
    // Demo customers live on a Stripe test clock (a frozen fake "now"). Date their usage at the clock's time so the
    // invoice preview counts it immediately. Signed-up clients are real-time and need no timestamp.
    const onClock = ids && ids.testClockId && ids.customers.some((c) => c.key === customer.key);
    if (onClock) {
      try {
        if (!clockCache.at || Date.now() - clockCache.at > 15000) {
          clockCache.time = (await stripe.testHelpers.testClocks.retrieve(ids.testClockId)).frozen_time;
          clockCache.at = Date.now();
        }
        ev.timestamp = clockCache.time;
      } catch (e) { /* fall back to real time */ }
    }
    await stripe.billing.meterEvents.create(ev);
    return;
  }
  db.prepare('INSERT OR IGNORE INTO meter_events(identifier,customer_key,value,created_at) VALUES (?,?,?,?)')
    .run(identifier, customer.key, Math.max(1, Math.round(value)), nowIso());
}

async function createCreditGrant(customer, label, cents) {
  const amount = Math.max(1, Math.ceil(cents));
  if (REAL) {
    const g = await stripe.billing.creditGrants.create(
      {
        customer: customer.stripe_customer_id,
        name: `Disputed deliverable ${label.id}`,
        category: 'promotional',
        amount: { type: 'monetary', monetary: { currency: customer.currency || 'usd', value: amount } },
        applicability_config: { scope: { price_type: 'metered' } },
        metadata: { label_id: label.id },
      },
      { idempotencyKey: `grant-${label.id}` }
    );
    return { id: g.id, cents: amount };
  }
  const id = rid('credgr');
  setTimeout(() => emit({
    id: rid('evt'), type: 'billing.credit_grant.created',
    data: { object: { id, customer: customer.key, amount_cents: amount, label_id: label.id } },
  }), 150);
  return { id, cents: amount };
}

async function upcomingInvoice(customer) {
  if (REAL) {
    if (!customer.stripe_customer_id) return { total_cents: 0, lines: [], note: 'No Stripe customer yet. Run npm run setup.' };
    const p = await stripe.invoices.createPreview({
      customer: customer.stripe_customer_id,
      subscription: customer.subscription_id || undefined,
    });
    return {
      total_cents: p.total,
      tax_cents: p.total_excluding_tax != null ? p.total - p.total_excluding_tax : 0,
      lines: p.lines.data.map((l) => ({ description: l.description, amount_cents: l.amount })),
    };
  }
  const n = db.prepare('SELECT COALESCE(SUM(value),0) n FROM meter_events WHERE customer_key=?').get(customer.key).n;
  const credits = db.prepare('SELECT COALESCE(SUM(cents),0) s FROM credit_grants WHERE customer_key=?').get(customer.key).s;
  const gross = Math.round(grossFor(customer, n));
  const lines = [{ description: process.env.APP_MODE === 'gate' ? `${n} metered usage units x $${(customer.price_cents / 100).toFixed(2)}` : TIERS ? `${n} approved deliverables (volume pricing)` : `${n} approved deliverables x $${(customer.price_cents / 100).toFixed(2)}`, amount_cents: gross }];
  if (credits) lines.push({ description: 'Credit grants applied', amount_cents: -Math.min(credits, gross) });
  return { total_cents: gross - Math.min(credits, gross), lines, note: 'mock invoice preview' };
}

// The client's real Stripe invoices, with hosted-page and PDF links (read-only; empty on any error or in mock mode).
async function listInvoices(customer) {
  if (!REAL || !customer.stripe_customer_id) return [];
  try {
    const r = await stripe.invoices.list({ customer: customer.stripe_customer_id, limit: 6 });
    return r.data.map((i) => ({ id: i.id, number: i.number, status: i.status, total_cents: i.total, currency: i.currency,
      created: new Date(i.created * 1000).toISOString().slice(0, 10), url: i.hosted_invoice_url, pdf: i.invoice_pdf }));
  } catch (e) { return []; }
}

async function createCheckout(customer, baseUrl) {
  if (REAL) {
    const priceId = ids && ids.customers.find((c) => c.key === customer.key)?.priceId;
    if (!priceId) throw new Error('No price found. Run npm run setup first.');
    const s = await createSession({
      mode: 'subscription',
      billing_address_collection: 'required', // Indian accounts must record a customer name and address for export payments
      line_items: [{ price: priceId }], // metered price: no quantity
      client_reference_id: customer.key,
      success_url: `${baseUrl}/?paid=${customer.key}`,
      cancel_url: `${baseUrl}/`,
      metadata: { customer_key: customer.key },
    });
    return s.url;
  }
  return `${baseUrl}/api/mock-checkout?key=${customer.key}`;
}

// Prepaid wallet: the customer pays once through Checkout (mode=payment). The webhook then turns
// that payment into a Stripe credit grant that offsets their metered usage invoices.
// Stripe-hosted billing portal: the client updates their card and sees invoices without any app code.
async function createPortalSession(customer, baseUrl) {
  if (REAL) {
    if (!customer.stripe_customer_id) throw new Error('No Stripe customer yet.');
    try {
      const s = await stripe.billingPortal.sessions.create({ customer: customer.stripe_customer_id, return_url: `${baseUrl}/?portal=1` });
      return s.url;
    } catch (e) {
      if (/configuration/i.test(e.message)) throw new Error('The Stripe customer portal is not turned on yet. In Stripe (Sandbox) open Settings, Billing, Customer portal, and click Save.');
      throw e;
    }
  }
  return `${baseUrl}/?portal=mock`;
}

async function createTopupCheckout(customer, cents, baseUrl) {
  if (REAL) {
    if (!customer.stripe_customer_id) throw new Error('No Stripe customer yet. Run npm run setup first.');
    const s = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customer.stripe_customer_id,
      customer_update: { address: 'auto', name: 'auto' },
      billing_address_collection: 'required',
      line_items: [{ quantity: 1, price_data: { currency: customer.currency || 'usd', unit_amount: cents,
        product_data: { name: `Outcome Meter prepaid wallet top-up (${customer.name})` } } }],
      metadata: { type: 'wallet_topup', customer_key: customer.key, amount_cents: String(cents) },
      success_url: `${baseUrl}/?topup=${customer.key}`,
      cancel_url: `${baseUrl}/`,
    });
    return s.url;
  }
  return `${baseUrl}/api/mock-topup?key=${customer.key}&cents=${cents}`;
}

async function createTopupGrant(customer, cents, sessionId) {
  if (REAL) {
    const g = await stripe.billing.creditGrants.create(
      {
        customer: customer.stripe_customer_id,
        name: 'Prepaid wallet top-up',
        category: 'paid',
        amount: { type: 'monetary', monetary: { currency: customer.currency || 'usd', value: cents } },
        applicability_config: { scope: { price_type: 'metered' } },
        metadata: { checkout_session: sessionId },
      },
      { idempotencyKey: `topup-${sessionId}` }
    );
    return g.id;
  }
  const id = rid('credgr');
  setTimeout(() => emit({
    id: rid('evt'), type: 'billing.credit_grant.created',
    data: { object: { id, customer: customer.key, amount_cents: cents, label_id: 'wallet' } },
  }), 150);
  return id;
}

// Self-serve sign-up: a new Stripe customer (name + address are required for export payments from
// an Indian account), then a Checkout subscription on the standard metered plan.
async function createCustomer({ name, email, address }) {
  if (REAL) {
    const c = await stripe.customers.create({ name, email, address, metadata: { source: 'outcome-meter-signup' } });
    return c.id;
  }
  return rid('cus_mock');
}

async function createSignupCheckout(customer, baseUrl) {
  if (REAL) {
    const plan = ids && ids.customers.find((c) => c.key === 'northwind');
    if (!plan) throw new Error('No standard plan found. Run npm run setup first.');
    const s = await createSession({
      mode: 'subscription',
      customer: customer.stripe_customer_id,
      line_items: [{ price: plan.priceId }],
      client_reference_id: customer.key,
      metadata: { customer_key: customer.key },
      success_url: `${baseUrl}/?welcome=1`,
      cancel_url: `${baseUrl}/`,
    }, { existingCustomer: true, currency: customer.currency });
    return s.url;
  }
  return `${baseUrl}/api/mock-checkout?key=${customer.key}&welcome=1`;
}

function verifyWebhook(rawBody, signature) {
  if (!REAL) return JSON.parse(rawBody.toString());
  return stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET);
}

module.exports = {
  mode: REAL ? 'stripe-test' : 'mock', sendMeterEvent, createCreditGrant, upcomingInvoice,
  createCheckout, createPortalSession, createCustomer, createSignupCheckout, createTopupCheckout, createTopupGrant, verifyWebhook, onEvent, rid, EVENT_NAME,
  features, currencyFor, priceAt, grossFor, featureErrors, ids, listInvoices,
};
