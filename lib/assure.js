// Assure: pay-per-action cover for AI agents with risk-based premiums.
// Each covered action costs a small premium (a Stripe meter event). If the action turns out wrong, the customer gets the
// coverage amount back automatically as a Stripe credit grant. An agent's premium rate moves with its own track record.
// DEMO: action outcomes are simulated per agent profile. This is a service-guarantee demo, not regulated insurance.
const crypto = require('crypto');
const nowIso = () => new Date().toISOString();
const PROFILES = { careful: { label: 'Careful agent', fail: 0.03 }, sloppy: { label: 'Sloppy agent', fail: 0.25 }, newbie: { label: 'New agent (no history)', fail: 0.12 } };
const KINDS = [{ kind: 'Publish a page', coverage: 1000 }, { kind: 'Send a customer email', coverage: 500 }, { kind: 'Issue a refund', coverage: 2500 }, { kind: 'Change a price', coverage: 1500 }];
const WINDOW = 30; // the premium looks at an agent's last 30 actions

module.exports = function mountAssure(app, d) {
  const { db, sp, getCustomer, canManage, cookies, isOperator, currentUser, logEvent } = d;
  db.exec(`CREATE TABLE IF NOT EXISTS as_agents(id TEXT PRIMARY KEY, customer_key TEXT, name TEXT, profile TEXT);
           CREATE TABLE IF NOT EXISTS as_actions(id TEXT PRIMARY KEY, customer_key TEXT, agent_id TEXT, kind TEXT, coverage_cents INTEGER, rate REAL, premium_cents INTEGER, failed INTEGER, payout_cents INTEGER, created_at TEXT);`);
  const RUN = Date.now().toString(36);

  // Premium rate = 1% + 60% of the agent's smoothed failure rate (the +1/+10 smoothing makes a new agent start around 7%).
  function rateFor(agentId) {
    const last = db.prepare('SELECT failed FROM as_actions WHERE agent_id=? ORDER BY rowid DESC LIMIT ?').all(agentId, WINDOW);
    const fails = last.filter((r) => r.failed).length;
    const smoothed = (fails + 1) / (last.length + 10);
    return Math.min(0.15, 0.01 + 0.6 * smoothed);
  }
  const premiumFor = (rate, coverage) => Math.max(1, Math.round(rate * coverage));

  function seed(customerKey) {
    if (db.prepare('SELECT 1 FROM as_agents WHERE customer_key=?').get(customerKey)) return;
    for (const [profile, p] of Object.entries(PROFILES)) db.prepare('INSERT INTO as_agents(id,customer_key,name,profile) VALUES (?,?,?,?)').run(`as_${profile}_${customerKey}`, customerKey, p.label, profile);
  }

  async function act(c, agent, kindIdx) {
    const k = KINDS[kindIdx % KINDS.length];
    const rate = rateFor(agent.id), premium = premiumFor(rate, k.coverage);
    c = getCustomer(c.key);
    if (c.prepaid && c.wallet_cents < premium) return { ok: false, reason: 'Wallet empty. Top up to keep agents covered.' };
    if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents - ? WHERE key=?').run(premium, c.key);
    const id = `${agent.id}-${RUN}-${Math.random().toString(36).slice(2, 9)}`;
    try { await sp.sendMeterEvent(c, id, premium); }
    catch (e) { if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ? WHERE key=?').run(premium, c.key); return { ok: false, reason: 'Metering failed: ' + e.message }; }
    const failed = Math.random() < PROFILES[agent.profile].fail;
    let payout = 0;
    if (failed) {
      try {
        const g = await sp.createCreditGrant(c, { id }, k.coverage);
        payout = g.cents;
        if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ? WHERE key=?').run(payout, c.key);
        logEvent(`as-${id}`, 'assure.claim_paid', `${agent.name} failed "${k.kind}". Claim of $${(payout / 100).toFixed(2)} paid to ${c.name}`);
      } catch (e) { logEvent(`as-${id}`, 'assure.claim_error', 'Claim payout failed: ' + e.message); }
    }
    db.prepare('INSERT INTO as_actions(id,customer_key,agent_id,kind,coverage_cents,rate,premium_cents,failed,payout_cents,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, c.key, agent.id, k.kind, k.coverage, rate, premium, failed ? 1 : 0, payout, nowIso());
    return { ok: true, premium, failed, payout, rate };
  }

  const sims = new Set();
  app.post('/api/as/simulate', (req, res) => {
    const c = getCustomer(String(req.body.customerKey || ''));
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    if (!canManage(c, req)) return res.status(403).json({ error: 'Log in as this client first.' });
    if (sims.has(c.key)) return res.status(409).json({ error: 'Already running.' });
    seed(c.key);
    const agents = db.prepare('SELECT * FROM as_agents WHERE customer_key=?').all(c.key);
    const total = Math.min(90, Math.max(9, Math.round(Number(req.body.actions) || 60)));
    sims.add(c.key);
    (async () => {
      try { for (let i = 0; i < total; i++) { await act(c, agents[i % agents.length], Math.floor(Math.random() * KINDS.length)); await new Promise((r) => setTimeout(r, 250)); } }
      finally { sims.delete(c.key); }
    })();
    res.json({ started: true, actions: total });
  });

  app.get('/api/as/state', async (req, res) => {
    try {
      const op = isOperator(req), u = currentUser(req), guest = cookies(req).om_guest === '1';
      const all = db.prepare('SELECT * FROM customers ORDER BY rowid').all();
      const list = op ? all : (u ? [u] : (guest ? all.filter((c) => !c.token) : []));
      if (!list.length) return res.status(401).json({ error: 'Not signed in' });
      const c = list.find((x) => x.key === req.query.customerKey) || list[0];
      seed(c.key);
      const agents = db.prepare('SELECT * FROM as_agents WHERE customer_key=? ORDER BY rowid').all(c.key).map((a) => {
        const t = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(failed),0) f, COALESCE(SUM(premium_cents),0) p, COALESCE(SUM(payout_cents),0) y FROM as_actions WHERE agent_id=?').get(a.id);
        const hist = db.prepare('SELECT rate FROM as_actions WHERE agent_id=? ORDER BY rowid').all(a.id).map((r) => r.rate);
        return { id: a.id, name: a.name, actions: t.n, fails: t.f, premium_cents: t.p, claims_cents: t.y, quote_rate: rateFor(a.id), history: hist };
      });
      const tot = db.prepare('SELECT COALESCE(SUM(premium_cents),0) p, COALESCE(SUM(payout_cents),0) y, COUNT(*) n FROM as_actions WHERE customer_key=?').get(c.key);
      const recent = db.prepare('SELECT x.*, a.name agent FROM as_actions x JOIN as_agents a ON a.id=x.agent_id WHERE x.customer_key=? ORDER BY x.rowid DESC LIMIT 14').all(c.key);
      let invoice = null; try { invoice = await sp.upcomingInvoice(c); } catch (e) { invoice = { error: e.message }; }
      res.json({ mode: sp.mode, me: u ? { email: u.email } : null, operator: op, customers: list.map((x) => ({ key: x.key, name: x.name })),
        customer: { key: c.key, name: c.name, prepaid: !!c.prepaid, wallet_cents: Math.round(c.wallet_cents || 0) },
        agents, totals: { premiums_cents: tot.p, claims_cents: tot.y, actions: tot.n }, recent, invoice, running: sims.has(c.key), kinds: KINDS });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
};
