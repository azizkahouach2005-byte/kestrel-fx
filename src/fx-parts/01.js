'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const PAIRS = Object.freeze([
  { id: 'EURUSD=X', pair: 'EUR/USD', name: 'Euro / US dollar', base: 'EUR', quote: 'USD' },
  { id: 'GBPUSD=X', pair: 'GBP/USD', name: 'British pound / US dollar', base: 'GBP', quote: 'USD' },
  { id: 'USDJPY=X', pair: 'USD/JPY', name: 'US dollar / Japanese yen', base: 'USD', quote: 'JPY' },
  { id: 'AUDUSD=X', pair: 'AUD/USD', name: 'Australian dollar / US dollar', base: 'AUD', quote: 'USD' },
  { id: 'USDCAD=X', pair: 'USD/CAD', name: 'US dollar / Canadian dollar', base: 'USD', quote: 'CAD' },
  { id: 'USDCHF=X', pair: 'USD/CHF', name: 'US dollar / Swiss franc', base: 'USD', quote: 'CHF' }
]);

const CONFIG = Object.freeze({
  startCash: 10000,
  riskPct: 1,
  spreadPips: 1.0,
  maxPositions: 4,
  slAtr: 2.0,
  trailAtr: 2.0,
  pullbackPct: 0.2,
  warmupBars: 250,
  minHistoryBars: 600
});

const CLOSE_HOUR_UTC = Math.min(23, Math.max(0, Number(process.env.DIGEST_HOUR_UTC) || 22));
const CLOSE_MINUTE_UTC = Math.min(59, Math.max(0, Number(process.env.DIGEST_MINUTE_UTC) || 15));
const CACHE_MAX_AGE_MS = 15 * 60 * 1000;

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function signedPct(value, digits = 2) {
  if (!Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return `${sign}${Math.abs(value).toFixed(digits)}%`;
}

function dateKeyFromMs(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function dateFromKey(key) {
  return new Date(`${key}T00:00:00.000Z`);
}

function dateLabelLong(key) {
  return dateFromKey(key).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function dateLabelShort(key) {
  return dateFromKey(key).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function dateLabelChart(key) {
  return dateFromKey(key).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function isCompleteBar(dateKey, now = new Date()) {
  const todayKey = now.toISOString().slice(0, 10);
  if (dateKey < todayKey) return true;
  if (dateKey > todayKey) return false;
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minutes >= CLOSE_HOUR_UTC * 60 + CLOSE_MINUTE_UTC;
}

function nextRunMs(nowMs = Date.now()) {
  const now = new Date(nowMs);
  const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), CLOSE_HOUR_UTC, CLOSE_MINUTE_UTC, 0, 0));
  if (target.getTime() <= nowMs) target.setUTCDate(target.getUTCDate() + 1);
  return target.getTime();
}

function pipSize(meta) {
  return meta.quote === 'JPY' ? 0.01 : 0.0001;
}

function priceDecimals(meta) {
  return meta.quote === 'JPY' ? 3 : 5;
}

function priceText(meta, value) {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(priceDecimals(meta));
}

function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  const k = 2 / (period + 1);
  let prev = null;
  for (let i = 0; i < values.length; i += 1) {
    prev = prev === null ? values[i] : values[i] * k + prev * (1 - k);
    if (i >= period - 1) out[i] = prev;
  }
  return out;
}

function atrSeries(rows, period = 14) {
  const out = new Array(rows.length).fill(null);
  const trs = [];
  for (let i = 0; i < rows.length; i += 1) {
    const prevClose = i ? rows[i - 1].close : rows[i].close;
    const tr = Math.max(rows[i].high - rows[i].low, Math.abs(rows[i].high - prevClose), Math.abs(rows[i].low - prevClose));
    trs.push(tr);
    if (i >= period - 1) {
      let sum = 0;
      for (let j = i - period + 1; j <= i; j += 1) sum += trs[j];
      out[i] = sum / period;
    }
  }
  return out;
}

function rsiSeries(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) gain += change;
    else loss -= change;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function sampleStdev(values) {
  if (values.length < 2) return 0;
  const avg = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (values.length - 1));
}

function normalizedError(error) {
  if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'Yahoo Finance did not answer in time.';
  return (error && error.message) || 'Network error.';
}

