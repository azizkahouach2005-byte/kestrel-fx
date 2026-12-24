'use strict';

// Kestrel Gold: 15-minute gold (GC=F) Asian-range breakout signal job.
// Rules (tested in scripts/gold-backtest.js --strategy=asia, from github.com/Kla1524/GoldScalperM15):
//   Range  : high and low of 00:00-08:00 UTC (Asian session)
//   Filter : daily ATR(14) >= 1.6% of previous daily close
//   Trend  : trade only with the daily trend: previous daily close above/below its 50-day EMA
//   Entry  : first 15-minute close beyond the range high (buy) or low (sell), between 08:00 and 18:00 UTC
//   Stop   : 4 x ATR(14) of the 15-minute bars from the entry close
//   Exit   : all closed at the 18:00 UTC close (no overnight). No target, no trailing.
//   Limit  : one signal a day. Risk 1% of account equity per trade.
//
// Runs on GitHub Actions every 15 minutes from 08:02 to 18:47 UTC, Monday to Friday.
//   node scripts/gold-scalper.js              normal scheduled run
//   node scripts/gold-scalper.js --dry-run    print the scan, send nothing, change nothing
//   node scripts/gold-scalper.js --test-email send a test email with the current scan state

const fs = require('node:fs/promises');
const path = require('node:path');
const { useFallbackSecrets, sendEmail, buildSignalEmail, buildSummaryEmail } = require('./gold-email');

