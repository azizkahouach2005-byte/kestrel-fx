'use strict';

// Kestrel Gold: London opening-range breakout on 15-minute XAU/USD spot gold.
// Data: XAUS XAU/USD spot (primary), OKX XAUT/USDT / KuCoin PAXG/USDT tokenized gold (fallback); see gold-data.js.
//
// Rules, tested on spot XAU/USD 15m OHLC over 2021-01 to 2026-09 (scripts/gold-backtest.js --strategy=london --source=xauusd):
// 454 trades, 56.6% win, +0.24R average, profit factor 1.60, max drawdown 20.9% at 0.30 USD/oz round-trip cost.
// Flat 2022: +21.5R. Rising 2023-2025: +17.8R, +53.1R, +58.9R. Falling 2026 (Mar-Sep): -4.7R. Choppy 2021: -38.3R.
//   Range  : high and low of 08:00-11:00 London time.
//   Trend  : trade only with the daily trend: previous daily close above/below its 50-day EMA.
//   Entry  : first 15-minute close beyond the range between 11:00 and 14:00 London time.
//   Stop   : 1 x daily ATR(14) from the entry. At +1R move the stop to entry + 0.1R.
//   Trail  : after that, the stop trails 1.5R behind the best price since entry. No fixed target.
//   Hold   : until the stop is hit (can take days). Up to 3 positions, 0.5% risk each. One new trade a day.
//
// Runs on GitHub Actions every 15 minutes, around the clock, so trailing stops are watched overnight.
//   node scripts/gold-scalper.js              normal run
//   node scripts/gold-scalper.js --dry-run    print state and market, send nothing, change nothing
//   node scripts/gold-scalper.js --test-email send a test entry email, change nothing

const fs = require('node:fs/promises');
const path = require('node:path');
const { useFallbackSecrets, sendEmail, buildEntryEmail, buildExitEmail, buildSummaryEmail } = require('./gold-email');
const { fetchGoldData } = require('./gold-data');

const BAR_MS = 15 * 60 * 1000;
const RANGE_START_MIN = 8 * 60; // 08:00 London
const RANGE_END_MIN = 11 * 60; // 11:00 London
const ENTRY_END_MIN = 14 * 60; // 14:00 London
const MAX_POS = 3;
const RISK_PCT = 0.005;
const TRAIL_R = 1.5;
const SUMMARY_MIN = 18 * 60; // 18:00 UTC end-of-day summary
// Only open a trade on a bar that closed in the last 30 minutes. Bars from a missed run can still
// move stops, but they are too old to enter on.
const MAX_SIGNAL_AGE_MS = 30 * 60 * 1000;

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const testEmail = args.has('--test-email');

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function log(message) {
  console.log(`[gold ${stamp()}] ${message}`);
}

const fmt = (value, digits = 2) => Number(value).toFixed(digits);
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const utcTime = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const utcMinutes = (ms) => { const d = new Date(ms); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const isWeekday = (ms) => { const d = new Date(ms).getUTCDay(); return d >= 1 && d <= 5; };

const LONDON_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
function londonTime(ms) {
  const parts = LONDON_FMT.formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, minutes: (Number(get('hour')) % 24) * 60 + Number(get('minute')) };
}

function ema(values, span) {
  const k = 2 / (span + 1);
  const out = new Array(values.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i])) continue;
    prev = Number.isFinite(prev) ? values[i] * k + prev * (1 - k) : values[i];
    out[i] = prev;
  }
  return out;
}

function atrSeries(bars, len) {
  const tr = bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const pc = bars[i - 1].close;
    return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  });
  const out = new Array(bars.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < bars.length; i += 1) {
    sum += tr[i];
    if (i >= len) sum -= tr[i - len];
    if (i >= len - 1) out[i] = sum / len;
  }
  return out;
}

