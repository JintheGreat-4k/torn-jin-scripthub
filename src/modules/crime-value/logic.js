// Crime Value – pure logic (no DOM, no ctx): log parsing, aggregation, log paging, formatting.

const PAGE_SIZE = 100;
const DAY = 86400;
const OTHER = 'Other';

// Order matters: the first match wins ("counterfeit DVDs" is Bootlegging, not Forgery).
// The API does not say which crime a log entry belongs to, only a phrase such as
// "shoplifting from the Jewelry Store". Unknown phrases end up in "Other" and can be assigned in the UI.
const CRIME_PATTERNS = [
  ['Card Skimming', /skimm|card details/i],
  ['Bootlegging', /\bdvds?\b|bootleg|online store/i],
  ['Shoplifting', /shoplift/i],
  ['Pickpocketing', /pickpocket/i],
  ['Burglary', /burgl/i],
  ['Graffiti', /graffiti|spray/i],
  ['Hustling', /hustl|\bshill/i],
  ['Arson', /arson|\bignit|setting fire|\btorching/i],
  ['Disposal', /\bdispos|abandoning|\bburying|dissolving/i],
  ['Cracking', /\bcracking|brute.?forc/i],
  ['Forgery', /\bforg(e|ing)|counterfeit/i],
  ['Scamming', /scam|spam|phish/i],
  ['Search for Cash', /\bsearch/i],
];
const CRIMES = ['Search for Cash', 'Bootlegging', 'Graffiti', 'Shoplifting', 'Pickpocketing', 'Card Skimming',
  'Burglary', 'Hustling', 'Disposal', 'Cracking', 'Forgery', 'Scamming', 'Arson'];

function crimeOf(action, overrides) {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, action)) return overrides[action];
  const hit = CRIME_PATTERNS.find(([, re]) => re.test(action));
  return hit ? hit[0] : OTHER;
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

// Item payloads look like {"819": 2}; lists of {id, qty|quantity|amount} are accepted as well.
function parseItems(v) {
  const out = {};
  const add = (id, q) => { if (id != null && num(q)) out[id] = (out[id] || 0) + num(q); };
  if (Array.isArray(v)) v.forEach((i) => i && add(i.id, i.qty ?? i.quantity ?? i.amount ?? 1));
  else if (v && typeof v === 'object') Object.entries(v).forEach(([id, q]) => add(id, q));
  return out;
}

// API log entry -> normalized crime event, or null if it is not a crime attempt / crime income.
function parseEntry(entry) {
  const d = (entry && entry.data) || {};
  const title = String((entry && entry.details && entry.details.title) || '');
  const hasNerve = d.nerve != null && Number.isFinite(Number(d.nerve));
  if (!d.crime_action && !(hasNerve && num(d.nerve) > 0)) return null;
  const outcome = /critical/i.test(title) ? 'crit' : /fail/i.test(title) ? 'fail' : /success/i.test(title) ? 'ok' : null;
  return {
    ts: entry.timestamp,
    action: String(d.crime_action || title).trim(),
    outcome,
    nerve: hasNerve ? num(d.nerve) : null,
    gained: num(d.money_gained),
    lost: num(d.money_lost),
    itemsGained: parseItems(d.items_gained),
    itemsLost: parseItems(d.items_lost),
  };
}

const emptyRow = () => ({ ok: 0, fail: 0, crit: 0, nerve: 0, noNerve: 0, gained: 0, lost: 0, ig: {}, il: {} });
const addItems = (to, from) => Object.entries(from).forEach(([id, q]) => { to[id] = (to[id] || 0) + q; });

// Sync state. Totals are kept per UTC day (= Torn day) and action, so item values can always be
// recalculated with current prices. Everything between `oldest` and `newest` is complete.
const emptyState = (fingerprint) => ({
  v: 1, fingerprint, newest: null, newestIds: [], oldest: null, cursor: null, lastIds: [], done: false, days: {},
});

function addEntry(state, entry) {
  const e = parseEntry(entry);
  if (!e) return;
  const day = Math.floor(e.ts / DAY);
  const actions = state.days[day] || (state.days[day] = {});
  const row = actions[e.action] || (actions[e.action] = emptyRow());
  if (e.outcome) row[e.outcome]++;
  if (e.nerve == null) row.noNerve++; else row.nerve += e.nerve;
  row.gained += e.gained;
  row.lost += e.lost;
  addItems(row.ig, e.itemsGained);
  addItems(row.il, e.itemsLost);
}

function markNewest(state, entries) {
  const max = entries.reduce((m, e) => Math.max(m, e.timestamp), state.newest || 0);
  const ids = entries.filter((e) => e.timestamp === max).map((e) => e.id);
  state.newestIds = max === state.newest ? state.newestIds.concat(ids) : ids;
  state.newest = max;
}

// First timestamp of a range of `days` Torn days including today; 0 = everything.
const rangeStart = (days, nowSec) => (days ? (Math.floor(nowSec / DAY) - days + 1) * DAY : 0);

