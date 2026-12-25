'use strict';

// Backtests gold (XAU/USD) intraday rule sets on 15-minute bars.
// All are tested here by me, with a cost per ounce and next-bar entries where the source lets them.
//
//   --strategy=vwap    Bhatti (SSRN 6650958) as coded in github.com/mrZtrader68/gc-strategies
//   --strategy=london  github.com/LosFrost13/gold-london-breakout (London opening-range breakout, holds for days)
//   --strategy=asia    github.com/Kla1524/GoldScalperM15 (Asian-range breakout, M15)
//   --strategy=scalp   Kestrel Gold same-day London scalp: opening-range breakout entered on 15m close,
//                      4 x ATR(14,15m) stop, 2.5R target, stop to break-even at +1R, forced exit on the
//                      17:00 London bar (17:15 London time). One trade a day, no overnight hold.
//
// Usage: node scripts/gold-backtest.js --strategy=scalp --source=xauusd --cost=0.30
//        data-xau/xauusd-15m.jsonl is local only: spot XAU/USD 15m, Jan 2021 - Sep 2026.
// Without --source, the script uses about 60 days of Yahoo GC=F 15-minute bars.

const SYMBOL = 'GC=F';
const INTERVAL = '15m';
const RANGE = '60d';
const START_EQUITY = 10000;
const RISK_PCT = 0.01;

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const found = args.find((a) => a.startsWith(`--${name}=`));
  return found ? found.split('=').slice(1).join('=') : fallback;
};
const STRATEGY = arg('strategy', 'vwap');
const COST_PER_OZ = Number(arg('cost', '0.30'));

async function fetchBars(interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(SYMBOL)}?range=${range}&interval=${interval}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const json = await res.json();
  const result = json.chart && json.chart.result && json.chart.result[0];
  if (!result) throw new Error('Yahoo returned no data');
  const q = result.indicators.quote[0];
  const bars = [];
  for (let i = 0; i < result.timestamp.length; i += 1) {
    const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i], v = q.volume[i];
    if (![o, h, l, c].every(Number.isFinite)) continue;
    bars.push({ t: result.timestamp[i] * 1000, open: o, high: h, low: l, close: c, volume: Number.isFinite(v) ? v : 0 });
  }
  return bars;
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

function tz(ms, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

// Daily context: date -> { close, ema50, atr } (previous completed daily bar).
function buildDailyContext(dailyBars) {
  const closes = dailyBars.map((b) => b.close);
  const e50 = ema(closes, 50);
  const dAtr = atrSeries(dailyBars, 14);
  const byDate = new Map();
  for (let i = 0; i < dailyBars.length; i += 1) {
    byDate.set(new Date(dailyBars[i].t).toISOString().slice(0, 10), { close: closes[i], ema50: e50[i], atr: dAtr[i] });
  }
  const dates = [...byDate.keys()].sort();
  return { byDate, dates };
}

// Aggregate 15-minute bars into UTC daily bars (Monday to Friday only).
function dailyFromIntraday(bars) {
  const byDate = new Map();
  for (const b of bars) {
    const d = new Date(b.t).getUTCDay();
    if (d === 0 || d === 6) continue;
    const key = new Date(b.t).toISOString().slice(0, 10);
    const cur = byDate.get(key);
    if (!cur) byDate.set(key, { t: Date.parse(`${key}T00:00:00Z`), open: b.open, high: b.high, low: b.low, close: b.close });
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; }
  }
  return [...byDate.values()].sort((a, b) => a.t - b.t);
}

function previousDayContext(daily, dateKey) {
  let lo = 0;
  let hi = daily.dates.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (daily.dates[mid] < dateKey) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (idx < 0) return null;
  const d = daily.dates[idx];
  return { d, ...daily.byDate.get(d) };
}

// Shared trade accounting: risk-based size, fixed $/oz round-trip cost.
function makeBook() {
  const trades = [];
  const curve = [];
  let equity = START_EQUITY;
  const closeTrade = (pos, exitPx, exitMs, reason) => {
    const gross = (exitPx - pos.entry) * pos.size * pos.side;
    const pnl = gross - COST_PER_OZ * pos.size;
    equity += pnl;
    trades.push({ side: pos.side === 1 ? 'Long' : 'Short', entry: pos.entry, exit: exitPx, entryMs: pos.entryMs, exitMs, r: pnl / pos.risk, pnl, reason });
  };
  const open = (side, entry, stop, entryMs) => {
    const perUnit = Math.abs(entry - stop);
    if (!(perUnit > 0)) return null;
    const risk = equity * RISK_PCT;
    return { side, entry, stop, size: risk / perUnit, risk, entryMs };
  };
  return { trades, curve, closeTrade, open, equity: () => equity };
}

