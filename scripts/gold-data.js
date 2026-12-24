'use strict';

// Fresh 15-minute gold data from two exchanges that trade tokenized gold 24/7:
//   KuCoin PAXG-USDT  (Pax Gold, 1 token = 1 troy ounce of gold)
//   OKX    XAUT-USDT  (Tether Gold, 1 token = 1 troy ounce of gold)
// Both track spot gold (XAU/USD) closely and answer from GitHub's US runners.
// The feed with the newest completed 15-minute bar is used. Daily bars come from the same exchange.

const REQUEST_TIMEOUT_MS = 15000;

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
// Drop bad prints from thin token books: impossible wicks, or >2.5% spikes on tiny volume.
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
  return { source: 'KuCoin PAXG/USDT', bars: sanitize(map(k15.data)), daily: map(k1d.data).filter((b) => !badWick(b)) };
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
  return { source: 'OKX XAUT/USDT', bars: sanitize(map(o15.data)), daily: map(o1d.data).filter((b) => !badWick(b)) };
}

async function fetchGoldData() {
  const results = await Promise.allSettled([fetchKuCoin(), fetchOkx()]);
  const ok = [];
  const errors = [];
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
