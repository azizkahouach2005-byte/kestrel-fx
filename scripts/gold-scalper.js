'use strict';

// Kestrel Gold: same-day London scalp on 15-minute XAU/USD spot gold.
// Data: XAUS XAU/USD spot (primary), OKX XAUT/USDT / KuCoin PAXG/USDT tokenized gold (fallback); see gold-data.js.
//
// Rules, tested on spot XAU/USD 15m OHLC over 2021-01 to 2026-09 (scripts/gold-backtest.js --strategy=scalp --source=xauusd):
// 1092 trades, 44.7% win, +0.054R average, profit factor 1.15, max drawdown 13.8% at 0.30 USD/oz round-trip cost.
// Flat 2022: +5.3R. Rising 2023-2025: +17.3R, +14.2R, +27.5R. Falling 2026 (Mar-Sep): +5.3R. Choppy 2021: -10.6R.
// At 0.50 USD/oz cost: PF 1.09, still positive in 2022-2026. 2024-2026 (after the tuning window): PF 1.26, max DD 6.1%.
// Every trade opens and closes in the same London session. Median hold 3h15m, max 5h45m.
//   Range  : high and low of 08:00-11:00 London time.
//   Filter : range width must be at least 2.25 x ATR(14, 15m).
//   Trend  : trade only with the 15m trend: close beyond the 50-bar EMA and the EMA50 sloping the same way over 1 hour (4 bars).
//   Entry  : first 15m close beyond the range between 11:00 and 14:30 London time. Enter at market at the signal close.
//   Stop   : 4 x ATR(14, 15m) from the signal close. At +1R move the stop to the entry (break-even). No trail.
//   Target : 2.5R from the signal close.
//   Exit   : stop, target, or the close of the 17:00 London bar (17:15 London time), whichever comes first. One trade a day. No overnight hold.
//
// Runs on GitHub Actions every 15 minutes. GitHub's cron is often hours late, so each run dispatches the next
// run for the next 15-minute slot (workflow_dispatch); the cron entry is only a fallback that restarts the chain.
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
const ENTRY_START_MIN = 11 * 60; // 11:00 London
const ENTRY_END_MIN = 14 * 60 + 30; // 14:30 London
const EXIT_MIN = 17 * 60; // first bar starting at or after 17:00 London closes the trade (17:15 London)
const STOP_ATR_MULT = 4; // stop = 4 x ATR(14, 15m)
const TARGET_R = 2.5; // target = 2.5R
const MIN_RANGE_ATR = 2.25; // range width >= 2.25 x ATR(14, 15m)
const SLOPE_BARS = 4; // EMA50 vs its value 1 hour (4 bars) ago
const BE_AT_R = 1; // at +1R move the stop to the entry
const RISK_PCT = 0.005;
const SUMMARY_MIN = 18 * 60; // 18:00 UTC end-of-day summary
// Only open a trade on a bar that closed in the last 30 minutes. Bars from a missed run can still
// move stops, but they are too old to enter on.
const MAX_SIGNAL_AGE_MS = 30 * 60 * 1000;
const STATE_VERSION = 3;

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

// Previous completed daily bar before dateKey: close, 50-day EMA and ATR(14). Used for the daily summary only.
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

const openLine = (p) => `${p.side === 1 ? 'LONG' : 'SHORT'} from ${fmt(p.entry)}, stop now ${fmt(p.stop)}${p.be ? ' (break-even)' : ''}, opened ${utcTime(p.entryMs)} UTC`;