function report(name, bars, book, dataLabel = 'GC=F 15m') {
  const { trades } = book;
  const wins = trades.filter((t) => t.pnl > 0);
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0);
  const grossLoss = -trades.filter((t) => t.pnl < 0).reduce((a, t) => a + t.pnl, 0);
  let peak = -Infinity, maxDd = 0;
  for (const e of book.curve) { peak = Math.max(peak, e); maxDd = Math.max(maxDd, (peak - e) / peak); }
  const avgR = trades.length ? trades.reduce((a, t) => a + t.r, 0) / trades.length : 0;
  const first = new Date(bars[0].t).toISOString().slice(0, 10);
  const last = new Date(bars[bars.length - 1].t).toISOString().slice(0, 10);
  console.log(`\n[${name}] ${dataLabel} | ${bars.length} bars | ${first} to ${last} | cost $${COST_PER_OZ.toFixed(2)}/oz round trip`);
  console.log(`Trades ${trades.length} | Win rate ${trades.length ? ((wins.length / trades.length) * 100).toFixed(1) : '0'}% | Avg ${avgR >= 0 ? '+' : ''}${avgR.toFixed(3)}R | PF ${grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : 'n/a'} | Max DD ${(maxDd * 100).toFixed(1)}% | Equity $${book.equity().toFixed(0)} (${(((book.equity() / START_EQUITY) - 1) * 100).toFixed(2)}%)`);
  const longs = trades.filter((t) => t.side === 'Long');
  const shorts = trades.filter((t) => t.side === 'Short');
  const avgOf = (list) => (list.length ? list.reduce((a, t) => a + t.r, 0) / list.length : 0);
  console.log(`Long / Short: ${longs.length} (${avgOf(longs).toFixed(2)}R) / ${shorts.length} (${avgOf(shorts).toFixed(2)}R)`);

  const moveByYear = new Map();
  for (const b of bars) {
    const y = new Date(b.t).toISOString().slice(0, 4);
    const m = moveByYear.get(y) || { first: b.open, last: b.close };
    m.last = b.close;
    moveByYear.set(y, m);
  }
  const byYear = new Map();
  for (const t of trades) {
    const y = new Date(t.entryMs).toISOString().slice(0, 4);
    const a = byYear.get(y) || { n: 0, w: 0, r: 0, longs: 0 };
    a.n += 1;
    if (t.pnl > 0) a.w += 1;
    a.r += t.r;
    if (t.side === 'Long') a.longs += 1;
    byYear.set(y, a);
  }
  console.log('By year:');
  for (const y of [...moveByYear.keys()].sort()) {
    const m = moveByYear.get(y);
    const move = `${m.first.toFixed(0)} -> ${m.last.toFixed(0)} (${m.last >= m.first ? '+' : ''}${(((m.last / m.first) - 1) * 100).toFixed(1)}%)`;
    const a = byYear.get(y);
    if (!a) { console.log(`  ${y}: 0 trades | gold ${move}`); continue; }
    console.log(`  ${y}: ${a.n} trades, win ${((a.w / a.n) * 100).toFixed(0)}%, total ${a.r >= 0 ? '+' : ''}${a.r.toFixed(1)}R, avg ${a.r / a.n >= 0 ? '+' : ''}${(a.r / a.n).toFixed(2)}R, long/short ${a.longs}/${a.n - a.longs} | gold ${move}`);
  }
}

