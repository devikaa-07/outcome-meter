const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const db = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, '..', 'data.db'));

db.exec(`
CREATE TABLE IF NOT EXISTS customers(
  key TEXT PRIMARY KEY, name TEXT, country TEXT,
  price_cents REAL, cost_mult REAL, accuracy REAL, cost_cap_cents REAL,
  stripe_customer_id TEXT, subscription_id TEXT, active INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS labels(
  id TEXT PRIMARY KEY, customer_key TEXT, batch_id TEXT, item_id INTEGER,
  text TEXT, gold TEXT, label TEXT, verdict TEXT, cost_cents REAL,
  billed INTEGER DEFAULT 0, disputed INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS meter_events(
  identifier TEXT PRIMARY KEY, customer_key TEXT, value INTEGER, created_at TEXT);
CREATE TABLE IF NOT EXISTS credit_grants(
  id TEXT PRIMARY KEY, customer_key TEXT, label_id TEXT, cents REAL, created_at TEXT);
CREATE TABLE IF NOT EXISTS wallet_topups(
  id TEXT PRIMARY KEY, customer_key TEXT, cents REAL, grant_id TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS events(
  id TEXT PRIMARY KEY, type TEXT, summary TEXT, received_at TEXT);
`);

// Prepaid wallet columns (added later, so older data.db files get them too).
for (const col of ['wallet_cents REAL DEFAULT 0', 'prepaid INTEGER DEFAULT 0', 'email TEXT', 'token TEXT', 'pw_hash TEXT', 'rules TEXT', 'spend_limit_cents REAL DEFAULT 0', 'low_alert INTEGER DEFAULT 0']) {
  try { db.exec(`ALTER TABLE customers ADD COLUMN ${col}`); } catch (e) { /* already there */ }
}

for (const col of ['evidence TEXT', 'keyword TEXT', 'rules TEXT']) {
  try { db.exec(`ALTER TABLE labels ADD COLUMN ${col}`); } catch (e) { /* already there */ }
}

// Two overseas buyers of labelled data. Bluefin pays too little per label for the
// work its data needs, so the margin view flags it as unprofitable.
const seed = db.prepare(`INSERT OR IGNORE INTO customers
  (key,name,country,price_cents,cost_mult,accuracy,cost_cap_cents) VALUES (?,?,?,?,?,?,?)`);
// One price for the whole product: $100 per approved SEO deliverable (10000 cents).
seed.run('northwind', 'Northwind AI Lab', 'US', 10000, 1.0, 0.88, 150000);
seed.run('bluefin', 'Bluefin Evals', 'UK', 10000, 1.6, 0.72, 150000);
db.exec("UPDATE customers SET price_cents=10000, cost_cap_cents=150000 WHERE key IN ('northwind','bluefin')");

function reset() {
  db.exec(`DELETE FROM labels; DELETE FROM meter_events; DELETE FROM credit_grants; DELETE FROM events; DELETE FROM wallet_topups;
           UPDATE customers SET active=0, wallet_cents=0, prepaid=0, low_alert=0;`);
}

module.exports = { db, reset };
