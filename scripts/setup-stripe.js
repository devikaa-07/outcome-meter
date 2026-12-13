// One-shot Stripe setup for the Outcome Meter demo. Re-runnable: point it at a new
// test environment by changing STRIPE_SECRET_KEY, then run `npm run setup` again.
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const key = process.env.STRIPE_SECRET_KEY || '';
if (!/^(sk|rk)_test_/.test(key)) { console.error('Set STRIPE_SECRET_KEY to a TEST key (sk_test_ or rk_test_) in .env'); process.exit(1); }
const stripe = require('stripe')(key);
const PREFIX = process.env.TEAM_PREFIX || 'OM'; // prefix every object so teams sharing an account don't collide

const BUYERS = [
  { key: 'northwind', name: 'Northwind AI Lab', unitCents: process.env.SETUP_UNIT_CENTS || '10000', email: 'billing+northwind@example.com',
    address: { line1: '548 Market St', city: 'San Francisco', state: 'CA', postal_code: '94104', country: 'US' } },
  { key: 'bluefin', name: 'Bluefin Evals', unitCents: process.env.SETUP_UNIT_CENTS || '10000', email: 'billing+bluefin@example.com',
    address: { line1: '10 Downing Street', city: 'London', postal_code: 'SW1A 2AA', country: 'GB' } },
];

// Optional features (all off by default; run with the env var set to try them):
//   SETUP_TIERS=1      graduated volume pricing: first 10 pages $100, next 15 $85, then $70
//   SETUP_CURRENCIES=1 adds euro and pound prices to the flat plan (ignored when SETUP_TIERS=1)
//   SETUP_TAX=1        marks prices tax-exclusive so Stripe Tax can add tax on top
const TIERS = process.env.SETUP_TIERS === '1' ? [{ upTo: 10, cents: 10000 }, { upTo: 25, cents: 8500 }, { upTo: null, cents: 7000 }] : null;
const CURRENCIES = process.env.SETUP_CURRENCIES === '1' && !TIERS ? { eur: 9200, gbp: 7900 } : null;
const TAXB = process.env.SETUP_TAX === '1' ? { tax_behavior: 'exclusive' } : {};

(async () => {
  const meter = await stripe.billing.meters.create({
    display_name: `${PREFIX} Approved deliverables`,
    event_name: `${PREFIX.toLowerCase()}_approved_deliverable`,
    default_aggregation: { formula: 'sum' },
    customer_mapping: { event_payload_key: 'stripe_customer_id', type: 'by_id' },
    value_settings: { event_payload_key: 'value' },
  });
  console.log('meter', meter.id, meter.event_name);

  const product = await stripe.products.create({ name: `${PREFIX} Approved SEO deliverable (passed every check)` });
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000), name: `${PREFIX} demo clock` });

  const customers = [];
  let CURRENCIES_OK = !!CURRENCIES;
  for (const b of BUYERS) {
    const base = { product: product.id, currency: 'usd', recurring: { interval: 'month', usage_type: 'metered', meter: meter.id },
      nickname: `${PREFIX} ${b.name} per approved deliverable`, ...TAXB };
    let price, currenciesOk = !!CURRENCIES;
    if (TIERS) {
      price = await stripe.prices.create({ ...base, billing_scheme: 'tiered', tiers_mode: 'graduated',
        tiers: TIERS.map((t) => ({ up_to: t.upTo == null ? 'inf' : t.upTo, unit_amount_decimal: String(t.cents) })) });
    } else if (CURRENCIES) {
      try {
        const co = {}; for (const [k, v] of Object.entries(CURRENCIES)) co[k] = { unit_amount_decimal: String(v), ...TAXB };
        price = await stripe.prices.create({ ...base, unit_amount_decimal: b.unitCents, currency_options: co });
      } catch (e) {
        console.warn('Stripe refused currency_options on a metered price:', e.message, '- creating the plain USD price instead.');
        currenciesOk = false;
        price = await stripe.prices.create({ ...base, unit_amount_decimal: b.unitCents });
      }
    } else {
      price = await stripe.prices.create({ ...base, unit_amount_decimal: b.unitCents });
    }
    if (!currenciesOk) CURRENCIES_OK = false;
    const cust = await stripe.customers.create({
      name: `${PREFIX} ${b.name}`, email: b.email, address: b.address, test_clock: clock.id,
      payment_method: 'pm_card_visa', invoice_settings: { default_payment_method: 'pm_card_visa' },
      metadata: { customer_key: b.key },
    });
    const sub = await stripe.subscriptions.create({ customer: cust.id, items: [{ price: price.id }] });
    console.log('customer', b.key, cust.id, 'price', price.id, 'sub', sub.id);
    customers.push({ key: b.key, customerId: cust.id, priceId: price.id, subscriptionId: sub.id });
  }

  const out = { meterId: meter.id, meterEvent: meter.event_name, testClockId: clock.id, customers };
  if (TIERS) out.tiers = TIERS;
  if (CURRENCIES && CURRENCIES_OK) out.currencies = CURRENCIES;
  fs.writeFileSync(path.join(__dirname, '..', 'stripe-ids.json'),
    JSON.stringify(out, null, 2));
  console.log('\nSaved stripe-ids.json. Start the server with npm start.');
  console.log('\nFor a hosted deploy, set this environment variable (object ids only, no secrets):');
  console.log('STRIPE_IDS_JSON=' + JSON.stringify(out));
})().catch((e) => { console.error('Setup failed:', e.message); process.exit(1); });