// Previous completed daily bar before dateKey: close, 50-day EMA and ATR(14).
function dailyContext(dailyBars, dateKey) {
  const closes = dailyBars.map((b) => b.close);
  const e50 = ema(closes, 50);
  const atr = atrSeries(dailyBars, 14);
  let pick = -1;
  for (let i = 0; i < dailyBars.length; i += 1) {
    if (utcDate(dailyBars[i].t) < dateKey) pick = i;
  }
  if (pick < 0) return null;
  const b = dailyBars[pick];
  return {
    date: utcDate(b.t),
    close: b.close,
    ema50: e50[pick],
    atr: atr[pick],
    atrPct: (atr[pick] / b.close) * 100,
  };
}

const openLine = (p) => `${p.side === 1 ? 'LONG' : 'SHORT'} from ${fmt(p.entry)}, stop now ${fmt(p.stop)}${p.active ? ' (trailing)' : ''}, opened ${utcTime(p.entryMs)} UTC`;

async function loadState(statePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, 'utf8'));
    if (parsed && parsed.version === 2) return parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') log(`State read warning: ${error.message}`);
  }
  return null;
}

async function main() {
  useFallbackSecrets();
  const dataDir = process.env.GOLD_DATA_DIR ? path.resolve(process.env.GOLD_DATA_DIR) : path.join(__dirname, '..', 'data-gold');
  const statePath = path.join(dataDir, 'gold-state.json');
  await fs.mkdir(dataDir, { recursive: true });

  const nowMs = Date.now();
  const nowLondon = londonTime(nowMs);
  const todayUtc = utcDate(nowMs);
  const feed = await fetchGoldData();
  if (feed.errors.length) log(`Data source warnings: ${feed.errors.join(' | ')}`);
  log(`Data source: ${feed.source}.`);

  // Only completed bars on trading days (Monday to Friday UTC, like the gold market).
  const bars = feed.bars.filter((b) => b.t + BAR_MS <= nowMs && isWeekday(b.t));
  const dailyBars = feed.daily.filter((b) => isWeekday(b.t));
  const latest = bars[bars.length - 1] || null;

  // Today's London opening range, from all fetched bars of that London date.
  const rangeFor = (date) => {
    let high = -Infinity;
    let low = Infinity;
    let n = 0;
    for (const b of bars) {
      const lt = londonTime(b.t);
      if (lt.date === date && lt.minutes >= RANGE_START_MIN && lt.minutes < RANGE_END_MIN) {
        high = Math.max(high, b.high);
        low = Math.min(low, b.low);
        n += 1;
      }
    }
    return n ? { date, high, low, bars: n } : null;
  };
  const range = rangeFor(nowLondon.date);
  const dailyNow = dailyContext(dailyBars, nowLondon.date);
  const scan = {
    now: utcTime(nowMs),
    latest: latest ? { t: latest.t, time: utcTime(latest.t), close: latest.close } : null,
    range,
    daily: dailyNow,
    source: feed.source,
  };

  log(`Gold scan ${scan.now} UTC | London ${nowLondon.date} ${String(Math.floor(nowLondon.minutes / 60)).padStart(2, '0')}:${String(nowLondon.minutes % 60).padStart(2, '0')}`);
  if (latest) log(`Latest closed 15m bar: ${scan.latest.time} UTC, close ${fmt(latest.close)}.`);
  log(range ? `London range today: high ${fmt(range.high)}, low ${fmt(range.low)} (${range.bars} bars).` : 'London range today: not available yet.');
  if (dailyNow) log(`Daily context ${dailyNow.date}: close ${fmt(dailyNow.close)}, 50-EMA ${fmt(dailyNow.ema50)} (trend ${dailyNow.close >= dailyNow.ema50 ? 'up' : 'down'}), ATR(14) ${fmt(dailyNow.atr)} (${fmt(dailyNow.atrPct, 2)}% of price).`);
  else log('Daily context: not available.');

  if (testEmail) {
    if (!dailyNow || !latest) throw new Error('Not enough market data for a test email.');
    const side = dailyNow.close >= dailyNow.ema50 ? 1 : -1;
    const entry = latest.close;
    const stop = side === 1 ? entry - dailyNow.atr : entry + dailyNow.atr;
    const mail = buildEntryEmail({
      side, entry, stop, R: dailyNow.atr, barTime: scan.latest.time,
      rangeHigh: range ? range.high : entry, rangeLow: range ? range.low : entry,
      daily: dailyNow, source: feed.source, test: true,
    });
    await sendEmail(mail.subject, mail.text, mail.html);
    return;
  }

  const state = await loadState(statePath);
  if (!state) {
    if (dryRun) {
      log('Dry run: no state file yet; the first live run will start tracking at the latest closed bar.');
      log('Dry run: no email sent, no state changed.');
      return;
    }
    if (!latest) throw new Error('No closed gold bars from the feed.');
    const fresh = { version: 2, lastT: latest.t, positions: [], pending: null, tradedDays: {}, events: [], summaryDate: null, range: null };
    await fs.writeFile(statePath, JSON.stringify(fresh, null, 2));
    log(`First run: started tracking at bar ${scan.latest.time} UTC. No historical trades opened, no email sent.`);
    return;
  }

  if (dryRun) {
    log(`State: ${state.positions.length} open position(s), pending entry: ${state.pending ? 'yes' : 'no'}, last processed bar ${utcTime(state.lastT)} UTC.`);
    for (const p of state.positions) log(`  ${openLine(p)}.`);
    const pendingBars = bars.filter((b) => b.t > state.lastT);
    log(`New completed bars to process: ${pendingBars.length}.`);
    log('Dry run: no email sent, no state changed.');
    return;
  }

  const newBars = bars.filter((b) => b.t > state.lastT);
  const oldest = bars[0] || null;
  if (oldest && newBars.length && oldest.t > state.lastT + BAR_MS) {
    log(`Data gap warning: feed starts at ${utcTime(oldest.t)} UTC, last processed bar was ${utcTime(state.lastT)} UTC. Bars in between are skipped.`);
  }
  const events = Array.isArray(state.events) ? state.events : [];
  const addEvent = (text) => events.push({ t: nowMs, date: todayUtc, text });

  for (const bar of newBars) {
    state.lastT = bar.t;
    const { date, minutes } = londonTime(bar.t);
    const barTime = utcTime(bar.t);

    // 1) Fill a pending entry at the open of the next bar (same London day).
    if (state.pending && state.pending.date !== date) state.pending = null;
    if (state.pending && state.pending.date === date) {
      const pend = state.pending;
      state.pending = null;
      const perUnit = Math.abs(bar.open - pend.stop);
      if (perUnit > 0 && state.positions.length < MAX_POS) {
        state.positions.push({
          side: pend.side, entry: bar.open, stop: pend.stop, R: pend.R, active: false, best: bar.open,
          entryMs: bar.t, date, signalTime: pend.signalTime, signalClose: pend.signalClose,
        });
        const dir = pend.side === 1 ? 'LONG' : 'SHORT';
        log(`Position opened: ${dir} at ${fmt(bar.open)}, stop ${fmt(pend.stop)}, R ${fmt(pend.R)}.`);
        addEvent(`Opened ${dir} at ${fmt(bar.open)}, stop ${fmt(pend.stop)}.`);
      } else {
        log('Signal not filled: position limit reached or invalid stop.');
      }
    }

    // 2) Manage open positions: initial stop, then trailing stop. Same order as the backtest.
    for (let k = state.positions.length - 1; k >= 0; k -= 1) {
      const p = state.positions[k];
      let exitPx = null;
      if (p.side === 1) {
        if (bar.low <= p.stop) exitPx = p.stop;
        else {
          if (!p.active && bar.high >= p.entry + p.R) { p.active = true; p.stop = p.entry + 0.1 * p.R; }
          if (p.active) { p.best = Math.max(p.best, bar.high); p.stop = Math.max(p.stop, p.best - TRAIL_R * p.R); }
        }
      } else {
        if (bar.high >= p.stop) exitPx = p.stop;
        else {
          if (!p.active && bar.low <= p.entry - p.R) { p.active = true; p.stop = p.entry - 0.1 * p.R; }
          if (p.active) { p.best = Math.min(p.best, bar.low); p.stop = Math.min(p.stop, p.best + TRAIL_R * p.R); }
        }
      }
      if (exitPx !== null) {
        const r = (p.side === 1 ? exitPx - p.entry : p.entry - exitPx) / p.R;
        const why = p.active ? 'trailing stop' : 'initial stop';
        state.positions.splice(k, 1);
        log(`Position closed: ${p.side === 1 ? 'LONG' : 'SHORT'} from ${fmt(p.entry)} at ${fmt(exitPx)} (${r >= 0 ? '+' : ''}${r.toFixed(2)}R, ${why}) on bar ${barTime} UTC.`);
        addEvent(`Closed ${p.side === 1 ? 'LONG' : 'SHORT'} at ${fmt(exitPx)} (${r >= 0 ? '+' : ''}${r.toFixed(2)}R, ${why}).`);
        const mail = buildExitEmail({
          side: p.side, entry: p.entry, exit: exitPx, r, entryTime: utcTime(p.entryMs), exitTime: barTime, reason: why,
          remaining: state.positions.map(openLine), openedDate: p.date, source: feed.source,
        });
        await sendEmail(mail.subject, mail.text, mail.html);
      }
    }

    // 3) Look for today's first breakout close in the 11:00-14:00 London window.
    if (minutes >= RANGE_END_MIN && minutes < ENTRY_END_MIN && !state.tradedDays[date] && !state.pending && state.positions.length < MAX_POS) {
      if (nowMs - (bar.t + BAR_MS) > MAX_SIGNAL_AGE_MS) {
        log(`Signal check skipped for bar ${barTime} UTC: it closed more than 30 minutes ago (missed run, market closed, or feed switch).`);
        continue;
      }
      const rg = state.range && state.range.date === date ? state.range : rangeFor(date);
      state.range = rg;
      const prev = dailyContext(dailyBars, date);
      if (rg && prev && Number.isFinite(prev.ema50) && Number.isFinite(prev.atr) && prev.atr > 0) {
        const longSig = prev.close > prev.ema50 && bar.close > rg.high;
        const shortSig = prev.close < prev.ema50 && bar.close < rg.low;
        if (longSig || shortSig) {
          const side = longSig ? 1 : -1;
          const stop = side === 1 ? bar.close - prev.atr : bar.close + prev.atr;
          state.tradedDays[date] = true;
          state.pending = { side, stop, R: prev.atr, date, signalClose: bar.close, signalTime: barTime };
          log(`Signal: ${side === 1 ? 'BUY' : 'SELL'} at close ${fmt(bar.close)}, stop ${fmt(stop)}, R ${fmt(prev.atr)}.`);
          const mail = buildEntryEmail({
            side, entry: bar.close, stop, R: prev.atr, barTime, rangeHigh: rg.high, rangeLow: rg.low,
            daily: prev, source: feed.source,
          });
          await sendEmail(mail.subject, mail.text, mail.html);
        }
      }
    }
  }

  // 4) End-of-day summary at 18:00 UTC, once a day, Monday to Friday.
  if (utcMinutes(nowMs) >= SUMMARY_MIN && isWeekday(nowMs) && state.summaryDate !== todayUtc) {
    const mail = buildSummaryEmail({
      date: todayUtc,
      openLines: state.positions.map(openLine),
      events: events.filter((e) => e.date === todayUtc).map((e) => e.text),
      range, daily: dailyNow, latest: scan.latest, source: feed.source,
    });
    await sendEmail(mail.subject, mail.text, mail.html);
    state.summaryDate = todayUtc;
  }

  // 5) Save state; drop records older than 7 days.
  const cutoff = utcDate(nowMs - 7 * 86400000);
  for (const d of Object.keys(state.tradedDays)) if (d < cutoff) delete state.tradedDays[d];
  state.events = events.filter((e) => e.date >= cutoff);
  state.range = range;
  await fs.writeFile(statePath, JSON.stringify(state, null, 2));
}

main().catch((error) => {
  console.error(`[gold ${stamp()}] FAILED: ${error.message}`);
  process.exit(1);
});
