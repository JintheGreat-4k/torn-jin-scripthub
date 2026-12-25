// Crime Value – UI, API access and badges. Uses the helpers from logic.js (same module scope).

MODULE.start = (ctx) => {
  const STALE_MS = 5 * 60 * 1000;          // look for new log entries at most every 5 minutes
  const PRICES_MS = 12 * 60 * 60 * 1000;
  const REQUEST_GAP_MS = 1000;             // max. ~60 of Torn's 100 requests per minute
  const FEW_NERVE = 100;                   // below this the rate is mostly luck
  const { esc, store } = ctx;
  const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year'], [0, 'Everything']];
  const COLS = [
    { k: 'name', t: 'Crime', l: 1 },
    { k: 'perNerve', t: '$ / nerve' },
    { k: 'nerve', t: 'Nerve' },
    { k: 'attempts', t: 'Attempts' },
    { k: 'success', t: 'Success' },
    { k: 'crit', t: 'Crit. fails' },
    { k: 'money', t: 'Money' },
    { k: 'items', t: 'Items' },
    { k: 'losses', t: 'Losses' },
    { k: 'value', t: 'Net value' },
  ];

  let range = store.get('range', 30);
  let sortKey = store.get('sortKey', 'perNerve');
  let sortDir = store.get('sortDir', -1);
  let state = null;
  let prices = {};
  let busy = false;
  let rerun = false;
  let lastSync = 0;
  let lastRequest = 0;
  const expanded = new Set();
  const onCrimesPage = () => /sid=crimes/.test(location.search);
  const sleep = (ms) => new Promise((resolve) => ctx.setTimeout(resolve, ms));

  ctx.addStyle(`
  #jcv-panel{position:fixed;top:70px;left:50%;transform:translateX(-50%);z-index:999999;width:min(960px,97vw);max-height:82vh;
    display:none;flex-direction:column;background:#1b1b1b;color:#ddd;border:1px solid #444;border-radius:8px;
    box-shadow:0 8px 30px rgba(0,0,0,.6);font:12px Arial,sans-serif}
  #jcv-panel.open{display:flex}
  #jcv-head{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #333;flex-wrap:wrap}
  #jcv-head b{font-size:14px;color:#fff;margin-right:auto}
  #jcv-panel button,#jcv-panel select{background:#333;color:#ddd;border:1px solid #555;border-radius:4px;padding:3px 8px;cursor:pointer}
  #jcv-sum,#jcv-status{padding:6px 10px;border-bottom:1px solid #333;display:flex;gap:18px;flex-wrap:wrap;color:#aaa}
  #jcv-sum b{color:#fff}
  #jcv-status:empty{display:none}
  #jcv-status.err{color:#e88}
  #jcv-body{overflow:auto}
  #jcv-body table{width:100%;border-collapse:collapse}
  #jcv-body th{position:sticky;top:0;background:#262626;color:#ccc;text-align:right;padding:5px 6px;cursor:pointer;white-space:nowrap;border-bottom:1px solid #444}
  #jcv-body td{color:#ddd;padding:5px 6px;text-align:right;border-bottom:1px solid #2a2a2a;white-space:nowrap}
  #jcv-body th.l,#jcv-body td.l{text-align:left}
  #jcv-body th.sorted{color:#9f9}
  #jcv-body tr.crime{cursor:pointer}
  #jcv-body tr.crime:hover td{background:#242c24}
  #jcv-body tr.action td{background:#161616;color:#aaa}
  #jcv-body tr.action td.l{padding-left:24px;white-space:normal}
  #jcv-body tr.action select{padding:0 2px;margin-left:6px;font-size:11px}
  #jcv-body .rate{color:#9f9;font-weight:bold}
  #jcv-body .rate.neg{color:#e66}
  #jcv-body .rate.few{opacity:.55}
  #jcv-msg{padding:20px;text-align:center;color:#aaa}
  .jcv-badge{display:inline-block;margin:2px 4px;padding:1px 5px;border-radius:4px;background:#1f2b1f;color:#9f9;
    border:1px solid #3a5a3a;font:bold 11px Arial,sans-serif;pointer-events:none}
  `);
  const panel = ctx.mount(ctx.el(`
    <div id="jcv-panel">
      <div id="jcv-head">
        <b>🕵️ Crime Value</b>
        <select id="jcv-range" title="Time range">${RANGES.map(([d, t]) => `<option value="${d}">${t}</option>`).join('')}</select>
        <button id="jcv-reload" title="Load new log entries">⟳</button>
        <button id="jcv-key">API key…</button>
        <button id="jcv-close" title="Close">✕</button>
      </div>
      <div id="jcv-status"></div>
      <div id="jcv-sum"></div>
      <div id="jcv-body"></div>
    </div>`));
  const $ = (sel) => panel.querySelector(sel);
  const isOpen = () => panel.classList.contains('open');

  function open(o) {
    panel.classList.toggle('open', o);
    if (!o) return;
    loadStored();
    render();
    refresh(false);
  }
  ctx.addLauncher({ label: '🕵️ Crimes', title: 'Crime Value', onClick: () => open(!isOpen()) });
  $('#jcv-close').onclick = () => open(false);
  $('#jcv-reload').onclick = () => refresh(true);
  $('#jcv-key').onclick = () => ctx.openHub();
  $('#jcv-range').value = String(range);
  $('#jcv-range').onchange = (ev) => { range = +ev.target.value; store.set('range', range); render(); refresh(true); };

  function status(text, isError) {
    $('#jcv-status').textContent = text;
    $('#jcv-status').classList.toggle('err', !!isError);
  }

  // Uses the stored log totals, or starts over when a different API key (= maybe another player) is set.
  function loadStored() {
    const fp = fingerprint(ctx.getApiKey());
    const s = store.get('state', null);
    state = s && s.v === 1 && s.fingerprint === fp ? s : emptyState(fp);
    const p = store.get('prices', null);
    if (p) prices = p.items;
  }

  // One API request at a time, spaced out; waits and retries when Torn reports too many requests.
  async function call(path) {
    for (let attempt = 0; ; attempt++) {
      const wait = lastRequest + REQUEST_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequest = Date.now();
      try { return await ctx.api(path); } catch (e) {
        if (e.apiCode !== 5 || attempt >= 3 || !ctx.alive) throw e;
        status('Torn API: too many requests – waiting 20 seconds…');
        await sleep(20000);
      }
    }
  }

  async function loadPrices() {
    const p = store.get('prices', null);
    if (p && Date.now() - p.ts < PRICES_MS) { prices = p.items; return; }
    const data = await call('torn/?selections=items');
    prices = {};
    for (const [id, i] of Object.entries(data.items || {})) prices[id] = [i.name, i.market_value || 0];
    store.set('prices', { ts: Date.now(), items: prices });
  }

  async function categoryId() {
    let id = store.get('category', null);
    if (id != null) return id;
    const { logcategories } = await call('v2/torn/logcategories');
    const cat = (logcategories || []).find((c) => /^crimes?$/i.test(c.title));
    if (!cat) throw new Error('The Torn API lists no "Crimes" log category.');
    id = cat.id;
    store.set('category', id);
    return id;
  }

  function explain(e) {
    if (e.apiCode === 'NO_KEY') return e.message;
    if (e.apiCode === 16) return 'This API key may not read your log. Save a Full Access key (or a custom key with user → log) in the 🧩 Hub.';
    if (e.apiCode === 14) return 'Torn\'s daily read limit is reached. Loaded data is kept, loading continues tomorrow.';
    return e.message;
  }

  async function refresh(force) {
    if (busy) { rerun = rerun || force; return; }
    if (!force && Date.now() - lastSync < STALE_MS) return;
    busy = true;
    const key = ctx.getApiKey();
    const same = () => ctx.alive && ctx.getApiKey() === key;
    try {
      loadStored();
      status('Loading…');
      await loadPrices();
      const cat = await categoryId();
      if (!same()) return;
      await syncLog(state, rangeStart(range, Date.now() / 1000), {
        alive: same,
        async fetchPage(q) {
          const params = Object.entries(q).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join('');
          const r = await call(`v2/user/log?cat=${cat}&limit=${PAGE_SIZE}${params}`);
          return { log: r.log || [], nanostamp: r._metadata && r._metadata.nanostamp };
        },
        commit(s) {
          store.set('state', s);
          status(`Loading your crime log… back to ${new Date(s.oldest * 1000).toLocaleDateString()}`);
          render();
        },
      });
      if (!same()) return;
      status('');
    } catch (e) {
      if (ctx.alive) status('⚠ ' + explain(e), true);
    } finally {
      busy = false;
      lastSync = same() ? Date.now() : 0;    // also after errors: no retry storm
      if (ctx.alive) {
        render();
        if (rerun) { rerun = false; refresh(true); }
      }
    }
  }

  const overrides = () => store.get('overrides', {}) || {};
  const summary = () => (state ? summarize(state, rangeStart(range, Date.now() / 1000), prices, overrides()) : []);

  function render() {
    if (isOpen()) renderTable();
    renderBadges();
  }

  const rateCell = (r) => {
    const notes = [];
    if (r.nerve < FEW_NERVE) notes.push(`Only ${fmtInt(r.nerve)} nerve spent – not reliable yet`);
    if (r.noNerve) notes.push(`${r.noNerve} log entries without nerve information`);
    if (r.unpriced.length) notes.push('No market price, counted as $0: ' + r.unpriced.join(', '));
    const cls = `rate${r.perNerve < 0 ? ' neg' : ''}${r.nerve < FEW_NERVE ? ' few' : ''}`;
    return `<td class="${cls}" title="${esc(notes.join('\n'))}">${fmtMoney(r.perNerve)}${notes.length ? ' *' : ''}</td>`;
  };
  const cells = (r) => `${rateCell(r)}<td>${fmtInt(r.nerve)}</td><td>${fmtInt(r.attempts)}</td><td>${fmtPercent(r.success)}</td>
    <td>${fmtInt(r.crit)}</td><td>${fmtMoney(r.money)}</td><td>${fmtMoney(r.items)}</td><td>${fmtMoney(r.losses)}</td><td>${fmtMoney(r.value)}</td>`;

  function renderTable() {
    const rows = sortRows(summary(), sortKey, sortDir);
    const nerve = rows.reduce((a, r) => a + r.nerve, 0);
    const value = rows.reduce((a, r) => a + r.value, 0);
    $('#jcv-sum').innerHTML = `
      <span>All crimes: <b>${fmtMoney(nerve ? value / nerve : null)} / nerve</b></span>
      <span>Nerve spent: <b>${fmtInt(nerve)}</b></span>
      <span>Net value: <b>${fmtMoney(value)}</b></span>`;
    const body = $('#jcv-body');
    if (!rows.length) {
      body.innerHTML = `<div id="jcv-msg">${busy ? 'Loading…' : 'No crimes found in this time range.'}</div>`;
      return;
    }
    const picker = (action, crime) => `<select data-action="${esc(action)}" title="Assign to another crime">${
      [...CRIMES, OTHER].map((c) => `<option${c === crime ? ' selected' : ''}>${c}</option>`).join('')}</select>`;
    const head = COLS.map((c) => `<th data-k="${c.k}" class="${c.l ? 'l' : ''}${c.k === sortKey ? ' sorted' : ''}">${c.t}${c.k === sortKey ? (sortDir < 0 ? ' ▼' : ' ▲') : ''}</th>`).join('');
    body.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${rows.map((r) => {
      const isExpanded = expanded.has(r.name);
      return `<tr class="crime" data-crime="${esc(r.name)}"><td class="l">${isExpanded ? '▾' : '▸'} <b>${esc(r.name)}</b></td>${cells(r)}</tr>${
        isExpanded ? sortRows(r.actions, sortKey, sortDir).map((a) => `<tr class="action"><td class="l">${esc(a.name)}${picker(a.name, r.name)}</td>${cells(a)}</tr>`).join('') : ''}`;
    }).join('')}</tbody></table>`;
    body.querySelectorAll('th').forEach((th) => {
      th.onclick = () => {
        const k = th.dataset.k;
        if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = k === 'name' ? 1 : -1; }
        store.set('sortKey', sortKey);
        store.set('sortDir', sortDir);
        render();
      };
    });
    body.querySelectorAll('tr.crime').forEach((tr) => {
      tr.onclick = () => {
        const c = tr.dataset.crime;
        if (!expanded.delete(c)) expanded.add(c);
        render();
      };
    });
    body.querySelectorAll('tr.action select').forEach((sel) => {
      sel.onchange = () => { store.set('overrides', { ...overrides(), [sel.dataset.action]: sel.value }); render(); };
    });
  }

  // Badges on the crime links of Torn's crimes page.
  let rates = new Map();
  function renderBadges() {
    if (!onCrimesPage()) return;
    rates = new Map(summary().filter((r) => r.perNerve != null).map((r) => [r.name, r]));
    placeBadges();
  }
  function placeBadges() {
    document.querySelectorAll('a[href*="#/"]').forEach((a) => {
      const r = rates.get(crimeFromHref(a.getAttribute('href')));
      let badge = a.querySelector('.jcv-badge');
      if (!r) { if (badge) badge.remove(); return; }
      if (!badge) { badge = ctx.el('<span class="jcv-badge"></span>'); a.appendChild(badge); }
      const text = `${fmtMoney(r.perNerve)} / nerve`;
      if (badge.textContent !== text) badge.textContent = text;
    });
  }
  ctx.onCleanup(() => document.querySelectorAll('.jcv-badge').forEach((b) => b.remove()));

  ctx.onApiKeyChange(() => {
    lastSync = 0;
    loadStored();
    render();
    if (isOpen() || onCrimesPage()) refresh(true);
  });
  if (onCrimesPage()) {
    loadStored();
    renderBadges();
    if (ctx.getApiKey()) refresh(false);
    ctx.setInterval(placeBadges, 1500);    // Torn re-renders the page while you navigate
  }
  ctx.setInterval(() => { if (!document.hidden && ctx.getApiKey() && (isOpen() || onCrimesPage())) refresh(false); }, 60 * 1000);
};