const SYMBOL = 'GC=F';
const INTERVAL = '15m';
const BAR_MS = 15 * 60 * 1000;
const ATR_LEN = 14;
const STOP_ATR_MULT = 4;
const DAILY_ATR_MIN_PCT = 1.6;
const RANGE_END_MIN = 8 * 60; // 08:00 UTC
const ENTRY_END_MIN = 18 * 60; // 18:00 UTC
const STALE_MINUTES = 45;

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
const utcMinutes = (ms) => { const d = new Date(ms); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

async function fetchChart(symbol, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol} ${interval}`);
  const json = await res.json();
  const result = json.chart && json.chart.result && json.chart.result[0];
  if (!result) throw new Error(`Yahoo returned no data for ${symbol} ${interval}`);
  const q = result.indicators.quote[0];
  const bars = [];
  for (let i = 0; i < result.timestamp.length; i += 1) {
    const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
    if (![o, h, l, c].every(Number.isFinite)) continue;
    bars.push({ t: result.timestamp[i] * 1000, open: o, high: h, low: l, close: c });
  }
  return { bars, meta: result.meta || {} };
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

function dailyContext(dailyBars, todayKey) {
  const closes = dailyBars.map((b) => b.close);
  const e50 = ema(closes, 50);
  const atr = atrSeries(dailyBars, 14);
  let pick = -1;
  for (let i = 0; i < dailyBars.length; i += 1) {
    if (utcDate(dailyBars[i].t) < todayKey) pick = i;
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

async function loadState(statePath, todayKey) {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, 'utf8'));
    if (parsed && parsed.date === todayKey) return parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') log(`State read warning: ${error.message}`);
  }
  return { date: todayKey, signal: null, summarySent: false, staleWarned: false };
}

async function main() {
  useFallbackSecrets();
  const dataDir = process.env.GOLD_DATA_DIR ? path.resolve(process.env.GOLD_DATA_DIR) : path.join(__dirname, '..', 'data-gold');
  const statePath = path.join(dataDir, 'gold-state.json');
  await fs.mkdir(dataDir, { recursive: true });

  const nowMs = Date.now();
  const todayKey = utcDate(nowMs);
  const todayStart = Date.parse(`${todayKey}T00:00:00Z`);

  const intraday = await fetchChart(SYMBOL, INTERVAL, '5d');
  const daily = await fetchChart(SYMBOL, '1d', '1y');

  // Only completed bars: a bar stamped 08:00 covers 08:00-08:15.
  const bars = intraday.bars.filter((b) => b.t + BAR_MS <= nowMs);
  const latest = bars[bars.length - 1] || null;
  const rangeBars = bars.filter((b) => b.t >= todayStart && utcMinutes(b.t) < RANGE_END_MIN);
  const range = rangeBars.length
    ? {
        high: Math.max(...rangeBars.map((b) => b.high)),
        low: Math.min(...rangeBars.map((b) => b.low)),
        bars: rangeBars.length,
      }
    : null;
  const atrArr = atrSeries(bars, ATR_LEN);
  const atr = atrArr.length ? atrArr[atrArr.length - 1] : NaN;
  const dailyCtx = dailyContext(daily.bars, todayKey);
  const dailyAt = dailyCtx && Number.isFinite(dailyCtx.ema50) && Number.isFinite(dailyCtx.atr)
    ? { ...dailyCtx, atrOk: dailyCtx.atrPct >= DAILY_ATR_MIN_PCT }
    : null;

  // A trading session today has real Asian-session bars. A holiday or weekend has none.
  const sessionActive = rangeBars.length >= 8;
  const staleMinutes = latest ? Math.floor((nowMs - (latest.t + BAR_MS)) / 60000) : Infinity;
  const inEntryWindow = utcMinutes(nowMs) >= RANGE_END_MIN && utcMinutes(nowMs) < ENTRY_END_MIN;
  const stale = sessionActive && inEntryWindow && staleMinutes > STALE_MINUTES;

  const scan = {
    todayKey,
    nowMinutes: utcMinutes(nowMs),
    latest: latest ? { time: new Date(latest.t).toISOString().slice(0, 16).replace('T', ' '), close: latest.close, t: latest.t } : null,
    range,
    atr,
    daily: dailyAt,
    stale,
    staleMinutes: Number.isFinite(staleMinutes) ? staleMinutes : null,
  };

  log(`Gold scan ${todayKey} ${new Date(nowMs).toISOString().slice(11, 16)} UTC | bars today ${bars.filter((b) => b.t >= todayStart).length}`);
  if (latest) log(`Latest closed 15m bar: ${scan.latest.time} UTC, close ${fmt(latest.close)}${stale ? ` | STALE by ${staleMinutes} min` : ''}.`);
  if (range) log(`Asian range 00:00-08:00 UTC: high ${fmt(range.high)}, low ${fmt(range.low)} (${range.bars} bars).`);
  else log('Asian range: not available yet.');
  if (dailyAt) log(`Daily context ${dailyAt.date}: close ${fmt(dailyAt.close)}, 50-EMA ${fmt(dailyAt.ema50)} (trend ${dailyAt.close >= dailyAt.ema50 ? 'up' : 'down'}), ATR ${fmt(dailyAt.atr)} = ${fmt(dailyAt.atrPct, 2)}% -> ${dailyAt.atrOk ? 'pass' : 'blocked'}.`);
  if (Number.isFinite(atr)) log(`15m ATR(14): ${fmt(atr)} USD/oz | 4 x ATR stop distance: ${fmt(4 * atr)}.`);

  if (dryRun) {
    log('Dry run: no email sent, no state changed.');
    return;
  }

  const state = await loadState(statePath, todayKey);
  const save = () => fs.writeFile(statePath, JSON.stringify(state, null, 2));

  if (testEmail) {
    if (!dailyAt || !range || !latest) throw new Error('Not enough market data for a test email.');
    const dir = dailyAt.close >= dailyAt.ema50 ? 'BUY' : 'SELL';
    const entry = latest.close;
    const fake = {
      date: todayKey, side: dir === 'BUY' ? 1 : -1, entry, atr,
      stop: dir === 'BUY' ? entry - STOP_ATR_MULT * atr : entry + STOP_ATR_MULT * atr,
      barTime: scan.latest.time, rangeHigh: range.high, rangeLow: range.low,
    };
    const mail = buildSignalEmail(scan, fake);
    mail.subject = `[TEST] ${mail.subject}`;
    mail.text = 'TEST EMAIL - this is not a live signal.\n\n' + mail.text;
    await sendEmail(mail.subject, mail.text, mail.html);
    return;
  }

  // 1) Look for today's first breakout close (one signal a day).
  if (!state.signal && range && dailyAt && Number.isFinite(atr) && latest) {
    const latestMin = utcMinutes(latest.t);
    if (sessionActive && latest.t >= todayStart && latestMin >= RANGE_END_MIN && latestMin < ENTRY_END_MIN) {
      if (dailyAt.atrOk && !stale) {
        const trendUp = dailyAt.close > dailyAt.ema50;
        const trendDown = dailyAt.close < dailyAt.ema50;
        const longSig = trendUp && latest.close > range.high;
        const shortSig = trendDown && latest.close < range.low;
        if (longSig || shortSig) {
          const side = longSig ? 1 : -1;
          const signal = {
            date: todayKey,
            side,
            entry: latest.close,
            stop: side === 1 ? latest.close - STOP_ATR_MULT * atr : latest.close + STOP_ATR_MULT * atr,
            atr,
            barTime: scan.latest.time,
            rangeHigh: range.high,
            rangeLow: range.low,
            sentAt: new Date().toISOString().slice(11, 16),
          };
          const mail = buildSignalEmail(scan, signal);
          await sendEmail(mail.subject, mail.text, mail.html);
          state.signal = signal;
          await save();
        } else {
          log('No breakout close on the latest bar. No signal.');
        }
      } else if (!dailyAt.atrOk) {
        log('Daily ATR filter blocked trading today. No signal.');
      } else if (stale) {
        log('Data is stale. No signal from old bars.');
      }
    } else {
      log('Latest bar is outside the 08:00-18:00 UTC entry window. No signal.');
    }
  } else if (state.signal) {
    log('Signal already sent today. No second signal.');
  }

  // 2) One warning a day if the Yahoo intraday feed lags while the session is open.
  if (stale && !state.staleWarned) {
    await sendEmail(
      `Kestrel Gold warning: Yahoo 15m gold data is ${staleMinutes} minutes old`,
      `Kestrel Gold cannot scan right now.\n\nThe latest completed 15-minute gold bar is ${scan.latest.time} UTC, ${staleMinutes} minutes old, while the entry window is open.\nNo signal will be sent from old bars. A new signal will go out only if fresh data arrives before 18:00 UTC.\n\nResearch signal only. Not financial advice.`,
      `<p>Kestrel Gold cannot scan right now. The latest completed 15-minute gold bar is <b>${scan.latest.time} UTC</b>, ${staleMinutes} minutes old.</p><p>No signal will be sent from old bars. A signal goes out only if fresh data arrives before 18:00 UTC.</p>`
    );
    state.staleWarned = true;
    await save();
  }

  // 3) End-of-day summary at 18:00 UTC, once a day. Nothing on holidays (no session bars today).
  if (utcMinutes(nowMs) >= ENTRY_END_MIN && !state.summarySent && range) {
    const mail = buildSummaryEmail(scan, state);
    await sendEmail(mail.subject, mail.text, mail.html);
    state.summarySent = true;
    await save();
  }
}

main().catch((error) => {
  console.error(`[gold ${stamp()}] FAILED: ${error.message}`);
  process.exit(1);
});