// ---------- 1) VWAP + EMA50 pullback, EMA200 regime (Bhatti / mrZtrader68) ----------
function runVwap(bars) {
  const closes = bars.map((b) => b.close);
  const ema50 = ema(closes, 50);
  const ema200 = ema(closes, 200);
  const atr = atrSeries(bars, 14);
  const vwap = new Array(bars.length).fill(NaN);
  let day = '', cpv = 0, cv = 0;
  for (let i = 0; i < bars.length; i += 1) {
    const d = tz(bars[i].t, 'America/New_York').date;
    if (d !== day) { day = d; cpv = 0; cv = 0; }
    const tp = (bars[i].high + bars[i].low + bars[i].close) / 3;
    cpv += tp * bars[i].volume; cv += bars[i].volume;
    vwap[i] = cv > 0 ? cpv / cv : NaN;
  }
  const book = makeBook();
  const dayR = new Map();
  let pos = null, pending = null;
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    const d = tz(bar.t, 'America/New_York').date;
    if (pending && !pos) { pos = book.open(pending.side, bar.open, pending.stop, bar.t); pending = null; }
    if (pos) {
      let exitPx = null;
      if (pos.side === 1 && bar.low <= pos.stop) exitPx = pos.stop;
      else if (pos.side === -1 && bar.high >= pos.stop) exitPx = pos.stop;
      else if (Number.isFinite(ema50[i]) && ((pos.side === 1 && bar.close < ema50[i]) || (pos.side === -1 && bar.close > ema50[i]))) exitPx = bar.close;
      if (exitPx !== null) {
        book.closeTrade(pos, exitPx, bar.t, 'exit');
        dayR.set(d, (dayR.get(d) || 0) + book.trades[book.trades.length - 1].r);
        pos = null;
      }
    }
    if (!pos && !pending && i > 0 && [ema50[i], ema200[i], vwap[i], atr[i], ema50[i - 1]].every(Number.isFinite)) {
      const longSig = bar.close > ema200[i] && bar.close > vwap[i] && bars[i - 1].low <= ema50[i - 1] && bar.close > ema50[i] && bar.close > bar.open;
      const shortSig = bar.close < ema200[i] && bar.close < vwap[i] && bars[i - 1].high >= ema50[i - 1] && bar.close < ema50[i] && bar.close < bar.open;
      if ((longSig || shortSig) && (dayR.get(d) || 0) > -3) {
        const side = longSig ? 1 : -1;
        pending = { side, stop: side === 1 ? bar.close - 1.5 * atr[i] : bar.close + 1.5 * atr[i] };
      }
    }
    book.curve.push(book.equity());
  }
  return book;
}

