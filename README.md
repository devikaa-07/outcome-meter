# Outcome Meter

Pay only for AI work that passes the customer's quality check.
Demo vertical: an Indian AI data-labelling team billing AI labs abroad (US, UK) per verified label.

## How it works
1. The AI labeller labels support messages (simulated, deterministic).
2. The customer's QC check compares each label to their gold set. Fail = never metered, never billed.
3. Pass = one Stripe meter event (identifier = label id, so retries cannot double-bill).
4. Customer disputes a delivered label = Stripe credit grant applied to the next invoice (not a refund).
5. Margin view: revenue after credits vs AI cost per customer. Unprofitable customers are flagged.
6. Webhooks (signature verified, de-duplicated by event id) update the dashboard.
7. Budget guard: the backend stops a batch when the customer's AI cost cap is reached (a Stripe meter does not enforce limits).

## Run offline (no Stripe keys, mock mode)
    npm install
    npm start        # http://localhost:3000

## Run against the Stripe test environment
1. Copy `.env.example` to `.env`. Put the TEST secret key from the account assigned by the organizers in it. Never commit `.env`.
2. `npm run setup`     creates the meter, price, two test customers (with a test clock) and subscriptions.
3. `stripe login`, then `npm run webhooks` (forwards the events the app handles); copy the printed `whsec_` into `.env`.
4. `npm start`
5. Demo the invoice: run batches, then `npm run advance` (fast-forwards the test clock 32 days) and check Invoices in the Stripe dashboard.

## 3 minute demo script
1. Northwind AI Lab subscribes through Checkout (card 4242 4242 4242 4242). Webhook flips them to "subscribed".
2. Run a batch of 10: show verified vs rejected. Rejected labels are free.
3. Show the Stripe dashboard: meter events match the verified count. Show the upcoming invoice.
4. Dispute one delivered label: credit grant appears, invoice drops.
5. Run Bluefin Evals: margin card turns red (pays 1c per label, costs more to label).
6. Replay the last webhook event: shows "duplicate", nothing double-processed.
7. Optional: `npm run advance`, show the finalized invoice with the credit applied.

All label data and AI costs are simulated and labelled as such. Test mode only; the app refuses live keys.
