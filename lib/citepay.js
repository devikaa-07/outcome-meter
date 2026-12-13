// Citepay: pay-per-citation for AI answers. An AI answer engine pays each publisher whose content it uses.
// The buyer side is real Stripe usage billing (meter event value = cents, prepaid wallet, invoice).
// Publisher earnings are a ledger here; real payouts would use Stripe Connect (not built). Articles are fictional demo content.
const crypto = require('crypto');
const nowIso = () => new Date().toISOString();

const PUBLISHERS = [
  { id: 'coldbrew', name: 'The Cold Brew Journal', domain: 'coldbrewjournal.example', price: 3, topics: ['coffee', 'cold', 'brew', 'smooth', 'acid', 'steep'],
    fact: 'Cold brew steeps coarse grounds in cold water for 12 to 18 hours, which gives a smoother, less acidic cup than hot brewing.',
    body: 'Cold brew steeps coarse grounds in cold water for 12 to 18 hours, which gives a smoother, less acidic cup than hot brewing. A ratio of 1 part coffee to 4 parts water makes a concentrate that is usually diluted before drinking.' },
  { id: 'sleeplab', name: 'Sleep Lab Weekly', domain: 'sleeplabweekly.example', price: 4, topics: ['sleep', 'caffeine', 'coffee', 'afternoon', 'night', 'insomnia'],
    fact: 'Caffeine has a half-life of roughly five to six hours, so an afternoon coffee can still be affecting sleep at night.',
    body: 'Caffeine has a half-life of roughly five to six hours, so an afternoon coffee can still be affecting sleep at night. Many sleep researchers suggest stopping caffeine six to eight hours before bed.' },
  { id: 'meterhq', name: 'Usage Billing Primer', domain: 'usagebillingprimer.example', price: 5, topics: ['usage', 'billing', 'meter', 'metered', 'pricing', 'invoice'],
    fact: 'Usage-based billing charges customers for what they actually consume, recorded as meter events, instead of a flat fee.',
    body: 'Usage-based billing charges customers for what they actually consume, recorded as meter events, instead of a flat fee. It works best when the unit being measured matches the value the customer gets.' },
  { id: 'seodesk', name: 'The SEO Desk', domain: 'theseodesk.example', price: 4, topics: ['seo', 'title', 'tag', 'meta', 'search', 'ranking'],
    fact: 'Title tags of about 30 to 65 characters usually display in full in search results, while longer ones are truncated.',
    body: 'Title tags of about 30 to 65 characters usually display in full in search results, while longer ones are truncated. Putting the main keyword near the start helps both readers and crawlers.' },
  { id: 'freelance', name: 'Freelancer Finance Weekly', domain: 'freelancerfinance.example', price: 3, topics: ['freelance', 'freelancer', 'late', 'payment', 'invoice', 'client'],
    fact: 'Freelancers get paid sooner when invoices have a clear due date, a short payment term and a payment link.',
    body: 'Freelancers get paid sooner when invoices have a clear due date, a short payment term and a payment link. Many also ask for a deposit before starting work.' },
];

