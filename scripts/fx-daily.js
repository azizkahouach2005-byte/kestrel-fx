'use strict';

// Standalone daily job for cron runners (for example GitHub Actions at the New York session open):
//   node scripts/fx-daily.js            scan, then email the digest once for each new completed daily bar
//   node scripts/fx-daily.js --dry-run  scan and print only; never sends email
//   node scripts/fx-daily.js --force-send  send the latest digest now, even if this date was already sent
//                                        or no new completed daily bar exists for today (for a test email)
//
// Exit code 0: scan done, or no new completed daily bar yet (weekend / holiday).
// Exit code 1: scan failed, or email is not configured / was rejected.
const fs = require('node:fs/promises');
const path = require('node:path');
const { FxEngine, CLOSE_HOUR_UTC, CLOSE_MINUTE_UTC } = require('../src/fx');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const forceSend = args.has('--force-send');

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function log(message) {
  console.log(`[fx-daily ${stamp()}] ${message}`);
}

// Fallback for secrets saved under other names (for example in a GitHub environment):
// a value that contains a Resend key (re_...) is used as the key, and a value
// that contains an email address is used as the recipient.
function useFallbackSecrets() {
  const extras = [
    ['DIGEST_EXTRA_A', process.env.DIGEST_EXTRA_A],
    ['DIGEST_EXTRA_B', process.env.DIGEST_EXTRA_B],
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

// Scheduled runs act only at the New York session open: Monday to Friday, 9:30 to 11:14 New York time.
// GitHub cron runs in UTC, so this check uses New York time to follow summer time automatically.
function newYorkOpenCheck(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  );
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const workday = !['Sat', 'Sun'].includes(parts.weekday);
  return {
    ok: workday && minutes >= 9 * 60 + 30 && minutes < 11 * 60 + 15,
    label: `${parts.weekday} ${parts.hour}:${parts.minute} New York time`,
  };
}

async function reportDelivery(id) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    let res;
    try {
      res = await fetch(`https://api.resend.com/emails/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY || ''}` },
      });
    } catch (error) {
      log(`Resend status check failed: ${error.message}`);
      return;
    }
    const body = await res.text();
    if (!res.ok) {
      log(`Resend status check HTTP ${res.status}: ${body.slice(0, 300)}`);
      return;
    }
    let data = {};
    try { data = JSON.parse(body); } catch { /* ignore */ }
    const event = data.last_event || 'unknown';
    log(`Resend status (check ${attempt}): ${event}; from: ${data.from || 'n/a'}; to: ${(data.to || []).join(', ') || 'n/a'}; subject: ${data.subject || 'n/a'}.`);
    if (['delivered', 'bounced', 'complained', 'canceled', 'failed'].includes(event)) return;
  }
}

(async () => {
  useFallbackSecrets();

  const scheduledRun = !dryRun && !forceSend;
  if (scheduledRun) {
    const ny = newYorkOpenCheck();
    if (!ny.ok) {
      log(`Outside the New York open window (now ${ny.label}). Scan skipped.`);
      return;
    }
  }

  const dataDir = process.env.FX_DATA_DIR
    ? path.resolve(process.env.FX_DATA_DIR)
    : path.join(__dirname, '..', 'data');
  const engine = new FxEngine({ dataDir });

  await fs.mkdir(dataDir, { recursive: true });
  await engine.loadCache();
  await engine.loadMeta();
  await engine.rebuild({ force: true });

  const state = engine.snapshot();
  const closeLabel = `${String(CLOSE_HOUR_UTC).padStart(2, '0')}:${String(CLOSE_MINUTE_UTC).padStart(2, '0')} UTC`;

  log(`Latest completed daily bar: ${state.asOfDate} (${state.asOfLabel}).`);
  log(state.summary.headline);
  if (!state.setups.length) {
    log('Signals for the next session: none. Stay flat.');
  } else {
    for (const pair of state.setups) {
      log(`Signal: ${pair.pair} ${pair.signalLabel} | entry ${pair.entry.toFixed(5)} | initial stop ${pair.stop.toFixed(5)} | ${pair.stopPips.toFixed(0)} pips`);
    }
  }
  for (const pair of state.pairs) {
    log(`  ${pair.pair.padEnd(8)} ${pair.trendLabel.padEnd(9)} close ${pair.price.toFixed(5).padStart(9)} | day ${pair.changePct.toFixed(2).padStart(6)}% | ${pair.signalLabel}`);
  }
  if (state.data.stale) log(`Warning: some pairs are stale or missing. ${(state.data.errors || []).join(' ')}`.trim());

  if (dryRun) {
    log('Dry run: email skipped.');
    return;
  }

  const todayKey = new Date().toISOString().slice(0, 10);
  if (state.asOfDate !== todayKey) {
    log(`Bar ${state.asOfDate} is the latest completed daily bar (market closed, weekend or holiday, or today's bar is still forming).`);
  }

  const delivery = state.delivery;
  if (!delivery.configured) {
    throw new Error('Email is not set up. Set RESEND_API_KEY and DIGEST_TO in the job environment.');
  }

  if (!forceSend && engine.lastDigestFor === state.asOfDate) {
    log(`Digest for ${state.asOfDate} was already sent. Email skipped.`);
    return;
  }

  log(`Sending digest to ${delivery.to.join(', ')} (run ${closeLabel})...`);
  const result = await engine.sendDigestInternal();
  log(`Digest sent for ${state.asOfDate}. Resend id: ${result.id || 'n/a'}.`);
  if (result.id) await reportDelivery(result.id);
})().catch((error) => {
  console.error(`[fx-daily ${stamp()}] FAILED: ${error.message}`);
  process.exit(1);
});
