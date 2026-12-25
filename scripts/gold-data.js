'use strict';

// Fresh 15-minute XAU/USD spot gold data, no API key.
//
// Primary feed: xaus.com (independent gold data site, free JSON API, fair use 20 requests/min on /history and /chart)
//   - /api/v1/intraday  live XAU/USD spot price, sampled about every 5 minutes (last 48 hours).
//                       Samples are grouped into 15-minute OHLC bars.
//   - /api/v1/history   daily XAU/USD close, high and low (up to 5 years).
//   - /api/v1/chart     COMEX gold 15-minute bars (5 days). Their timestamps are the trading calendar:
//                       the spot sampler keeps repeating the last price on weekends and holidays,
//                       so a spot bar is kept only if the market traded in that 15-minute slot.
//
// Fallback if xaus.com fails: OKX XAUT/USDT and KuCoin PAXG/USDT tokenized gold (24/7). They track
// spot gold closely (about 0.5% away) and answer from GitHub's US runners. The freshest fallback is used.

const REQUEST_TIMEOUT_MS = 15000;
const BAR_MS = 15 * 60 * 1000;
// The sampler repeats the last price while the market is closed. A price that has not changed for
// 30 minutes or more is treated as stale (closed market or stale upstream) and dropped.
const SAMPLE_STALE_MS = 30 * 60 * 1000;

async function getJson(url) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      return json;
    } catch (error) {
      if (attempt === 3) throw new Error(`${error.message} (${url.split('?')[0]})`);
      await new Promise((r) => setTimeout(r, 800 * attempt));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('unreachable');
}

const validBar = (b) => [b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0) && b.high >= b.low;
// Drop bad prints: impossible wicks, or >2.5% spikes on tiny volume.
const badWick = (b) => b.high > Math.max(b.open, b.close) * 1.05 || b.low < Math.min(b.open, b.close) * 0.95;
function sanitize(bars) {
  const out = [];
  for (const b of bars) {
    const prev = out[out.length - 1];
    const jump = prev ? Math.abs(b.close - prev.close) / prev.close : 0;
    const range = (b.high - b.low) / b.close;
    if (badWick(b)) continue;
    if (b.volume < 1000 && (range > 0.025 || jump > 0.025)) continue;
    out.push(b);
  }
  return out;
}

// True spot XAU/USD: daily bars from the archive, 15-minute bars built from the spot samples.
async function fetchXaus() {
  const [intr, hist, chart] = await Promise.all([
    getJson('https://xaus.com/api/v1/intraday?symbol=xau&hours=48'),
    getJson('https://xaus.com/api/v1/history?days=1825'),
    getJson('https://xaus.com/api/v1/chart?symbol=xau&range=5d&interval=15m'),
  ]);
  if (!intr || intr.symbol !== 'xau' || !Array.isArray(intr.points)) throw new Error('xaus intraday: bad payload');
  if (!hist || !Array.isArray(hist.points)) throw new Error('xaus history: bad payload');
  if (!chart || !Array.isArray(chart.points) || !chart.points.length) throw new Error('xaus chart: bad payload');
  const session = new Set(chart.points.map((p) => Number(p.t) * 1000));

  // 1) Drop stale samples (same price for 30+ minutes: closed market or stale feed).
  const points = intr.points
    .map((p) => ({ t: Number(p.t), p: Number(p.p) }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.p) && p.p > 0)
    .sort((a, b) => a.t - b.t);
  const fresh = [];
  let runStart = -1;
  let runPrice = null;
  for (const p of points) {
    if (p.p !== runPrice) {
      runPrice = p.p;
      runStart = p.t;
      fresh.push(p);
      continue;
    }
    if (p.t - runStart >= SAMPLE_STALE_MS / 1000) continue;
    fresh.push(p);
  }

  // 2) Group the samples into 15-minute OHLC bars (t = bar start, UTC). Keep only slots in which
  //    the market traded (COMEX gold 15-minute bars), so closed-market repeats make no bars.
  const buckets = new Map();
  for (const p of fresh) {
    const key = Math.floor((p.t * 1000) / BAR_MS) * BAR_MS;
    if (!session.has(key)) continue;
    const b = buckets.get(key);
    if (!b) buckets.set(key, { t: key, open: p.p, high: p.p, low: p.p, close: p.p, volume: 1 });
    else {
      b.high = Math.max(b.high, p.p);
      b.low = Math.min(b.low, p.p);
      b.close = p.p;
      b.volume += 1;
    }
  }
  const bars = sanitize([...buckets.values()].sort((a, b) => a.t - b.t));

  // 3) Daily bars: date string "YYYY-MM-DD" (UTC) -> timestamp at 00:00 UTC.
  const daily = [];
  for (const d of hist.points) {
    const t = Date.parse(`${d.d}T00:00:00Z`);
    const close = Number(d.c);
    if (!Number.isFinite(t) || !(close > 0)) continue;
    const high = Number.isFinite(Number(d.h)) ? Number(d.h) : close;
    const low = Number.isFinite(Number(d.l)) ? Number(d.l) : close;
    daily.push({ t, open: close, high: Math.max(high, close), low: Math.min(low, close), close, volume: 0 });
  }
  daily.sort((a, b) => a.t - b.t);
  if (!bars.length) throw new Error('xaus: no spot bars');
  if (daily.length < 60) throw new Error('xaus: daily history too short');
  return { source: 'XAUS XAU/USD spot (xaus.com)', bars, daily };
}

