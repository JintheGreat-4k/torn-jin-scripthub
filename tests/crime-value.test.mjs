import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSource } from './helpers/load-source.mjs';

const L = loadSource('src/modules/crime-value/logic.js', ['crimeOf', 'parseItems', 'parseEntry', 'emptyState', 'addEntry',
  'rangeStart', 'syncLog', 'summarize', 'sortRows', 'crimeFromHref', 'fingerprint', 'fmtMoney', 'PAGE_SIZE']);

const entry = (id, timestamp, title, data) => ({ id: String(id), timestamp, details: { id: 1, title, category: 'Crimes' }, data, params: {} });
const prices = { 819: ['Thing', 1000], 7: ['Untradable', 0] };

test('crimeOf maps known phrases, falls back to Other, honours overrides', () => {
  assert.equal(L.crimeOf('shoplifting from the Jewelry Store'), 'Shoplifting');
  assert.equal(L.crimeOf('selling counterfeit DVDs'), 'Bootlegging');
  assert.equal(L.crimeOf('copying DVDs'), 'Bootlegging');
  assert.equal(L.crimeOf('installing a skimmer at a gas station'), 'Card Skimming');
  assert.equal(L.crimeOf('something new'), 'Other');
  assert.equal(L.crimeOf('something new', { 'something new': 'Arson' }), 'Arson');
});

test('parseItems / parseEntry', () => {
  assert.deepEqual(L.parseItems({ 819: 2 }), { 819: 2 });
  assert.deepEqual(L.parseItems([{ id: 5, qty: 3 }, { id: 5 }]), { 5: 4 });
  assert.deepEqual(L.parseItems(undefined), {});
  assert.equal(L.parseEntry(entry(1, 1, 'Crime skill level up', { skill: 5 })), null);
  assert.equal(L.parseEntry(entry(1, 1, 'Crime critical fail money loss', { nerve: 2, crime_action: 'x' })).outcome, 'crit');
  assert.equal(L.parseEntry(entry(1, 1, 'Crime fail', { nerve: 2, crime_action: 'x' })).outcome, 'fail');
});

test('summarize: failures cost nerve, losses are deducted, items use market value', () => {
  const s = L.emptyState('k');
  const day = 86400 * 100;
  L.addEntry(s, entry(1, day, 'Crime success money gain (new)', { nerve: 4, crime_action: 'copying DVDs', money_gained: 700 }));
  L.addEntry(s, entry(2, day, 'Crime success item gain (new)', { nerve: 4, crime_action: 'selling counterfeit DVDs', items_gained: { 819: 2, 7: 1 } }));
  L.addEntry(s, entry(3, day, 'Crime critical fail money loss', { nerve: 2, crime_action: 'copying DVDs', money_lost: 200 }));
  L.addEntry(s, entry(4, day - 1, 'Crime success', { nerve: 9, crime_action: 'copying DVDs' }));
  const [r] = L.summarize(s, day, prices, {});
  assert.equal(r.name, 'Bootlegging');
  assert.equal(r.value, 2500);
  assert.equal(r.nerve, 10);
  assert.equal(r.perNerve, 250);
  assert.equal(r.attempts, 3);
  assert.equal(r.crit, 1);
  assert.deepEqual(r.unpriced, ['1× Untradable']);
  assert.equal(r.actions.length, 2);
  assert.equal(L.summarize(s, 0, prices, {})[0].nerve, 19);
});

// Simulated /v2/user/log: newest first, inclusive from/to, exclusive nanostamp cursor.
function fakeApi(log, { nano = true, failAt } = {}) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async fetchPage({ from = 0, to = Infinity, nanostamp }) {
      if (++calls === failAt) throw new Error('boom');
      const sorted = [...log].sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);
      const start = nanostamp ? sorted.findIndex((e) => e.id === nanostamp) + 1 : 0;
      const page = sorted.slice(start).filter((e) => e.timestamp >= from && e.timestamp <= to).slice(0, L.PAGE_SIZE);
      return { log: page, nanostamp: nano && page.length ? page[page.length - 1].id : undefined };
    },
  };
}
const many = (n, firstId = 1) => Array.from({ length: n }, (_, i) =>
  entry(firstId + i, 1000 + Math.floor((firstId + i) / 3), 'Crime success', { nerve: 1, crime_action: 'copying DVDs' }));
const nerveOf = (s) => L.summarize(s, 0, prices, {}).reduce((a, r) => a + r.nerve, 0);

for (const nano of [true, false]) {
  test(`syncLog counts every entry exactly once (nanostamp: ${nano})`, async () => {
    const log = many(350);
    const s = L.emptyState('k');
    await L.syncLog(s, 0, { fetchPage: fakeApi(log, { nano }).fetchPage, commit() {} });
    assert.equal(nerveOf(s), 350);
    assert.equal(s.done, true);
    log.push(...many(250, 351));                       // 351 shares its second with already counted entries
    await L.syncLog(s, 0, { fetchPage: fakeApi(log, { nano }).fetchPage, commit() {} });
    assert.equal(nerveOf(s), 600);
    await L.syncLog(s, 0, { fetchPage: fakeApi(log, { nano }).fetchPage, commit() {} });
    assert.equal(nerveOf(s), 600);
  });
}

test('syncLog resumes from the last commit after an error', async () => {
  const log = many(500);
  let saved = JSON.stringify(L.emptyState('k'));
  const commit = (s) => { saved = JSON.stringify(s); };
  await assert.rejects(L.syncLog(JSON.parse(saved), 0, { fetchPage: fakeApi(log, { failAt: 3 }).fetchPage, commit }));
  log.push(...many(150, 501));
  await assert.rejects(L.syncLog(JSON.parse(saved), 0, { fetchPage: fakeApi(log, { failAt: 2 }).fetchPage, commit }));
  const s = JSON.parse(saved);
  await L.syncLog(s, 0, { fetchPage: fakeApi(log).fetchPage, commit });
  assert.equal(nerveOf(s), 650);
});

test('syncLog stops at the range start and extends later', async () => {
  const log = many(500);
  const api = fakeApi(log);
  const s = L.emptyState('k');
  await L.syncLog(s, 1000 + 130, { fetchPage: api.fetchPage, commit() {} });
  assert.ok(api.calls < 5 && !s.done);
  await L.syncLog(s, 0, { fetchPage: api.fetchPage, commit() {} });
  assert.equal(nerveOf(s), 500);
});

test('helpers', () => {
  assert.equal(L.rangeStart(0, 1e9), 0);
  assert.equal(L.rangeStart(1, 86400 * 5 + 10), 86400 * 5);
  assert.equal(L.crimeFromHref('/page.php?sid=crimes#/searchforcash'), 'Search for Cash');
  assert.equal(L.crimeFromHref('#/card-skimming'), 'Card Skimming');
  assert.equal(L.crimeFromHref('#/foo'), null);
  assert.equal(L.fmtMoney(1234), '$1,234');
  assert.equal(L.fmtMoney(-12345), '-$12.3k');
  assert.equal(L.fmtMoney(999999), '$1.00m');
  assert.equal(L.fmtMoney(null), '–');
  assert.deepEqual(L.sortRows([{ a: null }, { a: 1 }, { a: 2 }], 'a', -1).map((r) => r.a), [2, 1, null]);
  assert.notEqual(L.fingerprint('a'), L.fingerprint('b'));
});