// Brings `state` up to date: first everything newer than the last sync, then backwards until `target`.
// fetchPage({ from, to, nanostamp }) -> { log, nanostamp }, newest entry first.
// commit(state) is only called with a consistent state, so an aborted sync resumes without gaps/duplicates.
async function syncLog(state, target, { fetchPage, commit, alive = () => true }) {
  if (state.newest != null) {
    const seen = new Set(state.newestIds);
    const fresh = [];
    let q = { from: state.newest };
    for (;;) {
      const page = await fetchPage(q);
      if (!alive()) return state;
      const news = page.log.filter((e) => e.timestamp >= state.newest && !seen.has(e.id));
      news.forEach((e) => { seen.add(e.id); fresh.push(e); });
      if (!news.length || page.log.length < PAGE_SIZE) break;
      q = page.nanostamp ? { from: state.newest, nanostamp: page.nanostamp }
        : { from: state.newest, to: page.log[page.log.length - 1].timestamp };
    }
    if (fresh.length) {
      fresh.forEach((e) => addEntry(state, e));
      markNewest(state, fresh);
      commit(state);
    }
  }
  while (!state.done && (state.oldest == null || state.oldest >= target)) {
    const page = await fetchPage(state.cursor ? { nanostamp: state.cursor } : state.oldest != null ? { to: state.oldest } : {});
    if (!alive()) return state;
    const seen = new Set(state.lastIds);
    const news = page.log.filter((e) => !seen.has(e.id));
    if (!news.length) {
      state.done = true;
    } else {
      news.forEach((e) => addEntry(state, e));
      if (state.newest == null) markNewest(state, news);
      state.oldest = news.reduce((m, e) => Math.min(m, e.timestamp), Infinity);
      state.lastIds = page.log.map((e) => e.id);
      state.cursor = page.nanostamp || null;
    }
    commit(state);
  }
  return state;
}

// Per-crime rows (with their actions) for all days >= fromTs. prices: { itemId: [name, value] }.
function summarize(state, fromTs, prices, overrides) {
  const actions = new Map();
  for (const [day, rows] of Object.entries(state.days)) {
    if (day * DAY < fromTs) continue;
    for (const [name, r] of Object.entries(rows)) {
      if (!actions.has(name)) actions.set(name, emptyRow());
      const sum = actions.get(name);
      for (const k of ['ok', 'fail', 'crit', 'nerve', 'noNerve', 'gained', 'lost']) sum[k] += r[k];
      addItems(sum.ig, r.ig);
      addItems(sum.il, r.il);
    }
  }
  const crimes = new Map();
  for (const [name, r] of actions) {
    const crime = crimeOf(name, overrides);
    if (!crimes.has(crime)) crimes.set(crime, { raw: emptyRow(), actions: [] });
    const c = crimes.get(crime);
    for (const k of ['ok', 'fail', 'crit', 'nerve', 'noNerve', 'gained', 'lost']) c.raw[k] += r[k];
    addItems(c.raw.ig, r.ig);
    addItems(c.raw.il, r.il);
    c.actions.push(finishRow(name, r, prices));
  }
  return [...crimes].map(([name, c]) => ({ ...finishRow(name, c.raw, prices), actions: c.actions }));
}

function finishRow(name, r, prices) {
  const unpriced = [];
  const worth = (items) => Object.entries(items).reduce((a, [id, q]) => {
    const p = prices[id];
    if (!p || !p[1]) { unpriced.push(`${q}× ${p ? p[0] : 'item ' + id}`); return a; }
    return a + p[1] * q;
  }, 0);
  const items = worth(r.ig);
  const losses = r.lost + worth(r.il);
  const value = r.gained + items - losses;
  const attempts = r.ok + r.fail + r.crit;
  return {
    name, attempts, crit: r.crit, nerve: r.nerve, noNerve: r.noNerve, money: r.gained, items, losses, value, unpriced,
    success: attempts ? r.ok / attempts : null,
    perNerve: r.nerve ? value / r.nerve : null,
  };
}

function sortRows(rows, key, dir) {
  return [...rows].sort((a, b) => {
    const x = a[key], y = b[key];
    if (x == null || y == null) return (x == null) - (y == null);
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir;
  });
}

// Which crime does a link on the crimes page lead to? ("page.php?sid=crimes#/searchforcash")
function crimeFromHref(href) {
  const m = /#\/([a-z-]+)/i.exec(String(href || ''));
  if (!m) return null;
  const slug = m[1].toLowerCase().replace(/-/g, '');
  return CRIMES.find((c) => c.toLowerCase().replace(/ /g, '') === slug) || null;
}

// Short one-way fingerprint, used only to notice that a different API key is in use.
function fingerprint(s) {
  let h = 5381;
  for (const ch of String(s)) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return h.toString(36);
}

function fmtMoney(n) {
  if (n == null) return '–';
  const a = Math.abs(n);
  const [d, s] = a >= 999.95e6 ? [1e9, 'b'] : a >= 999.95e3 ? [1e6, 'm'] : a >= 1e4 ? [1e3, 'k'] : [1, ''];
  return (n < 0 ? '-$' : '$') + (s ? (a / d).toFixed(d === 1e3 ? 1 : 2) + s : Math.round(a).toLocaleString('en-US'));
}
const fmtInt = (n) => Math.round(n).toLocaleString('en-US');
const fmtPercent = (n) => (n == null ? '–' : (n * 100).toFixed(1) + '%');