module.exports = function mountCitepay(app, d) {
  const { db, sp, getCustomer, canManage, cookies, isOperator, currentUser, keyHash } = d;
  db.exec(`CREATE TABLE IF NOT EXISTS publishers(id TEXT PRIMARY KEY, name TEXT, domain TEXT, price_cents INTEGER, blocked INTEGER DEFAULT 0);
           CREATE TABLE IF NOT EXISTS cp_fetches(id TEXT PRIMARY KEY, customer_key TEXT, publisher_id TEXT, question TEXT, cost_cents INTEGER, created_at TEXT);`);
  for (const p of PUBLISHERS) db.prepare('INSERT OR IGNORE INTO publishers(id,name,domain,price_cents) VALUES (?,?,?,?)').run(p.id, p.name, p.domain, p.price);
  const RUN = Date.now().toString(36);
  const pubRow = (id) => db.prepare('SELECT * FROM publishers WHERE id=?').get(id);
  const words = (q) => String(q).toLowerCase().match(/[a-z]+/g) || [];

  function match(question) {
    const w = words(question);
    return PUBLISHERS.map((p) => ({ p, score: p.topics.filter((t) => w.some((x) => x === t || (x.length >= 4 && (t.startsWith(x.slice(0, 5)) || x.startsWith(t.slice(0, 5)))))).length }))
      .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).filter((x, _, arr) => x.score >= Math.ceil(arr[0].score / 2)).slice(0, 3).map((x) => x.p);
  }

  // One paid fetch: the publisher answers "402 Payment Required" with a price; the buyer pays (meter event + wallet) and gets the content.
  async function pay(c, pub, question) {
    const row = pubRow(pub.id);
    if (row.blocked) return { ok: false, status: 403, reason: `${row.name} blocks AI access` };
    const cost = row.price_cents;
    if (c.prepaid && getCustomer(c.key).wallet_cents < cost) return { ok: false, status: 402, reason: 'Wallet empty. Top up to keep paying publishers', wallet: true };
    if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents - ? WHERE key=?').run(cost, c.key);
    const id = `${c.key}-${pub.id}-${RUN}-${Math.random().toString(36).slice(2, 9)}`;
    try { await sp.sendMeterEvent(c, id, cost); }
    catch (e) { if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ? WHERE key=?').run(cost, c.key); return { ok: false, status: 502, reason: 'Metering failed, not charged: ' + e.message }; }
    db.prepare('INSERT INTO cp_fetches(id,customer_key,publisher_id,question,cost_cents,created_at) VALUES (?,?,?,?,?,?)').run(id, c.key, pub.id, String(question || '').slice(0, 120), cost, nowIso());
    return { ok: true, cost, content: pub.body, name: row.name, domain: row.domain };
  }

  // The "AI answer engine": finds publishers, pays each one, stitches a cited answer. Answer text is template-stitched (no LLM).
  app.post('/api/cp/ask', async (req, res) => {
    try {
      const c = getCustomer(String(req.body.customerKey || ''));
      if (!c) return res.status(404).json({ error: 'Unknown customer' });
      if (!canManage(c, req)) return res.status(403).json({ error: 'Log in as this client first.' });
      const q = String(req.body.question || '').trim().slice(0, 200);
      if (q.length < 3) return res.status(400).json({ error: 'Ask a question.' });
      const found = match(q);
      if (!found.length) return res.json({ question: q, steps: [], answer: 'No publisher in the network covers this yet, so nothing was fetched and nothing was charged.', citations: [], total_cents: 0 });
      const steps = [], cites = []; let total = 0;
      for (const pub of found) {
        const price = pubRow(pub.id).price_cents;
        const r = await pay(getCustomer(c.key), pub, q);
        steps.push({ publisher: pub.name, domain: pub.domain, first: 402, price_cents: price, paid: r.ok, note: r.ok ? 'Paid, content received' : r.reason });
        if (r.ok) { total += r.cost; cites.push({ n: cites.length + 1, publisher: pub.name, domain: pub.domain, cost_cents: r.cost, fact: pub.fact }); }
      }
      const answer = cites.length ? cites.map((x) => `${x.fact} [${x.n}]`).join(' ') : 'Every publisher needed payment and none could be paid, so there is no answer yet.';
      res.json({ question: q, steps, answer, citations: cites, total_cents: total });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Real HTTP 402 behaviour for any crawler: no key = 402 with the price; with the buyer's API key = paid and served.
  app.get('/api/cp/content/:id', async (req, res) => {
    const pub = PUBLISHERS.find((p) => p.id === req.params.id);
    if (!pub) return res.status(404).json({ error: 'Unknown publisher' });
    const row = pubRow(pub.id);
    const m = /^Bearer\s+(om_key_[0-9a-f]{36})$/.exec(req.headers.authorization || '');
    const c = m && db.prepare('SELECT * FROM customers WHERE api_key_hash=?').get(keyHash(m[1]));
    if (!c) { res.set('X-Price-Cents', String(row.price_cents)); return res.status(402).json({ error: 'payment_required', publisher: row.name, price_cents: row.price_cents, how: 'Create an API key on the dashboard and send Authorization: Bearer <key>.' }); }
    const r = await pay(c, pub, 'direct fetch');
    if (!r.ok) return res.status(r.status).json({ error: r.reason });
    res.json({ publisher: r.name, domain: r.domain, charged_cents: r.cost, content: r.content });
  });

  app.post('/api/cp/publishers/:id', (req, res) => {
    if (!(isOperator(req) || cookies(req).om_guest === '1')) return res.status(403).json({ error: 'Publisher settings are demo-only (operator or guest).' });
    const row = pubRow(req.params.id); if (!row) return res.status(404).json({ error: 'Unknown publisher' });
    if (req.body.priceCents != null) {
      const v = Math.round(Number(req.body.priceCents));
      if (!(v >= 1 && v <= 100)) return res.status(400).json({ error: 'Price must be 1 to 100 cents per fetch.' });
      db.prepare('UPDATE publishers SET price_cents=? WHERE id=?').run(v, row.id);
    }
    if (req.body.blocked != null) db.prepare('UPDATE publishers SET blocked=? WHERE id=?').run(req.body.blocked ? 1 : 0, row.id);
    res.json({ ok: true });
  });

  app.get('/api/cp/state', async (req, res) => {
    try {
      const op = isOperator(req), u = currentUser(req), guest = cookies(req).om_guest === '1';
      const all = db.prepare('SELECT * FROM customers ORDER BY rowid').all();
      const list = op ? all : (u ? [u] : (guest ? all.filter((c) => !c.token) : []));
      if (!list.length) return res.status(401).json({ error: 'Not signed in' });
      const c = list.find((x) => x.key === req.query.customerKey) || list[0];
      const pubs = db.prepare('SELECT * FROM publishers ORDER BY rowid').all().map((p) => {
        const t = db.prepare('SELECT COALESCE(SUM(cost_cents),0) e, COUNT(*) n FROM cp_fetches WHERE publisher_id=?').get(p.id);
        return { id: p.id, name: p.name, domain: p.domain, price_cents: p.price_cents, blocked: !!p.blocked, earned_cents: t.e, fetches: t.n };
      });
      const t = db.prepare('SELECT COALESCE(SUM(cost_cents),0) s, COUNT(*) n FROM cp_fetches WHERE customer_key=?').get(c.key);
      const recent = db.prepare('SELECT f.*, p.name publisher FROM cp_fetches f JOIN publishers p ON p.id=f.publisher_id WHERE f.customer_key=? ORDER BY f.rowid DESC LIMIT 12').all(c.key);
      let invoice = null; try { invoice = await sp.upcomingInvoice(c); } catch (e) { invoice = { error: e.message }; }
      res.json({ mode: sp.mode, me: u ? { email: u.email } : null, operator: op, customers: list.map((x) => ({ key: x.key, name: x.name })),
        customer: { key: c.key, name: c.name, prepaid: !!c.prepaid, wallet_cents: Math.round(c.wallet_cents || 0) },
        publishers: pubs, totals: { spent_cents: t.s, fetches: t.n }, recent, invoice });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
};
