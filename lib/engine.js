// The "AI labelling team" and the client's quality check.
// QC = agreement with the client's own gold set. A label that fails QC can never be metered.
const INTENTS = ['billing', 'refund', 'shipping', 'account', 'technical'];

const GOLD = [
  ['I was charged twice for my order this month', 'billing'],
  ['Please send me an invoice for last quarter', 'billing'],
  ['My card was declined but I still got an email receipt', 'billing'],
  ['Why did my plan price go up?', 'billing'],
  ['Can I switch to annual billing?', 'billing'],
  ['I want my money back for the damaged item', 'refund'],
  ['How do I return these shoes?', 'refund'],
  ['Refund still has not arrived after 10 days', 'refund'],
  ['Cancel my order and refund me', 'refund'],
  ['The product is not as described, I want a refund', 'refund'],
  ['Where is my parcel? Tracking has not moved', 'shipping'],
  ['Can you ship to Canada?', 'shipping'],
  ['My package arrived at the wrong address', 'shipping'],
  ['How long does express delivery take?', 'shipping'],
  ['Courier says delivered but I have nothing', 'shipping'],
  ['I cannot log in to my account', 'account'],
  ['Please delete my account and data', 'account'],
  ['How do I change my email address?', 'account'],
  ['I never received the password reset email', 'account'],
  ['Add a second user to my workspace', 'account'],
  ['The app crashes when I open settings', 'technical'],
  ['Export to CSV gives an empty file', 'technical'],
  ['API returns 500 on every request', 'technical'],
  ['Dashboard charts will not load', 'technical'],
  ['Mobile app freezes on the checkout screen', 'technical'],
  ['I was billed after I cancelled', 'billing'],
  ['Item arrived broken, please refund', 'refund'],
  ['Order stuck in processing for a week', 'shipping'],
  ['Two-factor codes are not arriving', 'account'],
  ['Webhook deliveries are timing out', 'technical'],
].map(([text, gold], i) => ({ id: i, text, gold }));

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function rng(seed) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Simulated AI labeller. Deterministic per (customer, item, run) so demos are repeatable.
function labelItem(customer, item, runNo) {
  const r = rng(hash(`${customer.key}:${item.id}:${runNo}`));
  let label = item.gold;
  if (r() > customer.accuracy) {
    const others = INTENTS.filter((x) => x !== item.gold);
    label = others[Math.floor(r() * others.length)];
  }
  const cost_cents = +((0.8 + r() * 0.4) * customer.cost_mult).toFixed(3); // simulated token + tool cost
  return { label, cost_cents };
}

// The customer's QC rule. Swap in an LLM judge here if you want; the contract is the same.
function judge(item, label) {
  return label === item.gold ? 'pass' : 'fail';
}

module.exports = { GOLD, labelItem, judge };