async function fetchKuCoin() {
  const nowSec = Math.floor(Date.now() / 1000);
  // KuCoin returns up to 1500 candles from startAt (about 15 days of 15m bars).
  const startAt = nowSec - 1500 * 900;
  const [k15, k1d] = await Promise.all([
    getJson(`https://api.kucoin.com/api/v1/market/candles?type=15min&symbol=PAXG-USDT&startAt=${startAt}`),
    getJson('https://api.kucoin.com/api/v1/market/candles?type=1day&symbol=PAXG-USDT'),
  ]);
  if (k15.code !== '200000' || !Array.isArray(k15.data)) throw new Error(`KuCoin error ${k15.code || '?'}`);
  if (k1d.code !== '200000' || !Array.isArray(k1d.data)) throw new Error(`KuCoin daily error ${k1d.code || '?'}`);
  // Row: [time(sec), open, close, high, low, volume, turnover], newest first.
  const map = (rows) => rows
    .map((r) => ({ t: Number(r[0]) * 1000, open: Number(r[1]), high: Number(r[3]), low: Number(r[4]), close: Number(r[2]), volume: Number(r[5]) }))
    .filter(validBar)
    .sort((a, b) => a.t - b.t);
  return { source: 'KuCoin PAXG/USDT tokenized gold (fallback)', bars: sanitize(map(k15.data)), daily: map(k1d.data).filter((b) => !badWick(b)) };
}

async function fetchOkx() {
  const [o15, o1d] = await Promise.all([
    getJson('https://www.okx.com/api/v5/market/candles?instId=XAUT-USDT&bar=15m&limit=300'),
    getJson('https://www.okx.com/api/v5/market/candles?instId=XAUT-USDT&bar=1Dutc&limit=100'),
  ]);
  if (o15.code !== '0' || !Array.isArray(o15.data)) throw new Error(`OKX error ${o15.code || '?'}`);
  if (o1d.code !== '0' || !Array.isArray(o1d.data)) throw new Error(`OKX daily error ${o1d.code || '?'}`);
  // Row: [time(ms), open, high, low, close, volume, ...], newest first.
  const map = (rows) => rows
    .map((r) => ({ t: Number(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]) }))
    .filter(validBar)
    .sort((a, b) => a.t - b.t);
  return { source: 'OKX XAUT/USDT tokenized gold (fallback)', bars: sanitize(map(o15.data)), daily: map(o1d.data).filter((b) => !badWick(b)) };
}

async function fetchGoldData() {
  const errors = [];
  // XAU/USD spot first. It is used even when the market is closed (its last bar is older than 24/7 token feeds).
  try {
    const spot = await fetchXaus();
    return { ...spot, errors };
  } catch (error) {
    errors.push(`XAUS spot: ${error.message}`);
  }
  const results = await Promise.allSettled([fetchOkx(), fetchKuCoin()]);
  const ok = [];
  results.forEach((r) => {
    if (r.status === 'fulfilled' && r.value.bars.length) ok.push(r.value);
    else errors.push(r.status === 'rejected' ? r.reason.message : 'empty feed');
  });
  if (!ok.length) throw new Error(`No gold data source answered: ${errors.join(' | ')}`);
  const newest = (feed) => feed.bars[feed.bars.length - 1].t;
  ok.sort((a, b) => newest(b) - newest(a));
  return { ...ok[0], errors };
}

module.exports = { fetchGoldData };
