// Trader Holic — data refresher (runs on GitHub Actions every 15 minutes).
// Writes data/calendar.json (economic calendar) and data/news.json (latest headlines).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
async function get(url, ms = 25000) {
  const ctl = AbortSignal.timeout(ms);
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: '*/*' }, signal: ctl, redirect: 'follow' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
}
async function readJson(path) { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; } }
async function writeIfChanged(path, obj, ignoreKey = 'updated') {
  const old = await readJson(path);
  const strip = o => { if (!o) return ''; const c = { ...o }; delete c[ignoreKey]; return JSON.stringify(c); };
  if (strip(old) === strip(obj)) { console.log('unchanged', path); return false; }
  await writeFile(path, JSON.stringify(obj));
  console.log('wrote', path);
  return true;
}

/* ---------------- Economic calendar ----------------
   Schedule, forecast and previous: ForexFactory weekly export (refreshed about hourly, it is rate-limited).
   Actual results: the BLS data API for the US jobs report, CPI and PPI; then the ForexFactory day page; then
   TradingView's public economic calendar, checked on every run while a released event still lacks one. */
const CURRENCIES = new Set(['USD', 'EUR', 'GBP', 'CNY', 'JPY', 'All']);
const keyOf = e => e.d + '|' + e.c + '|' + e.t;
// FOMC minutes release times (UTC) as listed on federalreserve.gov/newsevents — add each one once the Fed lists it
const FOMC_MINUTES = ['2026-12-30T19:00:00.000Z'];
async function fetchFF() {
  const events = [];
  for (const wk of ['thisweek', 'nextweek']) {
    try {
      const arr = JSON.parse(await get(`https://nfs.faireconomy.media/ff_calendar_${wk}.json`));
      for (const e of arr) {
        if (!e?.date || !e?.title || !CURRENCIES.has(e.country)) continue;
        const t = Date.parse(e.date); if (Number.isNaN(t)) continue;
        events.push({ t: e.title.trim(), c: e.country, d: new Date(t).toISOString(), i: e.impact || 'Low', f: (e.forecast || '').trim(), p: (e.previous || '').trim() });
      }
    } catch (err) { console.log('calendar', wk, String(err.message || err)); }
  }
  // The JSON feeds lag behind: 'nextweek' is often missing and on Sunday 'thisweek' can still be the
  // week that just ended. ForexFactory's week page always has the right week, so for the current and the
  // next week, whichever the feeds do not cover is filled from that page.
  const DAY = 864e5;
  const masked = new Map();
  for (const S of [weekSunday(0), weekSunday(1)]) {
    const page = fetchFFWeek(S);
    page.forEach(e => { if (e.m) masked.set(keyOf(e), e.m); });
    const s0 = S.getTime() + DAY, s1 = S.getTime() + 6 * DAY; // Monday..Saturday of that week
    if (events.some(e => { const t = Date.parse(e.d); return t >= s0 && t < s1; })) continue;
    const have = new Set(events.map(keyOf));
    let n = 0;
    for (const e of page) {
      const t = Date.parse(e.d);
      if (t < S.getTime() - DAY / 2 || t >= S.getTime() + 7 * DAY + DAY / 2 || !CURRENCIES.has(e.c) || have.has(keyOf(e))) continue;
      events.push(e); n++;
    }
    console.log('calendar week from page', S.toISOString().slice(0, 10), n);
    // ForexFactory's site refuses GitHub's servers (bot check, since Dec 2026), so the page often gives nothing.
    // Then show that week's schedule from FXStreet as a provisional preview (flag pv); the ForexFactory feed
    // replaces it day by day as soon as it covers the week.
    if (!n && !events.some(e => { const t = Date.parse(e.d); return t >= s0 && t < s1; })) {
      try {
        const IMPX = { HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' };
        const raw = await fetchFXSRaw(S.getTime() - DAY / 2, S.getTime() + 7 * DAY);
        let k = 0;
        for (const x of raw) {
          const c = x.currencyCode, i = IMPX[x.volatility], t = Date.parse(x.dateUtc);
          if (!CURRENCIES.has(c) || !i || Number.isNaN(t) || !x.name) continue;
          const tv = { unit: x.unit === '%' ? '%' : '', scale: /^[KMBT]$/.test(x.potency || '') ? x.potency : '' };
          const fmt = v => (v == null || v === '' ? '' : fmtActual(+v, {}, tv) || '');
          // FXStreet lists its own FOMC-minutes dates, sometimes wrong: only the Fed's dates (FOMC_MINUTES, below) are shown
          if (/FOMC Minutes|Meeting Minutes/i.test(x.name) && c === 'USD') continue;
          // euro-area member figures carry their country, as on ForexFactory (German CPI, French PMI, ...)
          const pre = { DE: 'German ', FR: 'French ', IT: 'Italian ', ES: 'Spanish ' }[x.countryCode] || '';
          const ev = { t: pre + fxsTitle(x.name).trim(), c, d: new Date(t).toISOString(), i, f: fmt(x.consensus), p: fmt(x.revised ?? x.previous), pv: 1 };
          if (x.isAllDay) ev.m = 'All Day'; else if (x.isTentative) ev.m = 'Tentative';
          events.push(ev); k++;
        }
        // FXStreet's feed leaves out the FOMC minutes, a ForexFactory High event: add the dates the Fed has
        // published (federalreserve.gov calendar, 2:00 p.m. New York) in ForexFactory's wording.
        for (const d of FOMC_MINUTES) {
          const t = Date.parse(d);
          if (t < S.getTime() - DAY / 2 || t >= S.getTime() + 7 * DAY) continue;
          if (!events.some(e => e.c === 'USD' && /Minutes/i.test(e.t) && Math.abs(Date.parse(e.d) - t) < DAY)) { events.push({ t: 'FOMC Meeting Minutes', c: 'USD', d, i: 'High', f: '', p: '', pv: 1 }); k++; }
        }
        console.log('calendar week from fxstreet (provisional)', S.toISOString().slice(0, 10), k);
      } catch (err) { console.log('calendar week fxstreet', String(err.message || err).slice(0, 120)); }
    }
  }
  events.forEach(e => { const m = masked.get(keyOf(e)); if (m) e.m = m; });
  const seen = new Set();
  return events.filter(e => { const k = keyOf(e); if (seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => a.d.localeCompare(b.d));
}

// --- matching a ForexFactory title to a TradingView event ---
const REGION = { German: 'DE', French: 'FR', Italian: 'IT', Spanish: 'ES' };
const DEF_REGION = { USD: 'US', EUR: 'EU', GBP: 'GB', JPY: 'JP', CNY: 'CN' };
const SYN = [
  [/adp non-farm employment change|adp employment change/g, ' adp '],
  [/non-farm employment change|non ?farm payrolls|nonfarm payrolls/g, ' nfp '],
  [/unemployment claims|initial jobless claims/g, ' claims '],
  [/continuing jobless claims|continuing claims/g, ' contclaims '],
  [/inflation rate|consumer price index|\bcpi\b/g, ' cpi '],
  [/producer price index|\bppi\b/g, ' ppi '],
  [/federal funds rate|fed interest rate decision|interest rate decision|official bank rate|main refinancing (?:operations )?rate|policy rate|bank rate/g, ' ratedecision '],
  [/gdp growth rate|gross domestic product|\bgdp\b/g, ' gdp '],
  [/\bprel\b|\bprelim\b|\bflash\b|preliminary/g, ' prelim '],
  [/\badv\b|advance/g, ' advance '],
  [/retail sales ex autos/g, ' core retail sales '],
  [/\bm\/m\b|\bmom\b/g, ' mom '], [/\by\/y\b|\byoy\b/g, ' yoy '], [/\bq\/q\b|\bqoq\b/g, ' qoq '],
  [/jolts job openings|jolts/g, ' jolts '],
  [/s&p global|\bhcob\b|\bau jibun bank\b|\bthe\b|\bs\.a\b|\bindex\b|\bchange\b/g, ' ']
];
function toks(title) {
  let s = ' ' + title.toLowerCase().replace(/^(german|french|italian|spanish)\s+/, '') + ' ';
  for (const [re, r] of SYN) s = s.replace(re, r);
  return new Set(s.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean));
}
const SECTORS = ['manufacturing', 'services', 'composite', 'construction'];
const isCore = s => /\bcore\b|ex food|ex autos|excl/i.test(s);
const period = t => (t.has('mom') ? 'mom' : t.has('yoy') ? 'yoy' : t.has('qoq') ? 'qoq' : '');
const num = s => { const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? parseFloat(m[0]) : null; };
const near = (a, b) => a != null && b != null && Math.abs(a - b) <= Math.max(0.051, Math.abs(a) * 0.006);
function fmtActual(v, ff, tv) {
  const ref = ff.p || ff.f || '';
  const refN = num(ff.f) ?? num(ff.p);
  const suffix = ref ? (ref.match(/[%KMBT]$/i)?.[0] || '') : (tv.unit === '%' ? '%' : (tv.scale || ''));
  let x = v;
  // Counts can come in different units (e.g. 19750 vs 19.8K): rescale by powers of 1000, never for percentages.
  if (refN != null && refN !== 0 && x !== 0 && suffix !== '%') {
    let bestK = 1, bestD = Infinity;
    for (const k of [1, 1000, 0.001, 1e6, 1e-6]) { const d = Math.abs(Math.log10(Math.abs(x * k) / Math.abs(refN))); if (d < bestD) { bestD = d; bestK = k; } }
    x = x * bestK;
  }
  // Sanity: a result wildly off the forecast/previous scale is a bad match, so drop it.
  if (refN != null && Math.abs(x) > 25 * Math.max(Math.abs(refN), 1)) return null;
  const dm = ref.match(/\.(\d+)/); const dec = dm ? dm[1].length : (Number.isInteger(x) ? 0 : Math.min(3, String(x).split('.')[1]?.length || 0));
  return x.toFixed(dec) + suffix;
}
function matchTV(ff, tvList, used) {
  const region = REGION[ff.t.split(' ')[0]] || DEF_REGION[ff.c];
  const ft = toks(ff.t), fc = isCore(ff.t), fper = period(ft), ts = Date.parse(ff.d);
  let best = null;
  for (const tv of tvList) {
    if (used.has(tv.id) || tv.actual == null || tv.currency !== ff.c) continue;
    if (region && tv.country !== region) continue;
    // tentative times (e.g. the Bank of Japan announces when its meeting ends): allow a few hours
    if (Math.abs(Date.parse(tv.date) - ts) > (tv.tentative ? 4 * 3600000 : 10 * 60000)) continue;
    const tt = toks(tv.title);
    if (isCore(tv.title) !== fc) continue;
    // never cross sectors: a manufacturing figure is never filled from a services or composite one
    const fs = SECTORS.filter(w => ft.has(w)), tsx = SECTORS.filter(w => tt.has(w));
    if (fs.length && tsx.length && fs.join() !== tsx.join()) continue;
    if ((fs.length === 0) !== (tsx.length === 0) && ft.has('pmi')) continue;
    const tper = period(tt); if (fper && tper && fper !== tper) continue;
    const prevOk0 = near(num(ff.p), tv.previous);
    if (fper && !tper && !prevOk0) continue;
    const P = new Set(['mom', 'yoy', 'qoq']);
    const fa = [...ft].filter(w => !P.has(w)), ta = [...tt].filter(w => !P.has(w));
    const inter = fa.filter(w => ta.includes(w)).length;
    const tok = inter / (new Set([...fa, ...ta]).size || 1);
    const prevOk = near(num(ff.p), tv.previous), fcOk = near(num(ff.f), tv.forecast);
    if (!(tok >= 0.5 || (prevOk && tok >= 0.2) || (prevOk && fcOk && tok > 0))) continue;
    const score = tok + (prevOk ? 1 : 0) + (fcOk ? 0.5 : 0);
    if (!best || score > best.score) best = { tv, score };
  }
  return best?.tv || null;
}
// ForexFactory's own calendar page carries the actual figure seconds after release (same titles as our list).
const FF_MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function weekSunday(k) {
  // the Sunday (New York calendar date) that starts the current week (k=0) or the one after it (k=1)
  const ny = new Date(Date.now() - 5 * 3600000);
  return new Date(Date.UTC(ny.getUTCFullYear(), ny.getUTCMonth(), ny.getUTCDate() - ny.getUTCDay() + 7 * k));
}
function fetchFFWeek(sun) {
  const url = `https://www.forexfactory.com/calendar?week=${FF_MON[sun.getUTCMonth()]}${sun.getUTCDate()}.${sun.getUTCFullYear()}`;
  const out = [];
  try {
    const html = execFileSync('curl', ['-s', '--compressed', '-m', '20', '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', '-H', 'Accept-Language: en-US', url], { maxBuffer: 1 << 24 }).toString();
    const IMPN = { high: 'High', medium: 'Medium', low: 'Low', holiday: 'Holiday' };
    const un = x => x.replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/\\"/g, '"');
    for (const m of html.matchAll(/\{"id":\d+,"ebaseId":\d+,[^{}]*\}/g)) {
      const o = m[0], g = k => (o.match(new RegExp('"' + k + '":"((?:[^"\\\\]|\\\\.)*)"')) || [])[1];
      const dl = +(o.match(/"dateline":(\d+)/) || [])[1], name = g('name'), cur = g('currency'), imp = IMPN[g('impactName')];
      if (!dl || !name || !cur || !imp) continue;
      const ev = { t: un(name).trim(), c: cur, d: new Date(dl * 1000).toISOString(), i: imp, f: un(g('forecast') || '').trim(), p: un(g('previous') || '').trim() };
      // "All Day" / "Tentative" items carry a placeholder clock time in ForexFactory's data: keep the label instead
      if (/"timeMasked":true/.test(o)) ev.m = un(g('timeLabel') || 'Tentative');
      out.push(ev);
    }
    console.log('ff week page', url, out.length);
  } catch (e) { console.log('ff week page', String(e.message || e).slice(0, 100)); }
  return out;
}
async function fetchFFActuals(days) {
  const out = new Map();
  for (const t of days) {
    const d = new Date(t - 5 * 3600000); // FF day pages follow New York's calendar day
    const url = `https://www.forexfactory.com/calendar?day=${FF_MON[d.getUTCMonth()]}${d.getUTCDate()}.${d.getUTCFullYear()}`;
    try {
      // curl, not fetch: the site's firewall refuses Node's HTTP client but accepts curl
      const html = execFileSync('curl', ['-s', '--compressed', '-m', '15', '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', '-H', 'Accept-Language: en-US', url], { maxBuffer: 1 << 24 }).toString();
      if (!html.includes('"dateline"')) { console.log('ff page: no calendar data', html.length); continue; }
      const re = /\{"id":\d+,"ebaseId":\d+,"name":"((?:[^"\\]|\\.)*)"[^{}]*?"dateline":(\d+)[^{}]*?"currency":"(\w*)"[^{}]*?"actual":"((?:[^"\\]|\\.)*)"/g;
      let m; while ((m = re.exec(html))) {
        const name = m[1].replace(/\\\//g, '/').replace(/\\u0026/g, '&'), actual = m[4].replace(/\\\//g, '/');
        if (actual) out.set(m[3] + '|' + name + '|' + (+m[2] * 1000), actual);
      }
    } catch (e) { console.log('ff page', String(e.message || e).slice(0, 100)); }
  }
  return out;
}
// FXStreet's calendar API: actual figures land ~5-10 s after release and it answers GitHub's runners.
const FXS_C = { US: 'US', EMU: 'EU', UK: 'GB', JP: 'JP', DE: 'DE', FR: 'FR', IT: 'IT', ES: 'ES', CN: 'CN' };
// a few FXStreet names worded differently from ForexFactory's
const fxsTitle = n => n.replace(/^Michigan /, 'UoM ').replace(/^UoM 1-year Consumer Inflation Expectations?/, 'UoM Inflation Expectations')
  .replace(/Industrial Output/, 'Industrial Production')
  // FXStreet's "CPI ex Fresh Food" is ForexFactory's "Core CPI"; its US GDP price index carries no (QoQ) tag
  .replace(/\bCPI ex Fresh Food\b/, 'Core CPI').replace(/^Gross Domestic Product Price Index$/, 'Gross Domestic Product Price Index (QoQ)')
  .replace(/^Durable Goods Orders ex Transportation$/, 'Core Durable Goods Orders')
  // FHFA house prices: FXStreet's "Housing Price Index (MoM)" is ForexFactory's "HPI m/m"
  .replace(/^Housing Price Index \(MoM\)$/, 'HPI m/m');
// Bank of England vote split, ForexFactory's order: hike-cut-unchanged (e.g. 6-0-3), built from FXStreet's three counts
const VOTES = /Bank Rate Votes|Rate Votes/i;
function votesFrom(e, fx) {
  const t = Date.parse(e.d), at = re => fx.find(x => x.country === 'GB' && re.test(x.title) && x.actual != null && Math.abs(Date.parse(x.date) - t) <= 10 * 60000)?.actual;
  const h = at(/Vote Rate Hike/i), c = at(/Vote Rate Cut/i), u = at(/Vote Rate Unchanged/i);
  if ([h, c, u].some(v => v == null || !Number.isInteger(v) || v < 0 || v > 9) || h + c + u !== 9) return null;
  return `${h}-${c}-${u}`;
}
async function fetchFXSRaw(fromMs, toMs) {
  const iso = t => new Date(t).toISOString().slice(0, 19) + 'Z';
  const url = `https://calendar-api.fxstreet.com/en/api/v1/eventDates/${iso(fromMs)}/${iso(toMs)}?volatilities=HIGH&volatilities=MEDIUM&volatilities=LOW` + Object.keys(FXS_C).map(c => '&countries=' + c).join('');
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json', origin: 'https://www.fxstreet.com', referer: 'https://www.fxstreet.com/' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('fxs ' + r.status);
  const j = await r.json();
  return Array.isArray(j) ? j : [];
}
async function fetchFXS(fromMs, toMs) {
  const j = await fetchFXSRaw(fromMs, toMs);
  // same shape as TradingView's events so one matcher serves both
  return (Array.isArray(j) ? j : []).map(x => ({ id: 'fxs' + x.id, title: fxsTitle(x.name), actual: x.actual, previous: x.revised ?? x.previous, forecast: x.consensus,
    date: x.dateUtc, tentative: !!x.isTentative, currency: x.currencyCode, country: FXS_C[x.countryCode] || x.countryCode, unit: x.unit === '%' ? '%' : '', scale: /^[KMBT]$/.test(x.potency || '') ? x.potency : '' }));
}
async function fetchTV(fromMs, toMs) {
  const url = `https://economic-calendar.tradingview.com/events?from=${new Date(fromMs).toISOString()}&to=${new Date(toMs).toISOString()}&countries=US,EU,DE,FR,IT,ES,GB,JP,CN`;
  const r = await fetch(url, { headers: { 'user-agent': UA, origin: 'https://www.tradingview.com', referer: 'https://www.tradingview.com/' }, signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error('tv ' + r.status);
  const j = await r.json();
  return Array.isArray(j?.result) ? j.result : [];
}

/* --- Official source for the big US releases: the Bureau of Labor Statistics data API ---
   Jobs report, CPI and PPI figures straight from the agency, available the moment the release is out (no site in
   between that can block us or lag). Optional key in the BLS_API_KEY secret raises the daily limit from 25 to 500. */
const BLS = {
  'Non-Farm Employment Change': { s: 'CES0000000001', k: 'chg' },   // total nonfarm, SA, thousands
  'Unemployment Rate': { s: 'LNS14000000', k: 'lvl' },
  'Average Hourly Earnings m/m': { s: 'CES0500000003', k: 'mom' },
  'Average Hourly Earnings y/y': { s: 'CES0500000003', k: 'yoy' },
  'CPI m/m': { s: 'CUSR0000SA0', k: 'mom' }, 'CPI y/y': { s: 'CUUR0000SA0', k: 'yoy' },
  'Core CPI m/m': { s: 'CUSR0000SA0L1E', k: 'mom' }, 'Core CPI y/y': { s: 'CUUR0000SA0L1E', k: 'yoy' },
  'PPI m/m': { s: 'WPSFD4', k: 'mom' }, 'PPI y/y': { s: 'WPUFD4', k: 'yoy' },
  'Core PPI m/m': { s: 'WPSFD49104', k: 'mom' }, 'Core PPI y/y': { s: 'WPUFD49104', k: 'yoy' },
};
const BLS_STATE = { day: '', n: 0, last: 0 };
async function fetchBLSSeries(ids, endYear) {
  const key = process.env.BLS_API_KEY || '';
  const day = new Date().toISOString().slice(0, 10);
  if (BLS_STATE.day !== day) { BLS_STATE.day = day; BLS_STATE.n = 0; }
  if (BLS_STATE.n >= (key ? 450 : 22) || Date.now() - BLS_STATE.last < (key ? 4000 : 14000)) return null; // stay inside the daily limit
  BLS_STATE.n++; BLS_STATE.last = Date.now();
  const body = { seriesid: [...new Set(ids)], startyear: String(endYear - 1), endyear: String(endYear) };
  if (key) body.registrationkey = key;
  const r = await fetch('https://api.bls.gov/publicAPI/v2/timeseries/data/', { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('bls ' + r.status);
  const j = await r.json();
  if (j.status !== 'REQUEST_SUCCEEDED') throw new Error('bls ' + j.status + ' ' + JSON.stringify(j.message || '').slice(0, 150));
  const out = new Map();
  for (const s of j.Results?.series || []) {
    // monthly points, newest first: { ym: 2026*12+10, v }
    const pts = (s.data || []).filter(d => /^M(0[1-9]|1[0-2])$/.test(d.period) && d.value !== '-' && !Number.isNaN(parseFloat(d.value)))
      .map(d => ({ ym: +d.year * 12 + (+d.period.slice(1) - 1), v: parseFloat(d.value) })).sort((a, b) => b.ym - a.ym);
    out.set(s.seriesID, pts);
  }
  return out;
}
// The figure for one calendar event from a series, for reference month ym (year*12 + month0); null if not out yet.
function blsFigure(e, pts, ym) {
  const m = BLS[e.t], at = k => pts.find(p => p.ym === k)?.v;
  const cur = at(ym); if (cur == null) return null;
  let x, dec = 1, suf = '%';
  if (m.k === 'chg') { const prev = at(ym - 1); if (prev == null) return null; x = Math.round(cur - prev); dec = 0; suf = 'K'; }
  else if (m.k === 'lvl') x = cur;
  else { const base = at(m.k === 'mom' ? ym - 1 : ym - 12); if (!base) return null; x = (cur / base - 1) * 100; }
  const ref = e.p || e.f || ''; const dm = ref.match(/\.(\d+)/); if (m.k !== 'chg') dec = dm ? dm[1].length : 1;
  // sanity limits: a value outside these is a data problem, not news
  if (m.k === 'chg' && Math.abs(x) > 3000 || m.k === 'lvl' && (x < 1 || x > 20) || m.k === 'mom' && Math.abs(x) > 5 || m.k === 'yoy' && Math.abs(x) > 25) return null;
  let s = (Math.round(x * 10 ** dec + (x >= 0 ? 1e-9 : -1e-9)) / 10 ** dec).toFixed(dec);
  if (/^-0(\.0+)?$/.test(s)) s = s.slice(1);
  return s + suf;
}
// Reference month of a release: the month before the release date (New York calendar).
function blsRefMonth(e) { const d = new Date(Date.parse(e.d) - 5 * 3600000); return d.getUTCFullYear() * 12 + d.getUTCMonth() - 1; }
async function blsActuals(need, now) {
  const list = need.filter(e => e.c === 'USD' && BLS[e.t] && !e.m && now - Date.parse(e.d) < 30 * 60000);
  if (!list.length) return 0;
  const yms = list.map(blsRefMonth), data = await fetchBLSSeries(list.map(e => BLS[e.t].s), Math.floor(Math.max(...yms) / 12));
  if (!data) return 0;
  let n = 0;
  list.forEach((e, i) => { const pts = data.get(BLS[e.t].s); const a = pts && blsFigure(e, pts, yms[i]); if (a) { e.a = a; n++; console.log('actual(bls)', e.t, a); } });
  return n;
}

async function calendar() {
  const path = 'data/calendar.json';
  const old = (await readJson(path)) || {};
  const ffAt = old.ffAt || old.updated;
  // work on a copy so the 'unchanged' check below compares against the file as it was
  let events = (old.events || []).map(e => ({ ...e }));
  let ffFresh = ffAt;
  if (!ffAt || Date.now() - Date.parse(ffAt) >= 50 * 60 * 1000 || !events.length) {
    const fresh = await fetchFF();
    if (fresh.length) {
      const prevA = new Map(events.filter(e => e.a).map(e => [keyOf(e), e.a]));
      fresh.forEach(e => { const a = prevA.get(keyOf(e)); if (a) e.a = a; });
      // Safety net: a source glitch must never wipe upcoming days off the calendar. If a future day that
      // was listed before has no events at all in the new data, keep the previously listed events of that day.
      const nyDay = e => new Date(Date.parse(e.d) - 5 * 3600000).toISOString().slice(0, 10);
      const freshDays = new Set(fresh.map(nyDay)), nowT = Date.now();
      const kept = events.filter(e => Date.parse(e.d) > nowT && !freshDays.has(nyDay(e)));
      if (kept.length) console.log('calendar: kept', kept.length, 'upcoming events missing from the new data', [...new Set(kept.map(nyDay))].join(','));
      events = fresh.concat(kept).sort((a, b) => a.d.localeCompare(b.d)); ffFresh = new Date().toISOString();
    } else console.log('calendar: FF fetch empty, keeping old schedule');
  } else console.log('calendar: FF fresh, only checking actuals');
  if (!events.length) return;

  // Actual results for released events (last 3 days) that still lack one.
  const now = Date.now();
  const need = events.filter(e => !e.a && e.i !== 'Holiday' && !/Speaks|Testif|Press Conference|Statement|Minutes|Meeting|Speech|Hearing|Auction|Bank Holiday|Summary|Summit/i.test(e.t)
    && Date.parse(e.d) <= now && Date.parse(e.d) >= now - 3 * 86400000);
  // 0) official agency data for the big US releases: fastest and exact
  if (need.length) { try { await blsActuals(need, now); } catch (err) { console.log('bls', String(err.message || err).slice(0, 200)); } }
  if (need.some(e => !e.a)) {
    // 1) ForexFactory page: exact titles (often blocked from GitHub's servers)
    try {
      const recentNeed = need.filter(e => now - Date.parse(e.d) < 24 * 3600000);
      const days = [...new Set(recentNeed.map(e => { const d = new Date(Date.parse(e.d) - 5 * 3600000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 5 * 3600000; }))].slice(-2);
      const ff = days.length ? await fetchFFActuals(days) : new Map(); let n = 0;
      for (const e of need) { if (e.a) continue; const a = ff.get(e.c + '|' + e.t + '|' + Date.parse(e.d)); if (a) { e.a = a; n++; console.log('actual(ff)', e.c, e.t, a); } }
      if (n) console.log('ff actuals', n);
    } catch (err) { console.log('ff actuals', String(err.message || err)); }
  }
  // 2) FXStreet: seconds after release, every country we list
  const early = events.filter(e => e.i === 'High' && !e.a && !e.m && IMPACT[1].re.test(e.t) && Date.parse(e.d) > now && Date.parse(e.d) - now < 60 * 60000);
  const needF = need.filter(e => !e.a && !e.m && now - Date.parse(e.d) < 2 * 86400000).concat(early);
  if (needF.length) {
    try {
      const fx = await fetchFXS(now - 2 * 86400000 - 3600000, now + 3600000);
      const used = new Set(); let n = 0;
      for (const e of needF) { if (VOTES.test(e.t)) { const v = votesFrom(e, fx); if (v) { e.a = v; n++; console.log('actual(fxs votes)', e.t, v); } continue; }
        const m = matchTV(e, fx, used); const a = m && fmtActual(m.actual, e, m); if (a) { used.add(m.id); e.a = a; n++; console.log('actual(fxs)', e.c, e.t, '=>', m.title, e.a); } }
      if (n) console.log('fxs actuals', n, 'of', needF.length);
    } catch (err) { console.log('fxs', String(err.message || err).slice(0, 150)); }
  }
  // 3) TradingView: slower (minutes), kept as the last fallback
  const need2 = need.filter(e => !e.a && !VOTES.test(e.t)); // vote splits only from FXStreet's three vote counts
  if (need2.length) {
    try {
      const tv = await fetchTV(now - 3 * 86400000 - 3600000, now + 3600000);
      const used = new Set(); let n = 0;
      for (const e of need2) { const m = matchTV(e, tv, used); const a = m && fmtActual(m.actual, e, m); if (a) { used.add(m.id); e.a = a; n++; console.log('actual', e.c, e.t, '=>', m.title, e.a); } }
      console.log('actuals matched', n, 'of', need2.length);
    } catch (err) { console.log('actuals', String(err.message || err)); }
  }
  const out = { updated: new Date().toISOString(), ffAt: ffFresh, source: 'ForexFactory + FXStreet + TradingView', events };
  const strip = o => JSON.stringify({ ...o, updated: 0 });
  if (strip(out) === strip(old)) { console.log('calendar unchanged'); return false; }
  await writeFile(path, JSON.stringify(out));
  console.log('calendar events', events.length);
  return true;
}
// Seconds until the next check: fast right around a release, slower otherwise.
async function nextDelay() {
  const d = await readJson('data/calendar.json'); const now = Date.now();
  const SPEECH = /Speaks|Testif|Press Conference|Statement|Minutes|Meeting|Speech|Hearing|Auction|Holiday|Summary|Summit/i;
  let delay = 60;
  for (const e of d?.events || []) {
    if (e.i === 'Holiday') continue;
    const t = Date.parse(e.d), big = e.i === 'High' || e.i === 'Medium';
    if (big && !SPEECH.test(e.t) && !e.a && t <= now && now - t < 4 * 60000) return 5;            // just released: every 5 s
    if (big && t > now && t - now < 3 * 60000) delay = Math.min(delay, 10);                         // about to release
    if (e.i === 'High' && !e.a && /Rate|Votes/.test(e.t) && !SPEECH.test(e.t) && t > now && t - now < 45 * 60000) delay = Math.min(delay, 15); // a bank may announce early
    if (big && !SPEECH.test(e.t) && !e.a && t <= now && now - t < 40 * 60000) delay = Math.min(delay, 12);
    if (e.i === 'High' && t <= now && now - t < 95 * 60000) delay = Math.min(delay, 30);           // summary window
    if (e.i === 'Low' && !e.a && t <= now && now - t < 10 * 60000) delay = Math.min(delay, 20);
  }
  return delay;
}

/* ---------------- News (RSS) ---------------- */
const dec = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i')); return m ? dec(m[1]) : ''; };
function parseRss(xml, fallbackSource) {
  const out = [];
  for (const m of xml.matchAll(/<item[\s>]([\s\S]*?)<\/item>/gi)) {
    const it = m[1];
    let title = tag(it, 'title'); const link = tag(it, 'link'); const date = Date.parse(tag(it, 'pubDate') || tag(it, 'dc:date'));
    let source = tag(it, 'source') || tag(it, 'News:Source') || fallbackSource || '';
    if (!title || !/^https?:\/\//.test(link) || Number.isNaN(date)) continue;
    if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3)).trim();
    out.push({ t: title, u: link, s: source, d: new Date(date).toISOString() });
  }
  return out;
}
// Headline quality: drop local-market price pages, too-short or mostly-Latin titles (tickers, ads).
const LOCAL_MKT = /شارك برأيك|(?:في|فى) (?:مصر|السعودية|الإمارات|الكويت|الأردن|المغرب|العراق|الجزائر|سوريا|لبنان|اليمن|قطر|عمان|عُمان|البحرين|تونس|ليبيا|السودان|فلسطين)|(?:في|فى) (?:صنعاء|عدن|القاهرة|الرياض|دبي|عمّان|بغداد)|بالمصنعية|محلياً|محليًا|المحلية|السوق السعودية|السوق القطرية|السوق المصرية|السوق الكويتية|بالسوق|جرام الذهب|غرام الذهب|عيار 21|عيار 24/;
const cleanSrc = x => (x || '').replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '').split(/ : | - | \| /)[0].trim();
const goodTitle = t => { const ws = t.split(/\s+/).filter(Boolean); if (ws.length < 5) return false; const lat = (t.match(/[A-Za-z]/g) || []).length, ar = (t.match(/[\u0600-\u06FF]/g) || []).length; return ar > lat * 1.5; };
const bnews = q => `https://www.bing.com/news/search?q=${encodeURIComponent(q.replace(/\s*when:\S+/g, '').replace(/[()"]/g, ' ').replace(/\bOR\b/g, ' '))}&format=rss&setlang=ar&cc=SA&qft=sortbydate%3d%221%22`;
const gnews = q => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ar&gl=SA&ceid=SA%3Aar`;
const GOLD_Q = '(الذهب OR الفضة) (أوقية OR الأوقية OR الأونصة OR "المعدن الأصفر" OR الفيدرالي OR الدولار OR "المعدن النفيس" OR "الملاذ الآمن")';
const CRYPTO_Q = '(بتكوين OR البيتكوين OR "العملات الرقمية" OR "العملات المشفرة" OR إيثريوم)';
const MKT_Q = '("الفيدرالي الأمريكي" OR "وول ستريت" OR "الأسهم الأمريكية" OR "التضخم الأمريكي" OR "الفائدة الأمريكية" OR "مؤشر الدولار" OR ناسداك OR "داو جونز")';
// Google News RSS is sorted by relevance, not time, so one wide query buries the fresh items:
// ask for the last hour, the last 6 hours and the last day separately, plus Investing.com Arabic (time-ordered).
const windows = q => ['1h', '6h', '1d'].map(w => gnews(`${q} when:${w}`));
const FEEDS = {
  gold: {
    primary: windows(GOLD_Q),
    exclude: /عيار|جنيه|جنيها|ريال|درهم|دينار|ليرة|الليرة|بالأسواق المحلية|محلات|الصاغة|المصوغات|سبيكة|سبائك|الجرام|للجرام|بالجرام/,
    bing: [bnews('الذهب الأونصة'), bnews('الفضة الأونصة')],
    extra: [{ url: 'https://sa.investing.com/rss/news_11.rss', source: 'Investing.com', filter: /الذهب|الفضة|المعدن/ }],
    must: /الذهب|الفضة|المعدن/,
    fallback: [{ url: 'https://www.fxstreet.com/rss/news', source: 'FXStreet', filter: /gold|xau|silver|xag/i }]
  },
  crypto: {
    primary: windows(CRYPTO_Q),
    bing: [bnews('بيتكوين'), bnews('العملات المشفرة')],
    extra: [{ url: 'https://sa.investing.com/rss/news_301.rss', source: 'Investing.com' }],
    must: /بتكوين|بيتكوين|العملات الرقمية|العملات المشفرة|العملات المشفّرة|إيثريوم|إيثيريوم|كريبتو|الأصول الرقمية|سولانا|Bitcoin|Ethereum|Ether/,
    fallback: [{ url: 'https://cointelegraph.com/rss', source: 'Cointelegraph' }]
  },
  markets: {
    primary: windows(MKT_Q),
    bing: [bnews('وول ستريت الأسهم الأمريكية'), bnews('الفيدرالي الأمريكي الفائدة')],
    extra: [{ url: 'https://sa.investing.com/rss/news_25.rss', source: 'Investing.com', filter: x => /وول ستريت|الأسهم الأمريكية|الأمريكي|الأمريكية|ناسداك|داو جونز|إس آند بي|S&P|Nasdaq|Dow|الفيدرالي/.test(x) || (/سهم|أسهم/.test(x) && !/مؤشرات الأسهم في|السعودي|تاسي|بورصة|الخليج|مصر|الكويت|دبي|أبوظبي|قطر/.test(x)) }],
    fallback: [{ url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', source: 'CNBC' }]
  }
};
const AR = /[\u0600-\u06FF]/;
// sources written in another script (e.g. Hebrew outlets re-posting Arabic text) are not shown
const BAD_SRC = /[\u0590-\u05FF\u0400-\u04FF]|Howl\.Link|mqalat|Vietnam\.vn|الاستاد|الرياضي|كورة|يلا كورة|يلا نيوز|MEXC|WEEX|lavx|بالبلدي/i;
// never market news, in any section (films, sport, …; "بتكوين آراء" = forming opinions, not Bitcoin)
const OFF_TOPIC = /مارفل|فيلم|مسلسل|بتكوين آ|بتكوين رأ|بتكوين صور|كرة القدم|الدوري|المنتخب|حصان طروادة|ويندوز|كيفية شراء|دليل خطوة|إشهار الذمة|مجلس الوزراء|تاريخ الحي|ما هي|ما هو|الفرق بين/;
// old articles re-surfacing with a fresh date: monthly archives, or a written date older than 2 days
const ARCHIVE = /\[سجل|عدد (?:يناير|فبراير|مارس|أبريل|مايو|يونيو|يوليو|أغسطس|سبتمبر|أكتوبر|نوفمبر|ديسمبر)/;
const AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
function staleDate(t) {
  let d = null, m = t.match(/(\d{1,2})[-/.](\d{1,2})[-/.](20\d\d)/);
  if (m) d = Date.UTC(+m[3], +m[2] - 1, +m[1]);
  else if ((m = t.match(new RegExp(`(\\d{1,2}) (${AR_MONTHS.join('|')})(?: (20\\d\\d))?`)))) d = Date.UTC(m[3] ? +m[3] : new Date().getUTCFullYear(), AR_MONTHS.indexOf(m[2]), +m[1]);
  return d != null && !Number.isNaN(d) && (Date.now() - d > 2.5 * 86400000 || d - Date.now() > 1.5 * 86400000);
}
// markets: must be about markets/the economy, never local prices or politics
const MKT_MUST = /الأسهم|أسهم|سهم|وول ستريت|ناسداك|داو جونز|إس آند بي|ستاندرد آند بورز|مؤشر|المؤشرات|الفيدرالي|الفائدة|التضخم|الدولار|السندات|عوائد|البنك المركزي|البنوك المركزية|المركزي الأوروبي|بنك اليابان|بنك إنجلترا|النفط|برنت|الأسواق|العقود الآجلة|نيكي|الوظائف|البطالة|الاقتصاد الأمريكي|الركود|الين|اليورو|الإسترليني|الفوركس|الرسوم الجمركية|وول ستريت/;
const MKT_NOT = /جنيه|ريال|درهم|دينار|ليرة|جورنال|تاسي|السعودي|المصرية|مصر|الكويت|دبي|أبوظبي|قطر|سندات خزانة بـ/;
const GOLDY = /الذهب|الفضة|المعدن الأصفر|المعدن النفيس|الأونصة|الأوقية/, MKT_CORE = /الأسهم|أسهم|وول ستريت|ناسداك|داو جونز|مؤشر|النفط|الأسواق|العقود الآجلة/;
function okNews(key, cfg, x) {
  if (!x || !x.t || BAD_SRC.test(x.s || '')) return false;
  if (LOCAL_MKT.test(x.t) || (cfg.exclude && cfg.exclude.test(x.t))) return false;
  if (OFF_TOPIC.test(x.t) || ARCHIVE.test(x.t) || staleDate(x.t) || staleDecision(x.t) || staleWallSt(x)) return false;
  const ar = AR.test(x.t);
  if (ar && cfg.must && !cfg.must.test(x.t)) return false;
  if (ar && !goodTitle(x.t)) return false;
  if (key === 'markets' && /Bitcoin|Coin|Crypto/i.test(x.s || '')) return false;
  if (key === 'markets' && ar && (!MKT_MUST.test(x.t) || MKT_NOT.test(x.t) || (GOLDY.test(x.t) && !MKT_CORE.test(x.t)) || (/بيتكوين|البتكوين|العملات المشفرة|العملات الرقمية|كريبتو|Zcash|إيثريوم/.test(x.t) && !MKT_CORE.test(x.t)))) return false;
  return true;
}
// near-duplicate check: same story from different outlets
const STOP = new Set(['اليوم', 'مع', 'في', 'من', 'على', 'إلى', 'الى', 'عن', 'بعد', 'قبل', 'وسط', 'بين', 'حتى', 'أن', 'التي', 'الذي', 'هل']);
const norm = w => w.replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/^(وال|بال|لل|فال|كال|ال)(?=...)/, '').replace(/^[وفبلك](?=....)/, '').replace(/^ال(?=...)/, '').replace(/(?:يه|ات|ين|ون|ه|ي)$/, m => m).replace(/(?<=....)(?:يه|ات|ين|ون|ه)$/, '');
// topic words every headline of a section shares; they say nothing about which story it is
const NEWS_TOPIC = new Set(['ذهب', 'اسعار', 'سعر', 'اونص', 'دولار', 'دولارا', 'مليار', 'مليارات', 'الف', 'يتجه', 'دولار', 'بيتكوين', 'بتكوين', 'عملات', 'مشفره', 'رقميه', 'اسهم', 'اسواق']);
const words = t => new Set(t.replace(/(\d),(\d)/g, '$1$2').split(/[^\p{L}\p{N}]+/u).filter(w => (w.length > 2 || /^\d+$/.test(w)) && !STOP.has(w) && !/^20\d\d$/.test(w)).map(norm));
const similar = (a, b) => { let i = 0, k = 0; for (const w of a) if (b.has(w)) { i++; if (!NEWS_TOPIC.has(w)) k++; } const u = a.size + b.size - i; return (u > 0 && i / u >= 0.4) || (k >= 3 && k / Math.min(a.size, b.size) >= 0.3); };
// a gold headline whose ounce price is far from what every other headline says is a typo or an old article
function priceOutliers(items) {
  const val = t => { const m = t.replace(/(\d),(\d{3})/g, '$1$2').match(/(?<![\d.])(\d{4,5}(?:\.\d+)?)\s*(?:دولار|\$)/); const v = m && +m[1]; return v >= 1000 && v <= 30000 ? v : null; };
  const vs = items.map(x => val(x.t)).filter(Boolean).sort((a, b) => a - b); if (vs.length < 3) return items;
  const med = vs[vs.length >> 1];
  return items.filter(x => { const v = val(x.t); return !v || Math.abs(v / med - 1) <= 0.2; });
}
async function getRetry(url) {
  try { return await get(url, 10000); }
  catch (e) { if (!/^(429|5\d\d) /.test(String(e.message))) throw e; await sleep(2000); return get(url, 10000); }
}
// "the Fed raises rates…" is only news within two days of a Fed decision; outside that it is an old article resurfacing
const BANK_DECISION = [
  { re: /الفيدرالي|الاحتياطي الفيدرالي|المركزي الأمريكي|المركزي الأميركي/, ev: /Federal Funds Rate|FOMC Statement/ },
  { re: /المركزي الأوروبي/, ev: /Main Refinancing Rate|Deposit Facility/ },
  { re: /بنك إنجلترا|المركزي البريطاني/, ev: /Official Bank Rate/ },
  { re: /بنك اليابان|المركزي الياباني/, ev: /BOJ Policy Rate/ }];
const DECIDES = /(?:يرفع|يخفض|يخفّض|يثبت|يثبّت|يبقي|رفع|خفض|تثبيت)\s.*(?:الفائدة|أسعار الفائدة)|ترقب قرار|قبيل قرار|انتظار قرار/;
let bankEvents = [], spxDay = null;
// Wall Street open/close headlines: only about the latest session, and a close headline must agree with the S&P 500's move
const US_STOCKS = /وول ستريت|الأسهم الأمريكية|الأسهم الأميركية|الاسهم الامريكية|الأسهم الامريكية|المؤشرات الأمريكية|مؤشرات الأسهم الأمريكية|مؤشرات الاسهم الامريكية|أسواق الأسهم الأمريكية|مؤشرات أسواق الأسهم الأمريكية/;
const AT_CLOSE = /تغلق|إغلاق|الإغلاق|الاغلاق|ختام تعاملات|ختام جلسة/, AT_OPEN = /مستهل|بداية تعاملات|بداية التعاملات|تفتتح|افتتاح|تفتح/;
const UP_W = /ارتفاع|مرتفعة|مكاسب|ترتفع|صعود|تصعد|الأخضر/, DN_W = /منخفضة|تراجع|انخفاض|خسائر|تتراجع|هبوط|تهبط|الأحمر/;
function usSessionEdge(hourUtc, minUtc) { // most recent weekday (not a US holiday) at that UTC time
  const hol = new Set(bankEvents.filter(e => e.c === 'USD' && e.i === 'Holiday').map(e => e.d.slice(0, 10)));
  let t = new Date(); t.setUTCHours(hourUtc, minUtc, 0, 0); if (t > Date.now()) t = new Date(t - 86400000);
  for (let i = 0; i < 7 && (t.getUTCDay() === 0 || t.getUTCDay() === 6 || hol.has(t.toISOString().slice(0, 10))); i++) t = new Date(t - 86400000);
  return t.getTime();
}
function staleWallSt(x) {
  if (!US_STOCKS.test(x.t)) return false;
  const pub = Date.parse(x.d);
  if (AT_OPEN.test(x.t) && !AT_CLOSE.test(x.t)) { const o = usSessionEdge(14, 30); return pub < o - 30 * 60000 || (/الأسبوع/.test(x.t) && new Date(o).getUTCDay() !== 1); }
  if (!AT_CLOSE.test(x.t)) return false;
  const close = usSessionEdge(21, 0);
  if (pub < close - 30 * 60000) return true;                     // about an earlier session
  const open = usSessionEdge(14, 30);
  if (spxDay != null && Math.abs(spxDay) >= 0.15 && open < close) { // market shut now: the recap's day move is that close
    const up = UP_W.test(x.t), dn = DN_W.test(x.t);
    if (up !== dn && (up ? spxDay < 0 : spxDay > 0)) return true;
  }
  return false;
}
function staleDecision(t) {
  if (!DECIDES.test(t)) return false;
  for (const b of BANK_DECISION) if (b.re.test(t)) return !bankEvents.some(e => b.ev.test(e.t) && Math.abs(Date.parse(e.d) - Date.now()) < 2 * 86400000 && Date.parse(e.d) <= Date.now() + 3600000);
  return false;
}
async function news() {
  try { bankEvents = (await readJson('data/calendar.json')).events || []; } catch { bankEvents = []; }
  try { spxDay = ((await readJson('data/recap.json')).perf || []).find(p => p.k === 'SPX')?.d ?? null; } catch { spxDay = null; }
  const path = 'data/news.json';
  const old = (await readJson(path)) || {};
  const out = { updated: new Date().toISOString() };
  const cutoff = Date.now() - 72 * 3600 * 1000;
  const taken = new Set();
  for (const [key, cfg] of Object.entries(FEEDS)) {
    let items = [], fetched = 0;
    // several independent sources every time, so one refusing never leaves the section stale
    // all sources of a section at once, each capped at ~10 s, so news never holds up the release watch
    const jobs = [...cfg.primary, ...(cfg.bing || [])].map((url, i) => (async () => { if (url.includes('news.google.com')) await sleep(i * 400); return parseRss(await getRetry(url)); })());
    const ext = (cfg.extra || []).map(f => (async () => { let more = parseRss(await get(f.url, 10000), f.source); if (f.filter) more = more.filter(x => typeof f.filter === 'function' ? f.filter(x.t) : f.filter.test(x.t)); return more; })());
    for (const r of await Promise.allSettled([...jobs, ...ext])) {
      if (r.status === 'fulfilled') { fetched += r.value.length; items.push(...r.value); } else console.log('news', key, String(r.reason?.message || r.reason).slice(0, 120));
    }
    if (items.length < 6) {
      for (const f of cfg.fallback) {
        try { let more = parseRss(await get(f.url, 10000), f.source); if (f.filter) more = more.filter(x => f.filter.test(x.t)); items.push(...more); }
        catch (e) { console.log('news fallback', key, String(e.message || e)); }
      }
    }
    items.forEach(x => { x.s = cleanSrc(x.s).replace(/ on MSN$/, ''); });
    // keep what we already had: a source refusing this round can never push older headlines to the top.
    // Old items go through the same filters, so a rule added later also cleans what is already on the site.
    items.push(...(old[key] || []));
    items = items.filter(x => okNews(key, cfg, x));
    if (key === 'gold') items = priceOutliers(items);
    // Arabic headlines only; English ones only if a section would otherwise be nearly empty
    const ar = items.filter(x => AR.test(x.t));
    if (new Set(ar.map(x => x.u)).size >= 6) items = ar;
    const seen = new Set(), seenU = new Set(), kept = [], perSrc = new Map();
    for (const x of items.filter(x => Date.parse(x.d) >= cutoff && Date.parse(x.d) <= Date.now() + 600000).sort((a, b) => b.d.localeCompare(a.d))) {
      const k = x.t.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 60);
      if (seen.has(k) || seenU.has(x.u) || taken.has(x.u) || taken.has(k)) continue;
      // the same story from many outlets: keep the newest wording only
      const w = words(x.t); if (kept.some(y => similar(w, y.w))) continue;
      const src = x.s || '?'; if ((perSrc.get(src) || 0) >= 3) continue;
      seen.add(k); seenU.add(x.u); perSrc.set(src, (perSrc.get(src) || 0) + 1); kept.push({ x, w });
      if (kept.length >= 30) break;
    }
    items = kept.map(k => k.x);
    // a headline shown in one section is not repeated in the next
    for (const x of items) { taken.add(x.u); taken.add(x.t.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 60)); }
    out[key] = items;
    const newest = out[key][0] ? Math.round((Date.now() - Date.parse(out[key][0].d)) / 60000) : -1;
    console.log('news', key, 'fetched', fetched, 'kept', items.length, 'newest', newest, 'min ago');
  }
  await writeIfChanged(path, out);
}

/* ---------------- Weekly recap ----------------
   Week performance (TradingView scanner), the week's key results (kept even after the calendar rolls over),
   and big-tech earnings for the coming days. */
const KW = 3 * 3600000;
const kwDate = t => new Date(t + KW);
function recapWeek(now = Date.now()) {
  const k = kwDate(now); const wd = k.getUTCDay(); // 0 Sun .. 6 Sat (Kuwait calendar day)
  const back = wd === 0 ? 6 : wd === 6 ? 5 : wd - 1; // days back to Monday
  const mon = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate() - back) - KW; // Monday 00:00 Kuwait
  return { from: mon, to: mon + 5 * 86400000 - 1, final: wd === 0 || wd === 6 };
}
const ASSETS = [
  ['XAU', 'OANDA:XAUUSD', 'الذهب', 'metals'], ['XAG', 'TVC:SILVER', 'الفضة', 'metals'],
  ['SPX', 'SP:SPX', 'S&P 500', 'stocks'], ['NDX', 'NASDAQ:NDX', 'ناسداك 100', 'stocks'], ['DJI', 'DJ:DJI', 'داو جونز', 'stocks'],
  ['BTC', 'BITSTAMP:BTCUSD', 'البتكوين', 'crypto'], ['ETH', 'BITSTAMP:ETHUSD', 'الإيثيريوم', 'crypto'], ['TOTAL', 'CRYPTOCAP:TOTAL', 'سوق الكريبتو', 'crypto'],
  ['DXY', 'TVC:DXY', 'مؤشر الدولار', 'usd']
];
const MEGA = ['NASDAQ:AAPL', 'NASDAQ:MSFT', 'NASDAQ:NVDA', 'NASDAQ:AMZN', 'NASDAQ:GOOGL', 'NASDAQ:META', 'NASDAQ:TSLA', 'NASDAQ:AVGO', 'NASDAQ:NFLX', 'NASDAQ:AMD',
  'NASDAQ:COST', 'NASDAQ:PLTR', 'NASDAQ:ADBE', 'NASDAQ:INTC', 'NASDAQ:MU', 'NASDAQ:PANW', 'NASDAQ:COIN', 'NASDAQ:MSTR', 'NYSE:BRK.B', 'NYSE:JPM', 'NYSE:V', 'NYSE:MA',
  'NYSE:WMT', 'NYSE:ORCL', 'NYSE:LLY', 'NYSE:UNH', 'NYSE:XOM', 'NYSE:HD', 'NYSE:LOW', 'NYSE:TGT', 'NYSE:CRM', 'NYSE:BAC', 'NYSE:DIS', 'NYSE:NKE', 'NYSE:BABA', 'NYSE:TSM', 'NYSE:SNOW'];
async function scan(market, tickers, columns) {
  const r = await fetch(`https://scanner.tradingview.com/${market}/scan`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({ symbols: { tickers }, columns }), signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error('scan ' + r.status);
  const j = await r.json(); return new Map((j.data || []).map(x => [x.s, x.d]));
}
async function recap() {
  const path = 'data/recap.json';
  const old = (await readJson(path)) || {};
  const now = Date.now(), wk = recapWeek(now);
  const out = { updated: new Date().toISOString(), week: { from: new Date(wk.from).toISOString(), to: new Date(wk.to).toISOString(), final: wk.final } };
  // 1) performance
  try {
    const m = await scan('global', ASSETS.map(a => a[1]), ['close', 'Perf.W', 'Perf.1M', 'change']);
    out.perf = ASSETS.map(([k, s, n, g]) => { const d = m.get(s); return d ? { k, n, g, c: d[0], w: d[1], m: d[2], d: d[3] } : null; }).filter(Boolean);
  } catch (e) { console.log('recap perf', String(e.message || e)); }
  if (!out.perf?.length) out.perf = old.perf || [];
  // 2) results of the week (High + USD Medium), merged with what we kept earlier for the same week
  const cal = (await readJson('data/calendar.json'))?.events || [];
  const keep = new Map();
  if (old.week?.from === out.week.from) (old.results || []).forEach(e => keep.set(e.d + '|' + e.c + '|' + e.t, e));
  cal.forEach(e => { const t = Date.parse(e.d); if (t >= wk.from && t <= Math.min(now, wk.to + 2 * 86400000) && e.a && (e.i === 'High' || (e.i === 'Medium' && e.c === 'USD'))) keep.set(e.d + '|' + e.c + '|' + e.t, { t: e.t, c: e.c, d: e.d, i: e.i, f: e.f, p: e.p, a: e.a }); });
  out.results = [...keep.values()].sort((a, b) => a.d.localeCompare(b.d));
  const until = now + 8 * 86400000;
  // 4) big-tech earnings in the next 8 days
  try {
    const m = await scan('america', MEGA, ['description', 'earnings_release_next_date', 'earnings_per_share_forecast_next_fq', 'market_cap_basic']);
    out.earnings = MEGA.map(s => { const d = m.get(s); if (!d || !d[1]) return null; const t = d[1] * 1000; if (t < now - 12 * 3600000 || t > until) return null;
      return { s: s.split(':')[1], n: d[0], d: new Date(t).toISOString(), eps: d[2], cap: d[3] }; }).filter(Boolean).sort((a, b) => a.d.localeCompare(b.d) || b.cap - a.cap);
  } catch (e) { console.log('recap earnings', String(e.message || e)); out.earnings = old.earnings || []; }
  return writeIfChanged(path, out);
}

/* ---------------- Fear & Greed ---------------- */
async function sentiment() {
  const path = 'data/sentiment.json';
  const old = (await readJson(path)) || {};
  const out = { updated: new Date().toISOString() };
  try {
    const j = JSON.parse(await get('https://api.alternative.me/fng/?limit=31'));
    const h = (j.data || []).map(x => ({ v: +x.value, t: +x.timestamp * 1000 }));
    if (h.length) out.crypto = { v: h[0].v, t: h[0].t, prev: h[1]?.v, week: h[7]?.v, month: h[30]?.v, hist: h.slice(0, 31).reverse().map(x => x.v) };
  } catch (e) { console.log('fng crypto', String(e.message || e)); }
  try {
    const r = await fetch('https://production.dataviz.cnn.io/index/fearandgreed/graphdata', { headers: { 'user-agent': UA, referer: 'https://edition.cnn.com/', accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
    if (!r.ok) throw new Error('cnn ' + r.status);
    const j = await r.json(); const f = j.fear_and_greed;
    const hist = (j.fear_and_greed_historical?.data || []).slice(-31).map(x => Math.round(x.y));
    if (f) out.stocks = { v: Math.round(f.score), t: Date.parse(f.timestamp), prev: Math.round(f.previous_close), week: Math.round(f.previous_1_week), month: Math.round(f.previous_1_month), hist };
  } catch (e) { console.log('fng stocks', String(e.message || e)); }
  out.crypto ??= old.crypto; out.stocks ??= old.stocks;
  return writeIfChanged(path, out);
}

/* ---------------- Push notifications (OneSignal) ----------------
   15 minutes before every high-impact release, and again when its actual figure lands.
   push-config.json holds the public App ID; the API key comes from the ONESIGNAL_API_KEY secret. */
import { createHash } from 'node:crypto';
const IMPACT = [
  { re: /Speaks|Testif|Press Conference|Statement|Minutes|Meeting|Speech|Hearing|Summary|Summit/i, up: null },
  { re: /Funds Rate|Rate Decision|Interest Rate|Cash Rate|Bank Rate|Refinancing Rate|Policy Rate|Deposit Facility/i, up: 'hawk' },
  { re: /CPI|PCE|PPI|Inflation|Price Index|Employment Cost|Average Hourly Earnings/i, up: 'hawk' },
  { re: /Unemployment Rate/i, up: 'weak' }, { re: /Claims/i, up: 'weak' }
];
const CUR = { USD: 'الدولار', EUR: 'اليورو', GBP: 'الجنيه', JPY: 'الين', CNY: 'اليوان' };
function effectLine(e, dir) { // dir: 'up' | 'down' relative to forecast
  const g = IMPACT.find(x => x.re.test(e.t)); const up = g ? g.up : 'hawk'; if (!up) return '';
  const curUp = (up === 'hawk') === (dir === 'up'); // currency strengthens?
  const a = s => s ? '▲' : '▼';
  if (e.c === 'USD') return `الدولار ${a(curUp)} · الذهب ${a(!curUp)} · الفضة ${a(!curUp)} · البتكوين ${a(!curUp)}`;
  return `${CUR[e.c] || e.c} ${a(curUp)} · الدولار ${a(!curUp)} (غير مباشر)`;
}
const uuidOf = s => { const h = createHash('sha1').update(s).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const hhmm = t => new Date(t + KW).toISOString().slice(11, 16);
async function sendPush(cfg, key, heading, body) {
  const r = await fetch('https://api.onesignal.com/notifications?c=push', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Key ' + process.env.ONESIGNAL_API_KEY },
    body: JSON.stringify({ app_id: cfg.appId, included_segments: ['Total Subscriptions'], target_channel: 'push', idempotency_key: uuidOf(key),
      headings: { en: heading, ar: heading }, contents: { en: body, ar: body }, url: 'https://traderholic.github.io/#calendar',
      chrome_web_icon: 'https://traderholic.github.io/icons/icon-192.png', ttl: 3600 }),
    signal: AbortSignal.timeout(20000)
  });
  const txt = await r.text(); console.log('push', r.status, key, txt.slice(0, 200));
  return r.ok;
}
function resultLine(e) {
  if (VOTES.test(e.t)) return `${e.t}: ${e.a}` + (e.f ? ` (المتوقع ${e.f})` : '');
  const a = num(e.a), f = num(e.f);
  if (IMPACT[1].re.test(e.t)) {
    const p = num(e.p); const w = p == null || a == null ? '' : a > p ? 'رفع' : a < p ? 'خفض' : 'تثبيت';
    const vs = f == null ? '' : a > f ? ' (أعلى من المتوقع)' : a < f ? ' (أقل من المتوقع)' : ' (مثل المتوقع)';
    const dir = f == null || a === f ? null : a > f ? 'up' : 'down';
    return `${e.t}: ${e.a}${w ? ' · ' + w : ''}${vs}` + (dir ? '\n' + effectLine(e, dir) : '');
  }
  if (f == null) return `${e.t}: ${e.a}`;
  const dir = a > f ? 'up' : a < f ? 'down' : 'eq';
  const word = dir === 'up' ? 'أعلى من المتوقع ⬆️' : dir === 'down' ? 'أقل من المتوقع ⬇️' : 'مطابق للمتوقع';
  return `${e.t}: ${e.a} (المتوقع ${e.f}) ${word}` + (dir === 'eq' ? '' : '\n' + effectLine(e, dir));
}
function rateHeadline(e) {
  const a = num(e.a), p = num(e.p); const bank = { USD: 'الفيدرالي', EUR: 'المركزي الأوروبي', GBP: 'بنك إنجلترا', JPY: 'بنك اليابان' }[e.c] || 'البنك المركزي';
  if (a == null || p == null) return `قرار ${bank}: ${e.a}`;
  return a > p ? `${bank} يرفع الفائدة إلى ${e.a}` : a < p ? `${bank} يخفض الفائدة إلى ${e.a}` : `${bank} يثبت الفائدة عند ${e.a}`;
}
async function pushAlerts() {
  const cfg = await readJson('push-config.json');
  if (!cfg?.appId || !process.env.ONESIGNAL_API_KEY) return false;
  const logPath = 'data/push-log.json';
  const log = (await readJson(logPath)) || { sent: {} };
  const now = Date.now(); let changed = false;
  for (const [k, t] of Object.entries(log.sent)) if (now - Date.parse(t) > 4 * 86400000) { delete log.sent[k]; changed = true; }
  const cal = (await readJson('data/calendar.json'))?.events || [];
  const hi = cal.filter(e => e.i === 'High' && !e.m);
  const byTime = new Map(); hi.forEach(e => { const k = e.d; if (!byTime.has(k)) byTime.set(k, []); byTime.get(k).push(e); });
  for (const [d, list] of byTime) {
    const t = Date.parse(d);
    // before
    const preKey = 'pre|' + d + '|' + list.map(e => e.c + e.t).join(',');
    if (t - now > 0 && t - now <= 15.5 * 60000 && !log.sent[preKey] && !list.some(e => e.a)) {
      const mins = Math.max(1, Math.round((t - now) / 60000));
      const body = list.map(e => `${e.c} · ${e.t}${e.f ? ' (المتوقع ' + e.f + ')' : ''}`).join('\n') + '\nانتبه: السبريد يتسع والحركة تكون قوية.';
      const mw = mins === 1 ? 'دقيقة' : mins === 2 ? 'دقيقتين' : mins <= 10 ? mins + ' دقائق' : mins + ' دقيقة';
      if (await sendPush(cfg, preKey, `⏰ خبر قوي بعد ${mw} · ${hhmm(t)} بتوقيت الكويت`, body)) { log.sent[preKey] = new Date().toISOString(); changed = true; }
    }
    // after: send as soon as figures land. Items of the same time slot that arrive within ~30 s go in one alert;
    // anything arriving later gets its own alert, so nobody waits on a slow item.
    const withFig = list.filter(e => !IMPACT[0].re.test(e.t));
    const fresh = withFig.filter(e => e.a && !log.sent['res1|' + keyOf(e)]);
    if (fresh.length && now - t < 60 * 60000) {
      const seenK = 'seen|' + d;
      if (!log.sent[seenK]) { log.sent[seenK] = new Date().toISOString(); changed = true; }
      const waiting = withFig.some(e => !e.a) && now - Date.parse(log.sent[seenK]) < 30000 && now - t < 3 * 60000;
      if (!waiting) {
        const lines = fresh.map(resultLine);
        const resKey = 'res|' + d + '|' + fresh.map(e => e.c + e.t).join(',');
        const rate = fresh.find(e => IMPACT[1].re.test(e.t));
        const head = rate ? `🏦 ${rateHeadline(rate)}` : `📊 صدر الخبر · ${fresh[0].c} · ${hhmm(t)}`;
        if (await sendPush(cfg, resKey, head, lines.join('\n'))) { fresh.forEach(e => { log.sent['res1|' + keyOf(e)] = new Date().toISOString(); }); changed = true; }
      }
    }
  }
  if (changed) await writeFile(logPath, JSON.stringify(log));
  return changed;
}

/* ---------------- Summaries of high-impact events ----------------
   After a central-bank decision, speech or press conference (and after big data releases), collect the first
   wire headlines (English wires publish within minutes), translate them to Arabic, push a short summary and
   keep it in data/summaries.json so the calendar can show it under the event. */
const WIRES = /Reuters|Bloomberg|CNBC|Wall Street Journal|WSJ|Financial Times|MarketWatch|Barron|Axios|AP News|Associated Press|FXStreet|ForexLive|Investing\.com|Yahoo|Fox Business|Business Insider|Kitco|CNN|Morningstar|Nasdaq|The Hill|Politico|NBC|CBS|ABC|Forbes|Fortune|Coindesk|Cointelegraph|The Block|Federal Reserve/i;
const NOT_NEWS = /watch live|live:|livestream|live updates|preview|what to expect|ahead of|to speak|will speak|set to|schedule|how to watch|calendar|week ahead|podcast|video/i;
const BANK = { USD: 'Fed', EUR: 'ECB', GBP: '"Bank of England"', JPY: '"Bank of Japan"' };
const BANK_AR = { USD: 'الفيدرالي', EUR: 'المركزي الأوروبي', GBP: 'بنك إنجلترا', JPY: 'بنك اليابان' };
const TOPIC = [
  [/CPI|Inflation/i, 'inflation CPI'], [/PCE/i, 'PCE inflation'], [/PPI/i, 'producer prices PPI'],
  [/Non-Farm|NFP|Payrolls/i, 'payrolls jobs report'], [/Unemployment Rate/i, 'unemployment rate'], [/Claims/i, 'jobless claims'],
  [/GDP/i, 'GDP economy'], [/Retail Sales/i, 'retail sales'], [/ISM|PMI/i, 'ISM PMI'], [/JOLTS/i, 'job openings JOLTS']
];
function summaryQuery(e) {
  const bank = BANK[e.c]; if (!bank) return null;
  const name = (e.t.match(/([A-Z][a-z]+(?: (?:de|van|von|del|da|di) [A-Z][a-z]+)?) (?:Speaks|Testifies|Speech)/) || [])[1];
  if (IMPACT[0].re.test(e.t) || IMPACT[1].re.test(e.t)) return name ? `(${name.includes(' ') ? '"' + name + '"' : name} OR ${bank}) when:2h` : `(${bank} OR "rate decision") when:2h`;
  if (e.c !== 'USD') return null;
  const tp = TOPIC.find(([re]) => re.test(e.t)); return tp ? `US ${tp[1]} when:2h` : null;
}
const tidyAr = s => s.trim().replace(/\s*من بنك الاحتياطي الفيدرالي/g, '').replace(/بنك الاحتياطي الفيدرالي/g, 'الفيدرالي').replace(/^و(يقول|يرى|قال|يحذر)/, '$1').replace(/\s{2,}/g, ' ');
async function translateAr(text) {
  try { // Google's dictionary endpoint (works from servers), then MyMemory as a fallback
    const r = await fetch('https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=ar&q=' + encodeURIComponent(text), { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(12000) });
    if (r.ok) { const j = await r.json(); const out = Array.isArray(j) ? (Array.isArray(j[0]) ? j[0][0] : j[0]) : null; if (typeof out === 'string' && /[\u0600-\u06FF]/.test(out)) return tidyAr(out); }
  } catch { /* try the next one */ }
  try {
    const r = await fetch('https://api.mymemory.translated.net/get?langpair=en|ar&q=' + encodeURIComponent(text), { signal: AbortSignal.timeout(12000) });
    if (r.ok) { const j = await r.json(); const out = j?.responseData?.translatedText; if (out && /[\u0600-\u06FF]/.test(out)) return tidyAr(out); }
  } catch { /* give up */ }
  return null;
}
const SAYS = /\bsays?\b|\bsaid\b|\bsees\b|\bwarns?\b|\bsignals?\b|\bstresses\b|\bexpects?\b|\bholds?\b|\bcuts?\b|\braises?\b|\bkeeps?\b|\bleaves?\b|\brises?\b|\bfalls?\b|\bjumps?\b|\bslows?\b|\bcools?\b|\bbeats?\b|\bmiss(es)?\b|:/i;
// data releases: a wire headline after the release with a figure or a move word is the news itself ("payrolls fell by 6,000")
const DATA_HEAD = /\d|\bfell\b|\bfalls?\b|\brose\b|\brises?\b|\blost\b|\bshed\b|\badded\b|\badds?\b|unexpectedly|\bjump|\bdrop|\bdeclin|\bclimb|\bedge|\btick|\bslump|\bsurge|\bbeat|\bmiss|\bcool|\bslow|\bhot/i;
function pickHeadlines(items, since, max, skip = new Set(), mustWire = false, name = '') {
  const words = t => new Set(t.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 3));
  const score = x => (SAYS.test(x.t) ? 3 : 0) + (name && x.t.includes(name) ? 2 : 0) + (WIRES.test(x.s) ? 1.5 : 0);
  const picked = [];
  const good = items.filter(x => Date.parse(x.d) >= since && !NOT_NEWS.test(x.t) && !skip.has(x.t) && (!mustWire || WIRES.test(x.s)) && (SAYS.test(x.t) || (mustWire && DATA_HEAD.test(x.t))))
    .sort((a, b) => score(b) - score(a) || Date.parse(b.d) - Date.parse(a.d));
  for (const x of good) {
    const w = words(x.t);
    if (picked.some(p => { let n = 0; w.forEach(z => { if (p.w.has(z)) n++; }); return n / Math.max(1, Math.min(w.size, p.w.size)) > 0.45; })) continue;
    picked.push({ x, w }); if (picked.length === max) break;
  }
  return picked.map(p => p.x);
}
// Headlines for summaries: Google News first, then Bing News, then the fast FX wires (a runner IP can get blocked by one of them).
async function fetchSummaryHeadlines(q, kw) {
  const plain = q.replace(/\s*when:\S+/g, '');
  // InvestingLive (formerly ForexLive) posts central-bank remarks within a minute or two, so it is always read first;
  // the search engines add depth. FXStreet answers runners with 403, so it is not used.
  const tries = [
    ['https://investinglive.com/feed/news', 'InvestingLive'],
    [`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US%3Aen`, null],
    [`https://www.bing.com/news/search?q=${encodeURIComponent(plain)}&format=rss&qft=sortbydate%3d%221%22`, null]
  ];
  let engines = 0;
  let all = [];
  for (const [url, src] of tries) {
    try {
      let items = parseRss(await get(url), src || '');
      items.forEach(x => { if (!x.s) { try { x.s = new URL(x.u).hostname.replace(/^www\./, ''); } catch { /* keep empty */ } } x.s = x.s.replace(/<[^>]*>/g, ''); });
      items = items.filter(x => kw.test(x.t)); // every source: only headlines about this event (searches also return sports, other people)
      all = all.concat(items);
      if (!src && items.length >= 5 && ++engines) break; // one search engine answered well; no need for the second
    } catch (err) { console.log('summary src', String(err.message || err).slice(0, 120)); }
  }
  return all;
}
const SUM_LAST = new Map();
async function summaries() {
  const path = 'data/summaries.json';
  const store = (await readJson(path)) || {};
  const now = Date.now(); let changed = false;
  for (const k of Object.keys(store)) if (now - Date.parse(store[k].at || 0) > 8 * 86400000) { delete store[k]; changed = true; }
  const cal = (await readJson('data/calendar.json'))?.events || [];
  // one summary per time slot: prefer the speech / press conference / rate decision, else the first data item
  const slots = new Map();
  for (const e of cal) { if (e.i !== 'High' || !summaryQuery(e)) continue; const t = Date.parse(e.d); if (!(now - t > 3 * 60000 && now - t < 95 * 60000)) continue;
    const cur = slots.get(e.d); const rank = x => IMPACT[0].re.test(x.t) ? 0 : IMPACT[1].re.test(x.t) ? 1 : 2; if (!cur || rank(e) < rank(cur)) slots.set(e.d, e); }
  const cfg = await readJson('push-config.json');
  for (const [d, e] of slots) {
    const t = Date.parse(d), key = keyOf(e), cur = store[key];
    const isTalk = IMPACT[0].re.test(e.t) || IMPACT[1].re.test(e.t);
    // stage 1 as soon as there is 1 relevant headline (talks) or 2 after 6 min (data); stage 2 update after 15 min for talks
    const stage = !cur ? 1 : (isTalk && cur.stage === 1 && now - t > 15 * 60000) ? 2 : 0;
    if (!stage) continue;
    const isDoc = !isTalk && /Minutes|Statement/i.test(e.t); // text releases (FOMC minutes, policy statement): headlines land within ~1-3 min
    if (!isTalk && now - t < (isDoc ? 2 : 6) * 60000) continue;
    if (now - (SUM_LAST.get(key + stage) || 0) < 60000) continue; // at most one news query a minute per event
    SUM_LAST.set(key + stage, now);
    let items = [];
    const nm0 = (e.t.match(/([A-Z][a-z]+(?: (?:de|van|von|del|da|di) [A-Z][a-z]+)?) (?:Speaks|Testifies|Speech)/) || [])[1];
    const POLICY = 'rate|inflation|policy|econom|labou?r|jobs|prices|hike|cut|growth|recession|tariff|yields?|currency|sterling|dollar|euro|yen';
    const kw0 = new RegExp([nm0, { USD: 'Fed|FOMC|Federal Reserve', EUR: 'ECB|Lagarde', GBP: 'BoE|Bank of England|Bailey', JPY: 'BoJ|Bank of Japan|Ueda' }[e.c] || 'Fed'].filter(Boolean).join('|') + (isTalk ? '' : '|' + (TOPIC.find(([re]) => re.test(e.t)) || [, ''])[1].split(' ').join('|')), 'i');
    const bankRe = { USD: /\bFed\b|FOMC|Federal Reserve/i, EUR: /\bECB\b|European Central Bank/i, GBP: /\bBoE\b|\bBOE\b|Bank of England/i, JPY: /\bBoJ\b|\bBOJ\b|Bank of Japan/i }[e.c] || /\bFed\b/;
    // the central bank itself, never a look-alike acronym (India's 'ECB' = external commercial borrowing)
    const NOT_BANK = /India|Indian|\bECBs\b|borrowing|fundrais|rupee|\bRBI\b/i;
    const kw = isTalk ? { test: t => !NOT_BANK.test(t) && ((bankRe.test(t) && new RegExp(POLICY + '|says|said|warns|signals|speech|president|chief|governor|chair', 'i').test(t)) || (!!nm0 && t.includes(nm0.split(' ').at(-1)))) }
      : isDoc ? { test: t => bankRe.test(t) && /minutes|statement|officials|policymakers/i.test(t) } : kw0;
    items = await fetchSummaryHeadlines(summaryQuery(e), kw);
    if (!items.length) continue;
    const skip = new Set((cur?.items || []).map(x => x.en));
    const nm = (e.t.match(/([A-Z][a-z]+(?: (?:de|van|von|del|da|di) [A-Z][a-z]+)?) (?:Speaks|Testifies|Speech)/) || [])[1] || '';
    const picked = pickHeadlines(items, isTalk || isDoc ? t - 3 * 60000 : t, 3, skip, !isTalk, nm);
    console.log('summary check', stage, e.t, 'headlines', items.length, 'picked', picked.length);
    // data releases: one headline from a top wire is enough (it is usually out within minutes); otherwise wait for two
    const topWire = picked.some(x => /Bloomberg|Reuters|Associated Press|\bAP\b|CNBC|Wall Street Journal|MarketWatch|Dow Jones/i.test(x.s || ''));
    if (picked.length < (isTalk || isDoc || topWire ? 1 : 2)) { if (stage === 2 && now - t > 80 * 60000) { cur.stage = 3; changed = true; } continue; }
    const out = [];
    for (const x of picked) out.push({ en: x.t, ar: (await translateAr(x.t)) || x.t, s: x.s, u: x.u, d: x.d });
    const entry = cur || { t: e.t, c: e.c, d: e.d, items: [] };
    entry.items = [...(entry.items || []), ...out]; entry.stage = stage; entry.at = new Date().toISOString();
    store[key] = entry; changed = true;
    console.log('summary', stage, e.c, e.t, out.map(x => x.ar).join(' | '));
    if (cfg?.appId && process.env.ONESIGNAL_API_KEY && !process.env.DRY) {
      const who = (e.t.match(/([A-Z][a-z]+(?: (?:de|van|von|del|da|di) [A-Z][a-z]+)?) (?:Speaks|Testifies|Speech)/) || [])[1];
      const title = isTalk ? `🎙️ ${stage === 2 ? 'تحديث: ' : ''}أبرز ما قيل · ${BANK_AR[e.c] || e.c}${who ? ' (' + who + ')' : ''}` : `📰 ملخص الخبر · ${e.t}`;
      await sendPush(cfg, 'sum|' + stage + '|' + key, title, out.map(x => '• ' + x.ar).join('\n'));
    }
  }
  if (changed) await writeFile(path, JSON.stringify(store));
  return changed;
}

/* ---------------- Runner ----------------
   GitHub's scheduled runs are often late or skipped, so one job stays alive for hours and checks in a loop:
   every ~12 s around a release, every minute otherwise; news every 10 minutes. Changes are committed and pushed at once. */
import { execSync, execFileSync } from 'node:child_process';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sh = c => execSync(c, { stdio: 'pipe' }).toString().trim();
async function publish(msg) {
  sh('git add data');
  try { sh('git diff --cached --quiet'); return false; } catch { /* there are changes */ }
  sh(`git commit -q -m "${msg}"`);
  for (let i = 0; i < 5; i++) {
    try { sh('git pull -q --rebase origin main'); sh('git push -q origin main'); console.log(new Date().toISOString(), 'pushed:', msg); return true; }
    catch (e) { console.log('push retry', String(e.message || e).slice(0, 200)); await sleep(4000); }
  }
  return false;
}
await mkdir('data', { recursive: true });
if (process.argv.includes('--cal-test')) {
  const ev = await fetchFF(); const by = {}; ev.forEach(e => { by[e.d.slice(0, 10)] = (by[e.d.slice(0, 10)] || 0) + 1; }); console.log(by);
  for (const e of ev.filter(e => e.i !== 'Low' && Date.parse(e.d) > Date.now() - 864e5 && Date.parse(e.d) < Date.now() + 8 * 864e5)) console.log('EV|' + e.d + '|' + e.i + '|' + e.c + '|' + e.t + (e.m ? '|' + e.m : '') + (e.pv ? '|PV f=' + e.f + ' p=' + e.p : ''));
} else if (process.argv.includes('--fxs-test')) {
  // blank the actuals we already have for the last 2 days and see what FXStreet gives back
  const cal = await readJson('data/calendar.json'); const now = Date.now();
  const fx = await fetchFXS(now - 2 * 86400000 - 3600000, now + 3600000); console.log('fxs events', fx.length);
  const used = new Set(); let ok = 0, bad = 0, miss = 0;
  for (const e of cal.events) { if (!e.a || e.m || now - Date.parse(e.d) > 2 * 86400000) continue;
    const m = matchTV({ ...e, a: undefined }, fx, used); const a = m && fmtActual(m.actual, e, m); if (m) used.add(m.id);
    if (!a) { miss++; console.log('MISS', e.d, e.c, e.i, e.t, 'have', e.a); } else if (a === e.a) { ok++; console.log('OK  ', e.c, e.t, a, '<=', m.title); } else { bad++; console.log('DIFF', e.d, e.c, e.i, e.t, 'have', e.a, 'fxs', a, '<=', m.title); } }
  console.log('ok', ok, 'diff', bad, 'miss', miss);
} else if (process.argv.includes('--fxs-week')) {
  // readiness check: every upcoming High/Medium figure this week must have a matching FXStreet event (and a BLS series for US data)
  const cal = await readJson('data/calendar.json'); const now = Date.now();
  const fx = (await fetchFXS(now - 3600000, now + 7 * 86400000)).map(x => ({ ...x, actual: x.actual ?? x.previous ?? x.forecast ?? 0 }));
  console.log('fxs events', fx.length); let ok = 0, miss = 0;
  for (const e of cal.events) { if ((e.i !== 'High' && e.i !== 'Medium') || Date.parse(e.d) < now - 3600000 || /Speaks|Testif|Press Conference|Statement|Minutes|Meeting|Speech|Hearing|Auction|Holiday|Summary|Summit/i.test(e.t)) continue;
    if (VOTES.test(e.t)) { const fv = fx.map(x => ({ ...x, actual: /Vote/.test(x.title) ? (x.forecast ?? x.actual) : x.actual })); const v = votesFrom(e, fv); console.log(v ? 'OK  ' : 'MISS', e.d, e.i, e.c, e.t, 'forecast', e.f, 'built from fxs consensus', v); v ? ok++ : miss++; continue; }
    const m = matchTV({ ...e, a: undefined }, fx, new Set()); if (m) { ok++; console.log('OK  ', e.d, e.i, e.c, e.t, '<=', m.title, BLS[e.t] && e.c === 'USD' ? '(+BLS)' : ''); } else { miss++; console.log('MISS', e.d, e.i, e.c, e.t, 'p', e.p, 'f', e.f); } }
  console.log('ok', ok, 'miss', miss);
} else if (process.argv.includes('--bls-test')) {
  // dry run: latest published figures, compared with each calendar event's "previous" (the last release)
  const cal = (await readJson('data/calendar.json'))?.events || [];
  const evs = cal.filter(e => e.c === 'USD' && BLS[e.t]); const extra = Object.keys(BLS).filter(t => !evs.some(e => e.t === t)).map(t => ({ t, c: 'USD', d: new Date().toISOString(), p: '' }));
  const data = await fetchBLSSeries(Object.values(BLS).map(m => m.s), new Date().getUTCFullYear());
  for (const e of [...evs, ...extra]) { const pts = data.get(BLS[e.t].s); const ym = pts[0].ym;
    console.log('BLS|' + e.t + '|latest ' + Math.floor(ym / 12) + '-' + (ym % 12 + 1) + '|' + blsFigure(e, pts, ym) + '|calendar previous ' + (e.p || '-') + '|release ' + e.d + '|ref ' + (Math.floor(blsRefMonth(e) / 12) + '-' + (blsRefMonth(e) % 12 + 1)) + '|actual ' + (e.a || '-')); }
} else if (process.argv.includes('--week-test')) {
  const w = fetchFFWeek(weekSunday(0)).filter(e => CURRENCIES.has(e.c)); console.log('this week', weekSunday(0).toISOString(), w.length); for (const e of w.filter(e => e.i !== 'Low')) console.log(e.d, e.i, e.c, e.t, e.f, e.p);
} else if (process.argv.includes('--ff-test')) {
  // check the ForexFactory page source: node scripts/update.mjs --ff-test
  const m = await fetchFFActuals([Date.now() - 6 * 3600000]); console.log('ff size', m.size); for (const [k, v] of [...m].slice(0, 40)) console.log(k, v);
} else if (process.argv.includes('--summary-test')) {
  // dry run against a past event: node scripts/update.mjs --summary-test "<ISO date>|<currency>|<title>"
  const [d, c, t] = process.argv[process.argv.indexOf('--summary-test') + 1].split('|');
  const e = { d, c, t, i: 'High' }; console.log('query:', summaryQuery(e));
  const items = await fetchSummaryHeadlines(summaryQuery(e), /Warsh|Fed|FOMC/i);
  const nm = (t.match(/([A-Z][a-z]+(?: (?:de|van|von|del|da|di) [A-Z][a-z]+)?) (?:Speaks|Testifies|Speech)/) || [])[1] || '';
  for (const x of pickHeadlines(items, Date.parse(d) - 3 * 60000, 3, new Set(), !(IMPACT[0].re.test(t) || IMPACT[1].re.test(t)), nm)) console.log('-', x.d, x.s, '|', x.t, '\n  →', await translateAr(x.t));
} else if (process.argv.includes('--news-test')) {
  await news(); const d = await readJson('data/news.json');
  for (const k of ['gold', 'crypto', 'markets']) { console.log('==', k); for (const x of d[k].slice(0, 8)) console.log('  ', Math.round((Date.now() - Date.parse(x.d)) / 60000) + 'm', x.s, '|', x.t.slice(0, 80)); }
} else if (!process.argv.includes('--watch')) {
  await calendar().catch(e => console.log('calendar failed', e));
  await news().catch(e => console.log('news failed', e));
  await recap().catch(e => console.log('recap failed', e));
  await sentiment().catch(e => console.log('sentiment failed', e));
} else {
  const end = Date.now() + (Number(process.env.WATCH_MINUTES) || 330) * 60000;
  // Never hand over to the next job around a release: from 15 min before a High/Medium event until
  // 45 min after a High one (results + summaries), keep watching (job timeout leaves room for this).
  const busy = () => {
    try {
      const now = Date.now();
      return JSON.parse(readFileSync('data/calendar.json', 'utf8')).events.some(e => {
        const t = Date.parse(e.d); if (e.i !== 'High' && e.i !== 'Medium') return false;
        return t > now - (e.i === 'High' ? 45 : 10) * 60000 && t < now + 15 * 60000;
      });
    } catch { return false; }
  };
  // Around a release the loop does nothing but the calendar, alerts and summaries: no news or recap fetches that
  // could delay the actual figures (from 8 min before a High/Medium event until 15 min after a High one / 5 after a Medium).
  const hot = () => {
    try {
      const now = Date.now();
      return JSON.parse(readFileSync('data/calendar.json', 'utf8')).events.some(e => {
        if ((e.i !== 'High' && e.i !== 'Medium') || e.m) return false; const t = Date.parse(e.d);
        return t > now - (e.i === 'High' ? 15 : 5) * 60000 && t < now + 8 * 60000;
      });
    } catch { return false; }
  };
  const codeHash = () => { try { return createHash('sha1').update(readFileSync('scripts/update.mjs')).digest('hex'); } catch { return ''; } };
  const startHash = codeHash();
  let lastNews = 0, lastSlow = 0;
  while (Date.now() < end || (busy() && Date.now() < end + 25 * 60000)) {
    try { sh('git pull -q --rebase origin main'); } catch (e) { console.log('pull failed', String(e.message || e).slice(0, 200)); }
    if (codeHash() !== startHash && !busy()) {
      // new code was pushed: continue in a fresh process right away (no gap, no waiting for the next job)
      const rem = Math.max(1, Math.round((end - Date.now()) / 60000));
      console.log('code changed, restarting watcher for', rem, 'min');
      try { execFileSync('node', ['scripts/update.mjs', '--watch'], { stdio: 'inherit', env: { ...process.env, WATCH_MINUTES: String(rem) } }); } catch (e) { console.log('restart failed', String(e.message || e).slice(0, 200)); }
      process.exit(0);
    }
    const changed = await calendar().catch(e => { console.log('calendar failed', e); return false; });
    const pushed = await pushAlerts().catch(e => { console.log('push failed', e); return false; });
    if (changed || pushed) await publish('data: calendar update');
    if (await summaries().catch(e => { console.log('summaries failed', e); return false; })) await publish('data: event summary');
    if (!hot() && Date.now() - lastSlow > 30 * 60000) {
      lastSlow = Date.now();
      await recap().catch(e => console.log('recap failed', e));
      await sentiment().catch(e => console.log('sentiment failed', e));
      await publish('data: recap and sentiment');
    }
    if (!hot() && Date.now() - lastNews > 4 * 60000) {
      lastNews = Date.now();
      await news().catch(e => console.log('news failed', e));
      await publish('data: news update');
    }
    await sleep((await nextDelay().catch(() => 60)) * 1000);
  }
}
