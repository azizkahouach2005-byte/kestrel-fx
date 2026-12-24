'use strict';

// Email helpers for the gold scalper job: Resend sender, secret fallback, email templates.

const STOP_ATR_MULT = 4;
const DAILY_ATR_MIN_PCT = 1.6;

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function log(message) {
  console.log(`[gold ${stamp()}] ${message}`);
}

function fmt(value, digits = 2) {
  return Number(value).toFixed(digits);
}

// Secrets may be saved under other names (AZIZ = Resend key, AZIZZ = email address).
function useFallbackSecrets() {
  const extras = [
    ['GOLD_EXTRA_A', process.env.GOLD_EXTRA_A],
    ['GOLD_EXTRA_B', process.env.GOLD_EXTRA_B],
  ].map(([name, raw]) => {
    const value = (raw || '').trim();
    const keyMatch = value.match(/re_[A-Za-z0-9_]{8,}/);
    const mailMatch = value.match(/[^\s@<>,;"']+@[^\s@<>,;"']+\.[A-Za-z]{2,}/);
    log(`${name}: ${value ? 'set' : 'empty'}, length ${value.length}, Resend key: ${keyMatch ? 'yes' : 'no'}, email: ${mailMatch ? 'yes' : 'no'}.`);
    return { key: keyMatch ? keyMatch[0] : '', mail: mailMatch ? mailMatch[0] : '' };
  });
  if (!(process.env.RESEND_API_KEY || '').trim()) {
    const key = extras.map((item) => item.key).find(Boolean);
    if (key) process.env.RESEND_API_KEY = key;
  }
  if (!(process.env.DIGEST_TO || '').trim()) {
    const to = extras.map((item) => item.mail).find(Boolean);
    if (to) process.env.DIGEST_TO = to;
  }
}

async function sendEmail(subject, text, html) {
  const key = (process.env.RESEND_API_KEY || '').trim();
  const to = (process.env.DIGEST_TO || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!key || !to.length) throw new Error('Email is not set up. Set RESEND_API_KEY and DIGEST_TO.');
  const from = (process.env.DIGEST_FROM || '').trim() || 'Kestrel FX <onboarding@resend.dev>';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to, subject, text, html }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${body.slice(0, 300)}`);
  let id = '';
  try { id = JSON.parse(body).id || ''; } catch { /* ignore */ }
  log(`Email sent: ${subject}. Resend id: ${id || 'n/a'}.`);
  return id;
}

function buildSignalEmail(scan, signal) {
  const dir = signal.side === 1 ? 'BUY' : 'SELL';
  const stopPts = Math.abs(signal.entry - signal.stop);
  const subject = `Kestrel Gold ${dir} signal: entry ${fmt(signal.entry)} stop ${fmt(signal.stop)} (exit 18:00 UTC)`;
  const lines = [
    'KESTREL GOLD - 15-MINUTE BREAKOUT SIGNAL',
    '',
    'Pair        : GOLD (XAU/USD)',
    `Side        : ${dir}`,
    `Entry ref   : ${fmt(signal.entry)} (close of the ${signal.barTime} UTC 15m bar; fills at the next bar open)`,
    `Stop        : ${fmt(signal.stop)} (${fmt(stopPts)} USD/oz = ${STOP_ATR_MULT} x ATR(14) ${fmt(signal.atr)})`,
    `Exit time   : ${signal.date} 18:00 UTC close. No overnight, no take-profit, no trailing stop.`,
    `Size        : risk 1% of equity. Ounces = (equity x 0.01) / ${fmt(stopPts)}. Example: $10,000 -> $100 / ${fmt(stopPts)} = ${fmt(100 / stopPts, 3)} oz.`,
    '',
    'Why:',
    `  Asian range 00:00-08:00 UTC: high ${fmt(signal.rangeHigh)}, low ${fmt(signal.rangeLow)}`,
    `  First 15m close outside the range: ${fmt(signal.entry)}`,
    `  Daily trend (${scan.daily.date} close ${fmt(scan.daily.close)} vs 50-day EMA ${fmt(scan.daily.ema50)}): ${scan.daily.close >= scan.daily.ema50 ? 'up, buys only' : 'down, sells only'}`,
    `  Daily ATR ${fmt(scan.daily.atr)} = ${fmt(scan.daily.atrPct, 2)}% of price (minimum ${DAILY_ATR_MIN_PCT}%)`,
    `  Data source: ${scan.source || 'tokenized gold 15m bars'}`,
    '',
    'One signal a day. Place the order and the stop with your broker. Exit at 18:00 UTC whatever happens.',
    'Research signal only. Gold trading carries high risk. Past results do not guarantee future returns. This is not financial advice.',
  ];
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#111">
<h2>Kestrel Gold: ${dir} signal</h2>
<p><b>Pair:</b> GOLD (XAU/USD)<br><b>Side:</b> ${dir}<br>
<b>Entry reference:</b> ${fmt(signal.entry)} (15m close ${signal.barTime} UTC; fills at next open)<br>
<b>Stop:</b> ${fmt(signal.stop)} (${fmt(stopPts)} USD/oz)<br>
<b>Exit:</b> ${signal.date} 18:00 UTC close. No target, no trailing stop.<br>
<b>Size:</b> (equity x 0.01) / ${fmt(stopPts)} ounces<br>
<b>Asian range:</b> high ${fmt(signal.rangeHigh)}, low ${fmt(signal.rangeLow)}</p>
<p style="color:#555;font-size:12px">Research signal only. Gold trading carries high risk. Not financial advice.</p></div>`;
  return { subject, text: lines.join('\n'), html };
}

function buildSummaryEmail(scan, state) {
  const signal = state.signal;
  const subject = signal
    ? `Kestrel Gold day summary ${state.date}: ${signal.side === 1 ? 'BUY' : 'SELL'} signal at ${fmt(signal.entry)}, stop ${fmt(signal.stop)}`
    : `Kestrel Gold day summary ${state.date}: no setup today`;
  const lines = ['KESTREL GOLD - 15-MINUTE BREAKOUT: END OF DAY SUMMARY', '', `Date: ${state.date} (UTC)`];
  if (signal) {
    lines.push(
      `Signal today: ${signal.side === 1 ? 'BUY' : 'SELL'} at ${fmt(signal.entry)}, stop ${fmt(signal.stop)}, sent ${signal.sentAt} UTC.`,
      'Exit any open trade at the 18:00 UTC close.'
    );
  } else {
    lines.push('Signal today: none.', 'No position was opened by this system today.');
  }
  if (scan.range) lines.push(`Asian range: high ${fmt(scan.range.high)}, low ${fmt(scan.range.low)} (${scan.range.bars} bars).`);
  else lines.push('Asian range: not available (market closed or no bars).');
  if (scan.daily) {
    lines.push(`Daily trend: ${scan.daily.close >= scan.daily.ema50 ? 'up' : 'down'} (close ${fmt(scan.daily.close)} vs 50-day EMA ${fmt(scan.daily.ema50)}).`);
    lines.push(`Daily ATR filter: ${fmt(scan.daily.atrPct, 2)}% of price (need ${DAILY_ATR_MIN_PCT}%) -> ${scan.daily.atrOk ? 'pass' : 'blocked'}.`);
  }
  lines.push(`Latest completed 15m bar: ${scan.latest ? `${scan.latest.time} UTC, close ${fmt(scan.latest.close)}` : 'none'}${scan.stale ? ` (STALE: ${scan.staleMinutes} minutes old)` : ''}.`);
  lines.push(`Data source: ${scan.source || 'tokenized gold 15m bars'}.`);
  lines.push('', 'Next scan: tomorrow from 08:00 UTC. One trade a day at most.', 'Research signal only. Not financial advice.');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#111"><h2>Kestrel Gold summary: ${state.date}</h2><pre style="white-space:pre-wrap;font-family:inherit">${lines.slice(2).join('\n')}</pre></div>`;
  return { subject, text: lines.join('\n'), html };
}

module.exports = { useFallbackSecrets, sendEmail, buildSignalEmail, buildSummaryEmail };
