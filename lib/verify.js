// Real deliverable verification: fetch a live page and run hard, objective SEO checks.
// A deliverable is billable only if EVERY check passes. Each check returns its evidence.
const dns = require('dns').promises;
const net = require('net');

const MAX_BYTES = 1.5 * 1024 * 1024;
const TIMEOUT_MS = 9000;
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_URLS === '1'; // tests only

function isPrivateIp(ip) {
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    return l === '::1' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || l.startsWith('::ffff:127.') || l === '::';
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// The server fetches whatever URL a visitor types, so it must never reach private networks.
async function assertPublic(u) {
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https URLs are allowed.');
  if (ALLOW_PRIVATE) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addrs;
  try { addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }); }
  catch (e) { throw new Error('Could not find that domain. Check the URL.'); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('That address is not publicly reachable.');
}

async function fetchPage(rawUrl) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`); } catch (e) { throw new Error('That is not a valid URL.'); }
  for (let hop = 0; hop < 4; hop++) {
    await assertPublic(u);
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(u, { redirect: 'manual', signal: ctl.signal,
        headers: { 'user-agent': 'OutcomeMeterVerifier/1.0 (+deliverable QC)', accept: 'text/html,application/xhtml+xml' } });
    } catch (e) { clearTimeout(t); throw new Error(e.name === 'AbortError' ? 'The page took too long to respond.' : `Could not fetch the page (${e.cause && e.cause.code || e.message}).`); }
    clearTimeout(t);
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { u = new URL(res.headers.get('location'), u); continue; }
    let html = '';
    const reader = res.body.getReader(); let size = 0; const parts = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length; parts.push(Buffer.from(value));
      if (size > MAX_BYTES) { await reader.cancel(); break; }
    }
    html = Buffer.concat(parts).toString('utf8');
    return { status: res.status, finalUrl: u.toString(), html, contentType: res.headers.get('content-type') || '' };
  }
  throw new Error('Too many redirects.');
}

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
const strip = (s) => decode(s.replace(/<[^>]*>/g, ' '));
const attr = (tag, name) => { const m = tag.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i')); return m ? (m[2] !== undefined ? m[2] : m[3]) : null; };
const metas = (html) => (html.match(/<meta\b[^>]*>/gi) || []);

// The client's agreed standard. Every field has a safe default and is clamped, so bad input can never break a check.
const DEFAULT_RULES = { titleMin: 30, titleMax: 65, metaMin: 70, metaMax: 160, altPct: 90, singleH1: true, requireCanonical: true, requireIndexable: true, requireSchema: true, keywords: '' };
function normalizeRules(r) {
  r = r && typeof r === 'object' ? r : {};
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
  const bool = (v, d) => (typeof v === 'boolean' ? v : d);
  const out = {
    titleMin: num(r.titleMin, DEFAULT_RULES.titleMin, 1, 200), titleMax: num(r.titleMax, DEFAULT_RULES.titleMax, 1, 200),
    metaMin: num(r.metaMin, DEFAULT_RULES.metaMin, 1, 400), metaMax: num(r.metaMax, DEFAULT_RULES.metaMax, 1, 400),
    altPct: num(r.altPct, DEFAULT_RULES.altPct, 0, 100),
    singleH1: bool(r.singleH1, true), requireCanonical: bool(r.requireCanonical, true),
    requireIndexable: bool(r.requireIndexable, true), requireSchema: bool(r.requireSchema, true),
    keywords: String(r.keywords || '').slice(0, 120),
  };
  if (out.titleMin > out.titleMax) [out.titleMin, out.titleMax] = [out.titleMax, out.titleMin];
  if (out.metaMin > out.metaMax) [out.metaMin, out.metaMax] = [out.metaMax, out.metaMin];
  return out;
}

function runChecks(page, keyword, rulesIn) {
  const R = normalizeRules(rulesIn);
  const html = page.html;
  const checks = [];
  const FIX = {
    status: 'Make the page return HTTP 200 (fix the redirect, error or missing page).',
    title: `Rewrite the <title> to ${R.titleMin}-${R.titleMax} characters, with the main keyword near the start.`,
    meta: `Add or rewrite the meta description to ${R.metaMin}-${R.metaMax} characters.`,
    h1: R.singleH1 ? 'Keep exactly one <h1> on the page; turn the extra ones into <h2>.' : 'Add an <h1> heading.',
    canonical: 'Add <link rel="canonical" href="the page URL"> in the <head>.',
    indexable: 'Remove the noindex directive from the robots meta tag or header.',
    schema: 'Add valid JSON-LD structured data (for example Product, Article or Organization).',
    alt: `Add descriptive alt text to images until at least ${R.altPct}% have it.`,
    keyword: 'Put the target keyword in both the title and the H1.',
  };
  const add = (id, label, pass, evidence) => checks.push({ id, label, pass: !!pass, evidence, ...(pass || !FIX[id] ? {} : { fix: FIX[id] }) });

  add('status', 'Page returns HTTP 200', page.status === 200, `HTTP ${page.status}`);

  const tm = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = tm ? strip(tm[1]) : '';
  add('title', `Title is ${R.titleMin} to ${R.titleMax} characters`, title.length >= R.titleMin && title.length <= R.titleMax, title ? `${title.length} chars: "${title.slice(0, 70)}"` : (tm ? 'Title tag is present but empty' : 'No title tag in the page HTML'));

  const md = metas(html).find((m) => (attr(m, 'name') || '').toLowerCase() === 'description');
  const desc = md ? decode(attr(md, 'content') || '') : '';
  add('meta', `Meta description is ${R.metaMin} to ${R.metaMax} characters`, desc.length >= R.metaMin && desc.length <= R.metaMax, desc ? `${desc.length} chars` : 'No meta description');

  const h1s = (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) || []).map(strip).filter(Boolean);
  add('h1', R.singleH1 ? 'Exactly one H1' : 'At least one H1', R.singleH1 ? h1s.length === 1 : h1s.length >= 1, `${h1s.length} H1 found${h1s[0] ? `: "${h1s[0].slice(0, 60)}"` : ''}`);

  const canon = (html.match(/<link\b[^>]*>/gi) || []).find((l) => (attr(l, 'rel') || '').toLowerCase().split(/\s+/).includes('canonical'));
  const canonHref = canon ? attr(canon, 'href') : null;
  if (R.requireCanonical) add('canonical', 'Canonical URL is set', !!canonHref, canonHref ? canonHref.slice(0, 80) : 'No canonical link');

  const robots = metas(html).find((m) => (attr(m, 'name') || '').toLowerCase() === 'robots');
  const robotsVal = robots ? (attr(robots, 'content') || '').toLowerCase() : '';
  if (R.requireIndexable) add('indexable', 'Page is indexable (no noindex)', !/noindex/.test(robotsVal), robotsVal ? `robots: ${robotsVal}` : 'No robots restriction');

  const blocks = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const types = []; let bad = 0;
  for (const b of blocks) {
    try {
      const j = JSON.parse(b.trim());
      const walk = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) return n.forEach(walk); if (n['@type']) types.push([].concat(n['@type']).join('/')); if (n['@graph']) walk(n['@graph']); };
      walk(j);
    } catch (e) { bad++; }
  }
  if (R.requireSchema) add('schema', 'Valid JSON-LD schema present', blocks.length > 0 && bad === 0 && types.length > 0,
    blocks.length ? `${blocks.length} block(s), types: ${types.join(', ') || 'none'}${bad ? `, ${bad} invalid` : ''}` : 'No JSON-LD found');

  const imgs = html.match(/<img\b[^>]*>/gi) || [];
  // alt="" is the correct markup for decorative images, so only a MISSING alt attribute counts as a fault.
  const withAlt = imgs.filter((i) => attr(i, 'alt') !== null).length;
  add('alt', `At least ${R.altPct}% of images have an alt attribute`, imgs.length === 0 || withAlt / imgs.length >= R.altPct / 100, imgs.length ? `${withAlt}/${imgs.length} images have an alt attribute` : 'No images');

  const kws = (keyword || R.keywords || '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean);
  if (kws.length) {
    const inTitle = kws.some((k) => title.toLowerCase().includes(k)), inH1 = kws.some((k) => h1s.some((h) => h.toLowerCase().includes(k)));
    add('keyword', `A target keyword (${kws.join(' / ')}) is in the title and H1`, inTitle && inH1, `title: ${inTitle ? 'yes' : 'no'}, H1: ${inH1 ? 'yes' : 'no'}`);
  }
  return checks;
}

async function verifyUrl(rawUrl, keyword, rules) {
  const page = await fetchPage(rawUrl);
  const checks = runChecks(page, keyword, rules);
  return { url: page.finalUrl, checks, passed: checks.every((c) => c.pass), score: `${checks.filter((c) => c.pass).length}/${checks.length}` };
}

module.exports = { verifyUrl, runChecks, normalizeRules, DEFAULT_RULES };
