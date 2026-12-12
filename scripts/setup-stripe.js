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
  { key: 'northwind', name: 'Northwind AI Lab', unitCents: '10000', email: 'billing+northwind@example.com',
    address: { line1: '548 Market St', city: 'San Francisco', state: 'CA', postal_code: '94104', country: 'US' } },
  { key: 'bluefin', name: 'Bluefin Evals', unitCents: '10000', email: 'billing+bluefin@example.com',
    address: { line1: '10 Downing Street', city: 'London', postal_code: 'SW1A 2AA', country: 'GB' } },
];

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
  for (const b of BUYERS) {
    const price = await stripe.prices.create({
      product: product.id, currency: 'usd', unit_amount_decimal: b.unitCents,
      recurring: { interval: 'month', usage_type: 'metered', meter: meter.id },
      nickname: `${PREFIX} ${b.name} per approved deliverable`,
    });
    const cust = await stripe.customers.create({
      name: `${PREFIX} ${b.name}`, email: b.email, address: b.address, test_clock: clock.id,
      payment_method: 'pm_card_visa', invoice_settings: { default_payment_method: 'pm_card_visa' },
      metadata: { customer_key: b.key },
    });
    const sub = await stripe.subscriptions.create({ customer: cust.id, items: [{ price: price.id }] });
    console.log('customer', b.key, cust.id, 'price', price.id, 'sub', sub.id);
    customers.push({ key: b.key, customerId: cust.id, priceId: price.id, subscriptionId: sub.id });
  }

  fs.writeFileSync(path.join(__dirname, '..', 'stripe-ids.json'),
    JSON.stringify({ meterId: meter.id, meterEvent: meter.event_name, testClockId: clock.id, customers }, null, 2));
  console.log('\nSaved stripe-ids.json. Start the server with npm start.');
  console.log('\nFor a hosted deploy, set this environment variable (object ids only, no secrets):');
  console.log('STRIPE_IDS_JSON=' + JSON.stringify({ meterId: meter.id, meterEvent: meter.event_name, testClockId: clock.id, customers }));
})().catch((e) => { console.error('Setup failed:', e.message); process.exit(1); });