// ---------- 2) London opening-range breakout (LosFrost13/gold-london-breakout) ----------
// Range 08:00-11:00 London; first 15m close beyond the range between 11:00 and 14:00 London,
// only with the daily trend (previous daily close vs 50-day EMA). Stop 1 x daily ATR(14).
// At +1R stop -> +0.1R; after that trail 1.5R behind the best price. Up to 3 positions, 0.5% risk.
function runLondon(bars, daily) {
  const book = makeBook();
  const RISK_PCT_L = 0.005;
  const MAXPOS = Number(arg('maxpos', '3'));
  const EOD_MIN = arg('eod', '') ? Number(arg('eod')) : null; // if set, close all at this London minute
  const MIN_ATR_PCT = arg('minatrp', '') ? Number(arg('minatrp')) : null; // skip entries when daily ATR% is below this
  const MAX_ATR_PCT = arg('maxatrp', '') ? Number(arg('maxatrp')) : null; // skip entries when daily ATR% is above this
  const dayState = new Map();
  const positions = [];
  let pending = null;
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    const { date, minutes } = tz(bar.t, 'Europe/London');
    let st = dayState.get(date);
    if (!st) { st = { high: -Infinity, low: Infinity, traded: false }; dayState.set(date, st); }

    if (pending && pending.date !== date) pending = null;
    if (pending && pending.date === date) {
      const perUnit = Math.abs(bar.open - pending.stop);
      if (perUnit > 0 && positions.length < MAXPOS) {
        const risk = book.equity() * RISK_PCT_L;
        positions.push({ ...pending, entry: bar.open, size: risk / perUnit, risk, entryMs: bar.t, active: false, best: bar.open });
      }
      pending = null;
    }

    for (let k = positions.length - 1; k >= 0; k -= 1) {
      const p = positions[k];
      let exitPx = null;
      if (p.side === 1) {
        if (bar.low <= p.stop) exitPx = p.stop;
        else {
          if (!p.active && bar.high >= p.entry + p.R) { p.active = true; p.stop = p.entry + 0.1 * p.R; }
          if (p.active) { p.best = Math.max(p.best, bar.high); p.stop = Math.max(p.stop, p.best - 1.5 * p.R); }
        }
      } else {
        if (bar.high >= p.stop) exitPx = p.stop;
        else {
          if (!p.active && bar.low <= p.entry - p.R) { p.active = true; p.stop = p.entry - 0.1 * p.R; }
          if (p.active) { p.best = Math.min(p.best, bar.low); p.stop = Math.min(p.stop, p.best + 1.5 * p.R); }
        }
      }
      if (exitPx !== null) {
        book.closeTrade(p, exitPx, bar.t, 'exit');
        positions.splice(k, 1);
      }
    }

    if (minutes >= 480 && minutes < 660) { st.high = Math.max(st.high, bar.high); st.low = Math.min(st.low, bar.low); }

    if (minutes >= 660 && minutes < 840 && !st.traded && !pending && st.high > -Infinity) {
      const prev = previousDayContext(daily, date);
      if (prev && Number.isFinite(prev.ema50) && Number.isFinite(prev.atr) && prev.atr > 0) {
        const atrPct = (prev.atr / prev.close) * 100;
        const volOk = (MIN_ATR_PCT === null || atrPct >= MIN_ATR_PCT) && (MAX_ATR_PCT === null || atrPct <= MAX_ATR_PCT);
        const trendUp = prev.close > prev.ema50;
        const trendDown = prev.close < prev.ema50;
        const longSig = volOk && trendUp && bar.close > st.high;
        const shortSig = volOk && trendDown && bar.close < st.low;
        if (longSig || shortSig) {
          const side = longSig ? 1 : -1;
          const stop = side === 1 ? bar.close - prev.atr : bar.close + prev.atr;
          st.traded = true;
          pending = { side, stop, R: prev.atr, date };
        }
      }
    }
    if (EOD_MIN !== null && minutes >= EOD_MIN) {
      for (let k = positions.length - 1; k >= 0; k -= 1) {
        book.closeTrade(positions[k], bar.close, bar.t, 'eod');
        positions.splice(k, 1);
      }
    }
    book.curve.push(book.equity());
  }
  for (const p of positions) book.closeTrade(p, bars[bars.length - 1].close, bars[bars.length - 1].t, 'open at end');
  return book;
}