async function fetchYahooDaily(symbol, fetchImpl = fetch) {
  let lastError = null;
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=10y&interval=1d`;
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; KestrelFX/1.0)' },
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const json = await response.json();
      const result = json && json.chart && json.chart.result && json.chart.result[0];
      if (!result || !Array.isArray(result.timestamp)) throw new Error('No chart data.');
      const quote = result.indicators && result.indicators.quote && result.indicators.quote[0];
      if (!quote) throw new Error('No price series.');
      const byDate = new Map();
      for (let i = 0; i < result.timestamp.length; i += 1) {
        const open = Number(quote.open && quote.open[i]);
        const high = Number(quote.high && quote.high[i]);
        const low = Number(quote.low && quote.low[i]);
        const close = Number(quote.close && quote.close[i]);
        if (![open, high, low, close].every(Number.isFinite) || open <= 0 || close <= 0) continue;
        const date = dateKeyFromMs(result.timestamp[i] * 1000);
        byDate.set(date, { date, open, high, low, close });
      }
      const rows = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      if (rows.length < CONFIG.minHistoryBars) throw new Error(`Only ${rows.length} daily bars returned.`);
      return rows;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(normalizedError(lastError));
}

/**
 * Build today's view for one pair from completed daily bars.
 * The same rules are used in runBacktest(); the backtest fills at the next open.
 */
function analyzePair(meta, rows, config, now = new Date()) {
  if (!rows.length) return null;
  const closes = rows.map((row) => row.close);
  const e20s = emaSeries(closes, 20);
  const e50s = emaSeries(closes, 50);
  const e200s = emaSeries(closes, 200);
  const atrs = atrSeries(rows, 14);
  const rsis = rsiSeries(closes, 14);
  const i = rows.length - 1;
  const row = rows[i];
  const prev = rows[i - 1] || row;
  const ema20 = e20s[i];
  const ema50 = e50s[i];
  const ema200 = e200s[i];
  const atr = atrs[i];
  const rsi = rsis[i];
  if (![ema20, ema50, ema200, atr, rsi].every(Number.isFinite)) return null;

  const pip = pipSize(meta);
  const up = ema20 > ema50 && ema50 > ema200;
  const down = ema20 < ema50 && ema50 < ema200;
  const trend = up ? 'up' : down ? 'down' : 'mixed';
  const trendLabel = up ? 'Uptrend' : down ? 'Downtrend' : 'Mixed';
  const triggerLevel = up ? ema20 * (1 - config.pullbackPct / 100) : down ? ema20 * (1 + config.pullbackPct / 100) : ema20;

  let side = 0;
  if (up && row.low <= ema20 * (1 - config.pullbackPct / 100) && row.close > ema20 && row.close > row.open) side = 1;
  else if (down && row.high >= ema20 * (1 + config.pullbackPct / 100) && row.close < ema20 && row.close < row.open) side = -1;

  let rationale;
  if (side === 1) {
    rationale = 'The 20, 50 and 200-day averages are stacked upward. Price dipped below the 20-day average and closed back above it with a higher close.';
  } else if (side === -1) {
    rationale = 'The 20, 50 and 200-day averages are stacked downward. Price rallied above the 20-day average and closed back below it with a lower close.';
  } else if (trend === 'mixed') {
    rationale = 'The 20, 50 and 200-day averages are not aligned. There is no clean trend to trade.';
  } else if (trend === 'up') {
    if (row.low > ema20 * (1 - config.pullbackPct / 100)) {
      rationale = 'Uptrend intact, but price has not pulled back to the 20-day average. Wait for a dip.';
    } else if (row.close <= ema20) {
      rationale = 'Uptrend intact, but the close slipped below the 20-day average. Wait for a close back above it.';
    } else if (row.close <= row.open) {
      rationale = 'The pullback reached the 20-day average, but the candle closed lower. Wait for a bullish close.';
    } else {
      rationale = 'Uptrend intact. No valid pullback trigger at this close.';
    }
  } else if (row.high < ema20 * (1 + config.pullbackPct / 100)) {
    rationale = 'Downtrend intact, but price has not rallied to the 20-day average. Wait for a bounce.';
  } else if (row.close >= ema20) {
    rationale = 'Downtrend intact, but the close pushed above the 20-day average. Wait for a close back below it.';
  } else if (row.close >= row.open) {
    rationale = 'The bounce reached the 20-day average, but the candle closed higher. Wait for a bearish close.';
  } else {
    rationale = 'Downtrend intact. No valid pullback trigger at this close.';
  }

  const setup = side !== 0;
  const entry = setup ? row.close : null;
  const stop = setup ? (side === 1 ? entry - config.slAtr * atr : entry + config.slAtr * atr) : null;
  const stopPips = setup ? (config.slAtr * atr) / pip : null;

  return {
    id: meta.id,
    pair: meta.pair,
    name: meta.name,
    base: meta.base,
    quote: meta.quote,
    date: row.date,
    price: row.close,
    open: row.open,
    high: row.high,
    low: row.low,
    changePct: (row.close / prev.close - 1) * 100,
    trend,
    trendLabel,
    ema20,
    ema50,
    ema200,
    rsi14: rsi,
    atr14: atr,
    atrPips: atr / pip,
    distEma20Pct: (row.close / ema20 - 1) * 100,
    setup,
    side: side === 1 ? 'buy' : side === -1 ? 'sell' : 'wait',
    signalLabel: side === 1 ? 'BUY' : side === -1 ? 'SELL' : 'WAIT',
    rationale,
    entry,
    stop,
    stopPips,
    trailAtr: config.trailAtr,
    slAtr: config.slAtr,
    riskPct: config.riskPct,
    triggerLevel,
    spark: closes.slice(-40),
    lastDate: row.date
  };
}

