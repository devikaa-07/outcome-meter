// Fast-forward the Stripe test clock ~32 days so the metered invoice finalizes and pays.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const ids = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'stripe-ids.json'), 'utf8'));
(async () => {
  const c = await stripe.testHelpers.testClocks.retrieve(ids.testClockId);
  const to = c.frozen_time + 32 * 24 * 3600;
  await stripe.testHelpers.testClocks.advance(ids.testClockId, { frozen_time: to });
  console.log('Advancing clock to', new Date(to * 1000).toISOString(), '- wait ~30s, then check Invoices in the dashboard.');
})().catch((e) => { console.error(e.message); process.exit(1); });