// ---------- 4) Kestrel Gold same-day London scalp ----------
// Range 08:00-11:00 London. First 15m close outside the range between 11:00 and 14:30 London,
// only with the 15m trend (close beyond EMA50 and EMA50 sloping the same way over 1 hour) and
// only when the range width is at least 2.25 x ATR(14,15m).
// Stop 4 x ATR(14,15m) from the signal close; target 2.5R; at +1R move the stop to the signal close.
// Forced exit at the close of the 17:00 London bar (17:15 London time). One trade a day. Entry at next bar open.
function runScalp(bars) {
  const book = makeBook();
  const RISK_PCT_S = 0.005;
  const atr = atrSeries(bars, 14);
  const closes = bars.map((b) => b.close);
  const e50 = ema(closes, 50);
  const RANGE_START = 8 * 60, RANGE_END = 11 * 60, ENTRY_START = 11 * 60, ENTRY_END = 14.5 * 60;
  const EXIT_MIN = 17 * 60, STOP_ATR = 4, TARGET_R = 2.5, MIN_RANGE_ATR = 2.25, SLOPE_BARS = 4, BE_AT_R = 1;
  let day = '', st = null, pos = null, pending = null;
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    const { date, minutes } = tz(bar.t, 'Europe/London');
    if (date !== day) { day = date; st = { high: -Infinity, low: Infinity, traded: false }; }
    if (pending && pending.date !== date) pending = null;
    if (pending && pending.date === date && !pos) {
      const perUnit = Math.abs(bar.open - pending.stop);
      if (perUnit > 0) {
        const risk = book.equity() * RISK_PCT_S;
        pos = { ...pending, entry: bar.open, size: risk / perUnit, risk, entryMs: bar.t, be: false };
      }
      pending = null;
    }
    if (pos) {
      let exitPx = null, reason = '';
      if (pos.side === 1) {
        if (bar.low <= pos.stop) { exitPx = pos.stop; reason = pos.be ? 'break-even stop' : 'stop'; }
        else if (bar.high >= pos.target) { exitPx = pos.target; reason = 'target'; }
        else if (!pos.be && bar.high >= pos.anchor + BE_AT_R * pos.R) { pos.be = true; pos.stop = pos.anchor; }
      } else {
        if (bar.high >= pos.stop) { exitPx = pos.stop; reason = pos.be ? 'break-even stop' : 'stop'; }
        else if (bar.low <= pos.target) { exitPx = pos.target; reason = 'target'; }
        else if (!pos.be && bar.low <= pos.anchor - BE_AT_R * pos.R) { pos.be = true; pos.stop = pos.anchor; }
      }
      if (exitPx === null && minutes >= EXIT_MIN) { exitPx = bar.close; reason = 'time exit'; }
      if (exitPx !== null) { book.closeTrade(pos, exitPx, bar.t, reason); pos = null; }
    }
    if (minutes >= RANGE_START && minutes < RANGE_END) { st.high = Math.max(st.high, bar.high); st.low = Math.min(st.low, bar.low); }
    if (!pos && !pending && !st.traded && st.high > -Infinity && minutes >= ENTRY_START && minutes < ENTRY_END
      && Number.isFinite(atr[i]) && Number.isFinite(e50[i]) && i >= SLOPE_BARS && Number.isFinite(e50[i - SLOPE_BARS])) {
      const rangeW = st.high - st.low;
      if (rangeW >= MIN_RANGE_ATR * atr[i]) {
        const up = bar.close > e50[i] && e50[i] > e50[i - SLOPE_BARS];
        const down = bar.close < e50[i] && e50[i] < e50[i - SLOPE_BARS];
        const longSig = up && bar.close > st.high;
        const shortSig = down && bar.close < st.low;
        if (longSig || shortSig) {
          const side = longSig ? 1 : -1;
          const R = STOP_ATR * atr[i];
          const anchor = bar.close;
          st.traded = true;
          pending = {
            side, anchor, R, date,
            stop: side === 1 ? anchor - R : anchor + R,
            target: side === 1 ? anchor + TARGET_R * R : anchor - TARGET_R * R,
          };
        }
      }
    }
    book.curve.push(book.equity());
  }
  if (pos) book.closeTrade(pos, bars[bars.length - 1].close, bars[bars.length - 1].t, 'open at end');
  return book;
}

// ---------- 3) Asian-range breakout (Kla1524/GoldScalperM15) ----------
// Range 00:00-08:00 UTC; trade only if daily ATR(14) >= 1.6% of price.
// First 15m close beyond the range between 08:00 and 18:00 UTC, with the daily trend (close vs 50-day EMA).
// Stop 4 x ATR(14, 15m), no target, no trailing. Exit at 18:00 UTC close. One trade a day.
function runAsia(bars, daily) {
  const book = makeBook();
  const atr = atrSeries(bars, 14);
  const dayState = new Map();
  let pos = null, pending = null;
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    const { date, minutes } = tz(bar.t, 'UTC');
    let st = dayState.get(date);
    if (!st) { st = { high: -Infinity, low: Infinity, traded: false }; dayState.set(date, st); }

    if (pending && pending.date !== date) pending = null;
    if (pending && pending.date === date) { pos = book.open(pending.side, bar.open, pending.stop, bar.t); pos.date = date; pending = null; }

    if (pos) {
      let exitPx = null;
      if (pos.side === 1 && bar.low <= pos.stop) exitPx = pos.stop;
      else if (pos.side === -1 && bar.high >= pos.stop) exitPx = pos.stop;
      else if (minutes >= 1080) exitPx = bar.close;
      if (exitPx !== null) { book.closeTrade(pos, exitPx, bar.t, minutes >= 1080 ? 'time exit' : 'stop'); pos = null; }
    }

    if (minutes >= 0 && minutes < 480) { st.high = Math.max(st.high, bar.high); st.low = Math.min(st.low, bar.low); }

    if (!pos && !pending && !st.traded && minutes >= 480 && minutes < 1080 && st.high > -Infinity && Number.isFinite(atr[i])) {
      const prev = previousDayContext(daily, date);
      if (prev && Number.isFinite(prev.atr) && prev.atr >= 0.016 * prev.close && Number.isFinite(prev.ema50)) {
        const longSig = prev.close > prev.ema50 && bar.close > st.high;
        const shortSig = prev.close < prev.ema50 && bar.close < st.low;
        if (longSig || shortSig) {
          const side = longSig ? 1 : -1;
          st.traded = true;
          pending = { side, stop: side === 1 ? bar.close - 4 * atr[i] : bar.close + 4 * atr[i], date };
        }
      }
    }
    book.curve.push(book.equity());
  }
  if (pos) book.closeTrade(pos, bars[bars.length - 1].close, bars[bars.length - 1].t, 'open at end');
  return book;
}

