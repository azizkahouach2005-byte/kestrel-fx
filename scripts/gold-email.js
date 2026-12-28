'use strict';

// Email helpers for the Kestrel Gold job: Resend sender, secret fallback, email templates.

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

const DISCLAIMER = 'Research signal only. Gold trading carries high risk. Past results do not guarantee future returns. This is not financial advice.';

function wrapHtml(title, lines) {
  return `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#111"><h2>${title}</h2><pre style="white-space:pre-wrap;font-family:inherit">${lines}</pre><p style="color:#555;font-size:12px">${DISCLAIMER}</p></div>`;
}

function buildEntryEmail(info) {
  const { side, entry, stop, target, R, barTime, rangeHigh, rangeLow, rangeATR, ema50, trend, source } = info;
  const dir = side === 1 ? 'BUY' : 'SELL';
  const stopPts = Math.abs(entry - stop);
  const targetPts = Math.abs(target - entry);
  const activatePrice = entry + side * R;
  const rangeW = Number.isFinite(info.rangeW) ? info.rangeW : Math.abs(rangeHigh - rangeLow);
  const prefix = info.test ? '[TEST] ' : '';
  const subject = `${prefix}Kestrel Gold ${dir} scalp: entry ${fmt(entry)} stop ${fmt(stop)} target ${fmt(target)}`;
  const lines = [
    'KESTREL GOLD - LONDON SCALP SIGNAL (same-day trade)',
    '',
    'Pair        : GOLD (XAU/USD)',
    `Side        : ${dir}`,
    `Entry ref   : ${fmt(entry)} (close of the ${barTime} UTC 15m bar; enter at market now)`,
    `Stop        : ${fmt(stop)} (${fmt(stopPts)} USD/oz = 4 x ATR(14, 15m) ${fmt(R / 4)})`,
    `Target      : ${fmt(target)} (2.5R = ${fmt(targetPts)} USD/oz from the entry reference)`,
    `Size        : risk 0.5% of equity. Ounces = (equity x 0.005) / ${fmt(stopPts)}. Example: $10,000 -> $50 / ${fmt(stopPts)} = ${fmt(50 / stopPts, 3)} oz.`,
    `Stop rule   : at ${fmt(activatePrice)} (entry + 1R) move the stop to ${fmt(entry)} (break-even). No trail.`,
    'Time rule   : close the trade at the 17:00 London bar (17:15 London time). Same-day trade only. The bot emails the exit.',
    '',
    'Why:',
    `  London opening range (08:00-11:00 London time): high ${fmt(rangeHigh)}, low ${fmt(rangeLow)}`,
    `  Range width : ${fmt(rangeW)} USD/oz = ${fmt(rangeATR, 2)} x ATR(14, 15m) (needs 2.25 or more)`,
    `  First 15m close outside the range between 11:00 and 14:30 London: ${fmt(entry)}`,
    `  15m trend   : ${trend} (EMA50 ${fmt(ema50)})`,
    `  Data source : ${source}`,
    '',
    'One trade a day at most. The trade opens and closes in the same London session.',
    DISCLAIMER,
  ];
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#111">
<h2>Kestrel Gold: ${dir} scalp signal</h2>
<p><b>Pair:</b> GOLD (XAU/USD)<br><b>Side:</b> ${dir}<br>
<b>Entry reference:</b> ${fmt(entry)} (15m close ${barTime} UTC; enter at market now)<br>
<b>Stop:</b> ${fmt(stop)} (${fmt(stopPts)} USD/oz = 4 x ATR(14, 15m))<br>
<b>Target:</b> ${fmt(target)} (2.5R = ${fmt(targetPts)} USD/oz)<br>
<b>Size:</b> (equity x 0.005) / ${fmt(stopPts)} ounces<br>
<b>Stop rule:</b> at ${fmt(activatePrice)} move the stop to ${fmt(entry)} (break-even). No trail.<br>
<b>Time rule:</b> close at 17:15 London time (same day). No overnight hold.<br>
<b>London range:</b> high ${fmt(rangeHigh)}, low ${fmt(rangeLow)} (${fmt(rangeATR, 2)} x ATR)<br>
<b>15m trend:</b> ${trend} (EMA50 ${fmt(ema50)})<br>
<b>Data source:</b> ${source}</p>
<p style="color:#555;font-size:12px">${DISCLAIMER}</p></div>`;
  return { subject, text: lines.join('\n'), html };
}

function buildExitEmail(info) {
  const { side, entry, exit, r, entryTime, exitTime, reason, remaining, openedDate } = info;
  const dir = side === 1 ? 'LONG' : 'SHORT';
  const rText = `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;
  const subject = `Kestrel Gold EXIT: ${dir} closed at ${fmt(exit)} (${rText})`;
  const pct = r * 0.5;
  const lines = [
    'KESTREL GOLD - SCALP TRADE CLOSED',
    '',
    `Position    : ${dir} from ${fmt(entry)}, opened ${entryTime} UTC (day ${openedDate})`,
    `Exit        : ${fmt(exit)} at ${exitTime} UTC`,
    `Trigger     : ${reason}`,
    `Result      : ${rText} (about ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% of equity at 0.5% risk per trade)`,
    '',
    remaining.length ? 'Still open:' : 'No open positions now.',
    ...remaining.map((line) => `  ${line}`),
    '',
    DISCLAIMER,
  ];
  return { subject, text: lines.join('\n'), html: wrapHtml(`Kestrel Gold: ${dir} closed ${rText}`, lines.slice(2).join('\n')) };
}

function buildSummaryEmail(info) {
  const { date, openLines, events, range, latest, source } = info;
  const head = openLines.length ? `${openLines.length} open position${openLines.length === 1 ? '' : 's'}` : 'no open positions';
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const weekend = weekday === 0 || weekday === 6;
  const subject = `Kestrel Gold day summary ${date}: ${head}`;
  const lines = [
    'KESTREL GOLD - LONDON SCALP: END OF DAY SUMMARY',
    '',
    `Date (UTC)  : ${date}`,
    ...(weekend ? ['Market      : gold is closed today (weekend). No session, no signals.'] : []),
    '',
    'Today:',
    ...(events.length ? events.map((e) => `  ${e}`) : ['  No trades today.']),
    '',
    'Open positions:',
    ...(openLines.length ? openLines.map((l) => `  ${l}`) : ['  None.']),
    '',
    range ? `London range today: high ${fmt(range.high)}, low ${fmt(range.low)} (${range.bars} bars).` : 'London range today: not available (market closed or no bars).',
  ];
  lines.push(`Latest completed 15m bar: ${latest ? `${latest.time} UTC, close ${fmt(latest.close)}` : 'none'}.`);
  lines.push(`Data source: ${source}.`);
  lines.push('', 'All scalp trades close by 17:15 London time (same day). Nothing is held overnight.', DISCLAIMER);
  return { subject, text: lines.join('\n'), html: wrapHtml(`Kestrel Gold summary: ${date}`, lines.slice(2).join('\n')) };
}

module.exports = { useFallbackSecrets, sendEmail, buildEntryEmail, buildExitEmail, buildSummaryEmail };