async function loadState(statePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, 'utf8'));
    if (parsed && parsed.version === STATE_VERSION) return parsed;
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
    if (!latest || bars.length < 15) throw new Error('Not enough market data for a test email.');
    const closes = bars.map((b) => b.close);
    const e50 = ema(closes, 50);
    const atr = atrSeries(bars, 14);
    const i = bars.length - 1;
    const R = STOP_ATR_MULT * atr[i];
    const slopeUp = i >= SLOPE_BARS && Number.isFinite(e50[i - SLOPE_BARS]) && e50[i] > e50[i - SLOPE_BARS];
    const side = Number.isFinite(e50[i]) && latest.close >= e50[i] && slopeUp ? 1 : -1;
    const entry = latest.close;
    const stop = side === 1 ? entry - R : entry + R;
    const target = side === 1 ? entry + TARGET_R * R : entry - TARGET_R * R;
    const trend = side === 1 ? 'up (close above 15m EMA50, EMA50 rose over the last hour)' : 'down (close below 15m EMA50, EMA50 fell over the last hour)';
    const mail = buildEntryEmail({
      side, entry, stop, target, R, barTime: scan.latest.time,
      rangeHigh: range ? range.high : entry, rangeLow: range ? range.low : entry,
      rangeATR: range ? (range.high - range.low) / atr[i] : MIN_RANGE_ATR,
      ema50: e50[i], trend, source: feed.source, test: true,
    });
    await sendEmail(mail.subject, mail.text, mail.html);
    return;
  }

  const state = await loadState(statePath);
  if (!state) {
    if (dryRun) {
      log('Dry run: no current state file; the first live run will start tracking at the latest closed bar.');
      log('Dry run: no email sent, no state changed.');
      return;
    }
    if (!latest) throw new Error('No closed gold bars from the feed.');
    const fresh = { version: STATE_VERSION, lastT: latest.t, position: null, tradedDays: {}, events: [], summaryDate: null };
    await fs.writeFile(statePath, JSON.stringify(fresh, null, 2));
    log(`First run: started tracking at bar ${scan.latest.time} UTC. No historical trades opened, no email sent.`);
    return;
  }

  if (dryRun) {
    log(`State: ${state.position ? '1 open position' : 'no open position'}, last processed bar ${utcTime(state.lastT)} UTC.`);
    if (state.position) log(`  ${openLine(state.position)}.`);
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

  // 15m indicators over all fetched completed bars (same in the backtest: continuous EMA50 and ATR(14)).
  const closes = bars.map((b) => b.close);
  const e50 = ema(closes, 50);
  const atr = atrSeries(bars, 14);

  for (const bar of newBars) {
    state.lastT = bar.t;
    const { date, minutes } = londonTime(bar.t);
    const barTime = utcTime(bar.t);
    const barCloseMs = bar.t + BAR_MS;

    // 1) Manage the open position on this bar. Same order as the backtest: stop, target, then break-even; then time exit.
    const pos = state.position;
    if (pos) {
      let exitPx = null;
      let why = '';
      if (date > pos.date) {
        // The 17:15 London exit was missed (bot was down). Close at the first price we see on a later day.
        exitPx = bar.open;
        why = 'time exit (late, London close)';
      } else if (date === pos.date) {
        if (pos.side === 1) {
          if (bar.low <= pos.stop) { exitPx = pos.stop; why = pos.be ? 'break-even stop' : 'initial stop'; }
          else if (bar.high >= pos.target) { exitPx = pos.target; why = `target (${TARGET_R}R)`; }
          else if (!pos.be && bar.high >= pos.entry + BE_AT_R * pos.R) { pos.be = true; pos.stop = pos.entry; }
        } else {
          if (bar.high >= pos.stop) { exitPx = pos.stop; why = pos.be ? 'break-even stop' : 'initial stop'; }
          else if (bar.low <= pos.target) { exitPx = pos.target; why = `target (${TARGET_R}R)`; }
          else if (!pos.be && bar.low <= pos.entry - BE_AT_R * pos.R) { pos.be = true; pos.stop = pos.entry; }
        }
        if (exitPx === null && minutes >= EXIT_MIN) { exitPx = bar.close; why = 'time exit (17:15 London)'; }
      }
      if (exitPx !== null) {
        const r = (pos.side === 1 ? exitPx - pos.entry : pos.entry - exitPx) / pos.R;
        state.position = null;
        log(`Position closed: ${pos.side === 1 ? 'LONG' : 'SHORT'} from ${fmt(pos.entry)} at ${fmt(exitPx)} (${r >= 0 ? '+' : ''}${r.toFixed(2)}R, ${why}) on bar ${barTime} UTC.`);
        addEvent(`Closed ${pos.side === 1 ? 'LONG' : 'SHORT'} at ${fmt(exitPx)} (${r >= 0 ? '+' : ''}${r.toFixed(2)}R, ${why}).`);
        const mail = buildExitEmail({
          side: pos.side, entry: pos.entry, exit: exitPx, r, entryTime: utcTime(pos.entryMs), exitTime: utcTime(barCloseMs), reason: why,
          remaining: state.position ? [openLine(state.position)] : [], openedDate: pos.date, source: feed.source,
        });
        await sendEmail(mail.subject, mail.text, mail.html);
      }
    }

    // 2) Look for today's signal at this bar's close (11:00-14:30 London, one trade a day).
    if (!state.position && minutes >= ENTRY_START_MIN && minutes < ENTRY_END_MIN && !state.tradedDays[date]) {
      if (nowMs - barCloseMs > MAX_SIGNAL_AGE_MS) {
        log(`Signal check skipped for bar ${barTime} UTC: it closed more than 30 minutes ago (missed run, market closed, or feed switch).`);
        continue;
      }
      const i = bars.findIndex((b) => b.t === bar.t);
      const rg = rangeFor(date);
      const a = i >= 0 ? atr[i] : NaN;
      const e = i >= 0 ? e50[i] : NaN;
      const ePrev = i >= SLOPE_BARS ? e50[i - SLOPE_BARS] : NaN;
      if (rg && Number.isFinite(a) && a > 0 && Number.isFinite(e) && Number.isFinite(ePrev)) {
        const rangeW = rg.high - rg.low;
        const rangeATR = rangeW / a;
        if (rangeATR >= MIN_RANGE_ATR) {
          const up = bar.close > e && e > ePrev;
          const down = bar.close < e && e < ePrev;
          const longSig = up && bar.close > rg.high;
          const shortSig = down && bar.close < rg.low;
          if (longSig || shortSig) {
            const side = longSig ? 1 : -1;
            const R = STOP_ATR_MULT * a;
            const entry = bar.close;
            const stop = side === 1 ? entry - R : entry + R;
            const target = side === 1 ? entry + TARGET_R * R : entry - TARGET_R * R;
            state.tradedDays[date] = true;
            state.position = {
              side, entry, stop, target, R, be: false, date,
              entryMs: barCloseMs, signalTime: barTime, rangeHigh: rg.high, rangeLow: rg.low,
              rangeATR, atr: a, ema50: e,
            };
            log(`Signal: ${side === 1 ? 'BUY' : 'SELL'} at close ${fmt(entry)}, stop ${fmt(stop)}, target ${fmt(target)}, R ${fmt(R)} (range ${fmt(rangeATR, 2)} x ATR).`);
            addEvent(`Opened ${side === 1 ? 'LONG' : 'SHORT'} at ${fmt(entry)}, stop ${fmt(stop)}, target ${fmt(target)}.`);
            const trend = side === 1
              ? `up (close ${fmt(entry)} above 15m EMA50, EMA50 rose over the last hour)`
              : `down (close ${fmt(entry)} below 15m EMA50, EMA50 fell over the last hour)`;
            const mail = buildEntryEmail({
              side, entry, stop, target, R, barTime, rangeHigh: rg.high, rangeLow: rg.low, rangeATR,
              rangeW, ema50: e, trend, source: feed.source,
            });
            await sendEmail(mail.subject, mail.text, mail.html);
          }
        } else {
          log(`Signal check for bar ${barTime} UTC: range width ${fmt(rangeW)} = ${fmt(rangeATR, 2)} x ATR, below the ${MIN_RANGE_ATR} x ATR minimum. No trade.`);
        }
      }
    }
  }

  // 3) End-of-day summary at 18:00 UTC, once a day, every day (weekends say the market is closed).
  if (utcMinutes(nowMs) >= SUMMARY_MIN && state.summaryDate !== todayUtc) {
    const mail = buildSummaryEmail({
      date: todayUtc,
      openLines: state.position ? [openLine(state.position)] : [],
      events: events.filter((e) => e.date === todayUtc).map((e) => e.text),
      range, daily: dailyNow, latest: scan.latest, source: feed.source,
    });
    await sendEmail(mail.subject, mail.text, mail.html);
    state.summaryDate = todayUtc;
  }

  // 4) Save state; drop records older than 7 days.
  const cutoff = utcDate(nowMs - 7 * 86400000);
  for (const d of Object.keys(state.tradedDays)) if (d < cutoff) delete state.tradedDays[d];
  state.events = events.filter((e) => e.date >= cutoff);
  await fs.writeFile(statePath, JSON.stringify(state, null, 2));
}

main().catch((error) => {
  console.error(`[gold ${stamp()}] FAILED: ${error.message}`);
  process.exit(1);
});