(async () => {
  const SOURCE = arg('source', 'yahoo');
  const fromArg = arg('from', '');
  const toArg = arg('to', '');
  let bars;
  let dataLabel;
  if (SOURCE === 'xauusd') {
    // True spot XAU/USD 15m OHLC: EV Trading Labs (VT Markets, 2021-2025) + GetData sample (2026).
    // Row: [time(ms), open, high, low, close, volume].
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const raw = await fs.readFile(path.join(__dirname, '..', 'data-xau', 'xauusd-15m.jsonl'), 'utf8');
    bars = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const r = JSON.parse(line);
      bars.push({ t: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] });
    }
    bars = bars.filter((b) => { const d = new Date(b.t).getUTCDay(); return d !== 0 && d !== 6; });
    dataLabel = 'Spot XAU/USD 15m (VT Markets 2021-2025 + GetData 2026), Mon-Fri bars';
  } else if (SOURCE === 'xaut') {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const raw = await fs.readFile(path.join(__dirname, '..', 'data-gold', 'xaut-15m.jsonl'), 'utf8');
    // Drop bad prints: the token book is thin in places, so a few bars have
    // impossible wicks or jumps on tiny volume (e.g. a 17,000 high in Dec 2022).
    const clean = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const r = JSON.parse(line);
      const b = { t: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] };
      if (!(b.low > 0 && b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close))) continue;
      const prev = clean[clean.length - 1];
      const jump = prev ? Math.abs(b.close - prev.close) / prev.close : 0;
      const range = (b.high - b.low) / b.close;
      if (b.high > Math.max(b.open, b.close) * 1.05 || b.low < Math.min(b.open, b.close) * 0.95) continue;
      if ((b.volume || 0) < 1000 && (range > 0.025 || jump > 0.025)) continue;
      clean.push(b);
    }
    bars = clean.filter((b) => { const d = new Date(b.t).getUTCDay(); return d !== 0 && d !== 6; });
    dataLabel = 'OKX XAUT/USDT tokenized gold 15m, Mon-Fri bars';
  } else {
    bars = await fetchBars(INTERVAL, RANGE);
    dataLabel = 'Yahoo GC=F gold futures 15m';
  }
  if (fromArg) bars = bars.filter((b) => b.t >= Date.parse(`${fromArg}T00:00:00Z`));
  if (toArg) bars = bars.filter((b) => b.t < Date.parse(`${toArg}T23:59:59Z`) + 1000);
  let daily = null;
  if (STRATEGY === 'london' || STRATEGY === 'asia') {
    daily = SOURCE === 'xaut' || SOURCE === 'xauusd' ? buildDailyContext(dailyFromIntraday(bars)) : buildDailyContext(await fetchBars('1d', '1y'));
  }
  let book;
  if (STRATEGY === 'vwap') book = runVwap(bars);
  else if (STRATEGY === 'london') book = runLondon(bars, daily);
  else if (STRATEGY === 'asia') book = runAsia(bars, daily);
  else if (STRATEGY === 'scalp') book = runScalp(bars);
  else throw new Error(`Unknown strategy: ${STRATEGY}`);
  report(STRATEGY, bars, book, dataLabel);
  if (args.includes('--list')) {
    for (const t of book.trades) {
      console.log(`  ${t.side.padEnd(5)} ${new Date(t.entryMs).toISOString().slice(0, 16)} -> ${new Date(t.exitMs).toISOString().slice(0, 16)} | ${t.entry.toFixed(1)} -> ${t.exit.toFixed(1)} | ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R | ${t.reason}`);
    }
  }
})().catch((error) => {
  console.error(`gold-backtest failed: ${error.message}`);
  process.exit(1);
});
