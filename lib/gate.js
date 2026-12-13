// Spendgate: a spend firewall and usage meter for AI agents.
// Every agent call is metered to Stripe (value = cost in cents) and checked against the agent's budget,
// a loop detector and the client's prepaid wallet BEFORE it goes through.
// The upstream model is simulated here (illustrative rates); a real deployment would proxy the model API.
const crypto = require('crypto');

const RATES = { fast: 1, smart: 5, vision: 12 }; // cents per 1,000 tokens (illustrative)
const BURST_LIMIT = 12, BURST_WINDOW_MS = 5000;   // more than 12 calls in 5 seconds counts as a runaway loop
const keyHash = (k) => crypto.createHash('sha256').update('om-agentkey:' + k).digest('hex');
const nowIso = () => new Date().toISOString();

module.exports = function mountGate(app, d) {
  const { db, sp, getCustomer, canManage, cookies, isOperator, currentUser, logEvent } = d;
  const RUN = Date.now().toString(36);
  const costOf = (model, tokens) => Math.max(1, Math.ceil((tokens / 1000) * RATES[model]));
  const agentRow = (id) => db.prepare('SELECT * FROM agents WHERE id=?').get(id);
  const newKey = () => 'sg_key_' + crypto.randomBytes(18).toString('hex');

  function record(a, model, tokens, cost, status, reason) {
    db.prepare('INSERT INTO calls(id,agent_id,customer_key,model,tokens,cost_cents,status,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(`${a.id}-${RUN}-${Math.random().toString(36).slice(2, 10)}`, a.id, a.customer_key, model, tokens, cost, status, reason || null, nowIso());
  }
  const blocked = (a, model, tokens, cost, reason, pause) => {
    if (pause) {
      db.prepare('UPDATE agents SET paused=1, pause_reason=? WHERE id=?').run(reason, a.id);
      logEvent(`gate-${a.id}-${Date.now()}`, 'gate.agent_paused', `${a.name} paused: ${reason}`);
    }
    record(a, model, tokens, cost, 'blocked', reason);
    return { code: 402, body: { blocked: true, reason, agent: a.name, would_have_cost_cents: cost } };
  };

  // The firewall. Reserve the spend first (so concurrent calls cannot overshoot), then meter it to Stripe.
  async function callAgent(agentId, model, tokens) {
    const a = agentRow(agentId);
    if (!a) return { code: 404, body: { error: 'Unknown agent' } };
    if (!RATES[model]) return { code: 400, body: { error: 'model must be one of: ' + Object.keys(RATES).join(', ') } };
    tokens = Math.min(200000, Math.max(1, Math.round(Number(tokens) || 1000)));
    const cost = costOf(model, tokens);
    const c = getCustomer(a.customer_key);
    if (a.paused) return blocked(a, model, tokens, cost, a.pause_reason || 'Agent is paused', false);
    const recent = db.prepare("SELECT COUNT(*) n FROM calls WHERE agent_id=? AND status='ok' AND created_at > ?").get(a.id, new Date(Date.now() - BURST_WINDOW_MS).toISOString()).n;
    if (recent >= BURST_LIMIT) return blocked(a, model, tokens, cost, `Loop detected: ${recent} calls in ${BURST_WINDOW_MS / 1000} seconds`, true);
    if (a.spent_cents + cost > a.budget_cents) return blocked(a, model, tokens, cost, `Budget reached: $${(a.spent_cents / 100).toFixed(2)} of $${(a.budget_cents / 100).toFixed(2)}`, true);
    if (c.prepaid && c.wallet_cents < cost) return blocked(a, model, tokens, cost, 'Wallet empty. Top up to resume', false);
    db.prepare('UPDATE agents SET spent_cents = spent_cents + ? WHERE id=?').run(cost, a.id);
    if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents - ? WHERE key=?').run(cost, c.key);
    const callId = `${a.id}-${RUN}-${Math.random().toString(36).slice(2, 10)}`;
    try { await sp.sendMeterEvent(c, callId, cost); }
    catch (e) {
      db.prepare('UPDATE agents SET spent_cents = spent_cents - ? WHERE id=?').run(cost, a.id);
      if (c.prepaid) db.prepare('UPDATE customers SET wallet_cents = wallet_cents + ? WHERE key=?').run(cost, c.key);
      return { code: 502, body: { error: 'Metering failed, call not charged: ' + e.message } };
    }
    record(a, model, tokens, cost, 'ok', null);
    const fresh = agentRow(a.id);
    return { code: 200, body: { ok: true, cost_cents: cost, agent_spent_cents: fresh.spent_cents, agent_remaining_cents: fresh.budget_cents - fresh.spent_cents, model, tokens } };
  }

  const agentAuth = (req, res, next) => {
    const m = /^Bearer\s+(sg_key_[0-9a-f]{36})$/.exec(req.headers.authorization || '');
    const a = m && db.prepare('SELECT * FROM agents WHERE key_hash=?').get(keyHash(m[1]));
    if (!a) return res.status(401).json({ error: 'Missing or invalid agent key. Send Authorization: Bearer <key>.' });
    req.agent = a; next();
  };
  // What an agent (or the SDK in front of a model API) calls before and after every model request.
  app.post('/api/gate/call', agentAuth, async (req, res) => {
    try { const out = await callAgent(req.agent.id, String(req.body.model || 'fast'), req.body.tokens); res.status(out.code).json(out.body); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  function createAgent(customerKey, name, budgetCents) {
    const id = 'ag_' + crypto.randomBytes(5).toString('hex'), key = newKey();
    db.prepare('INSERT INTO agents(id,customer_key,name,key_hash,budget_cents,created_at) VALUES (?,?,?,?,?,?)').run(id, customerKey, name, keyHash(key), budgetCents, nowIso());
    return { id, key };
  }
  const own = (req, res) => {
    const a = agentRow(req.params.id);
    if (!a) { res.status(404).json({ error: 'Unknown agent' }); return null; }
    if (!canManage(getCustomer(a.customer_key), req)) { res.status(403).json({ error: 'Not your agent.' }); return null; }
    return a;
  };

  app.post('/api/gate/agents', (req, res) => {
    const c = getCustomer(String(req.body.customerKey || ''));
    if (!c) return res.status(404).json({ error: 'Unknown customer' });
    if (!canManage(c, req)) return res.status(403).json({ error: 'Log in as this client to add agents.' });
    const name = String(req.body.name || '').trim().slice(0, 40);
    const budget = Math.round(Number(req.body.budgetCents));
    if (!name) return res.status(400).json({ error: 'Give the agent a name.' });
    if (!(budget >= 10 && budget <= 100000)) return res.status(400).json({ error: 'Budget must be between $0.10 and $1,000.' });
    if (db.prepare('SELECT COUNT(*) n FROM agents WHERE customer_key=?').get(c.key).n >= 8) return res.status(400).json({ error: 'Up to 8 agents per client in this demo.' });
    const a = createAgent(c.key, name, budget);
    res.json({ id: a.id, apiKey: a.key, note: 'Shown once. Only a hash is stored.' });
  });
  app.post('/api/gate/agents/:id/key', (req, res) => {
    const a = own(req, res); if (!a) return;
    const key = newKey(); db.prepare('UPDATE agents SET key_hash=? WHERE id=?').run(keyHash(key), a.id);
    res.json({ apiKey: key, note: 'Shown once. The old key stops working.' });
  });
  app.post('/api/gate/agents/:id/pause', (req, res) => {
    const a = own(req, res); if (!a) return;
    db.prepare('UPDATE agents SET paused=1, pause_reason=? WHERE id=?').run('Paused by a person (kill switch)', a.id);
    logEvent(`gate-${a.id}-${Date.now()}`, 'gate.agent_paused', `${a.name} paused by a person`);
    res.json({ ok: true });
  });
  app.post('/api/gate/agents/:id/resume', (req, res) => {
    const a = own(req, res); if (!a) return;
    if (a.spent_cents >= a.budget_cents) return res.status(400).json({ error: 'Budget is used up. Raise the budget first.' });
    db.prepare('UPDATE agents SET paused=0, pause_reason=NULL WHERE id=?').run(a.id);
    res.json({ ok: true });
  });
  app.post('/api/gate/agents/:id/budget', (req, res) => {
    const a = own(req, res); if (!a) return;
    const budget = Math.round(Number(req.body.budgetCents));
    if (!(budget >= 10 && budget <= 100000)) return res.status(400).json({ error: 'Budget must be between $0.10 and $1,000.' });
    db.prepare('UPDATE agents SET budget_cents=? WHERE id=?').run(budget, a.id);
    if (a.paused && /^Budget reached/.test(a.pause_reason || '') && budget > a.spent_cents) db.prepare('UPDATE agents SET paused=0, pause_reason=NULL WHERE id=?').run(a.id);
    res.json({ ok: true });
  });

  // Demo: a runaway agent that keeps calling a model in a loop. It does not stop when it is blocked, like a real bug would.
  const sims = new Set();
  app.post('/api/gate/agents/:id/simulate', (req, res) => {
    const a = own(req, res); if (!a) return;
    if (sims.has(a.id)) return res.status(409).json({ error: 'That agent is already running.' });
    // "steady": a busy agent doing big jobs at a normal pace, until its budget (or the wallet) runs out.
    // "loop": a bug that hammers the model many times a second, which the loop detector should catch.
    const loop = req.body.mode === 'loop';
    const calls = loop ? 40 : 60, delay = loop ? 60 : 500, model = 'smart';
    sims.add(a.id);
    (async () => {
      try { for (let i = 0; i < calls; i++) { await callAgent(a.id, model, loop ? 800 + Math.floor(Math.random() * 1200) : 4000 + Math.floor(Math.random() * 5000)); await new Promise((r) => setTimeout(r, delay)); } }
      finally { sims.delete(a.id); }
    })();
    res.json({ started: true, calls });
  });

  app.get('/api/gate/state', async (req, res) => {
    try {
      const op = isOperator(req), u = currentUser(req), guest = cookies(req).om_guest === '1';
      const all = db.prepare('SELECT * FROM customers ORDER BY rowid').all();
      const list = op ? all : (u ? [u] : (guest ? all.filter((c) => !c.token) : []));
      if (!list.length) return res.status(401).json({ error: 'Not signed in' });
      const c = list.find((x) => x.key === req.query.customerKey) || list[0];
      if (!db.prepare('SELECT 1 FROM agents WHERE customer_key=?').get(c.key)) {
        createAgent(c.key, 'Support bot', 500); createAgent(c.key, 'Research agent', 2000); // starter agents
      }
      const agents = db.prepare('SELECT * FROM agents WHERE customer_key=? ORDER BY rowid').all(c.key).map((a) => ({
        id: a.id, name: a.name, budget_cents: a.budget_cents, spent_cents: a.spent_cents, paused: !!a.paused, pause_reason: a.pause_reason,
        running: sims.has(a.id),
        calls: db.prepare("SELECT COUNT(*) n FROM calls WHERE agent_id=? AND status='ok'").get(a.id).n,
        blocked: db.prepare("SELECT COUNT(*) n FROM calls WHERE agent_id=? AND status='blocked'").get(a.id).n }));
      const t = db.prepare("SELECT COALESCE(SUM(CASE WHEN status='ok' THEN cost_cents END),0) spent, COALESCE(SUM(CASE WHEN status='ok' THEN 1 END),0) ok, COALESCE(SUM(CASE WHEN status='blocked' THEN 1 END),0) blocked, COALESCE(SUM(CASE WHEN status='blocked' THEN cost_cents END),0) prevented FROM calls WHERE customer_key=?").get(c.key);
      const recent = db.prepare('SELECT calls.*, agents.name agent FROM calls JOIN agents ON agents.id=calls.agent_id WHERE calls.customer_key=? ORDER BY calls.rowid DESC LIMIT 25').all(c.key);
      let invoice = null; try { invoice = await sp.upcomingInvoice(c); } catch (e) { invoice = { error: e.message }; }
      const events = db.prepare("SELECT * FROM events ORDER BY rowid DESC LIMIT 8").all();
      res.json({ mode: sp.mode, me: u ? { email: u.email, key: u.key } : null, operator: op, rates: RATES, burst: { limit: BURST_LIMIT, seconds: BURST_WINDOW_MS / 1000 },
        customers: list.map((x) => ({ key: x.key, name: x.name })),
        customer: { key: c.key, name: c.name, active: !!c.active, prepaid: !!c.prepaid, wallet_cents: Math.round(c.wallet_cents || 0), cur: c.currency || 'usd' },
        agents, totals: { spent_cents: t.spent, ok: t.ok, blocked: t.blocked, prevented_cents: t.prevented }, recent, invoice, events });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
};
