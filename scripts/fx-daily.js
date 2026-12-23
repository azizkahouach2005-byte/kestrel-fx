'use strict';

// Standalone daily job for cron runners (for example GitHub Actions at 22:15 UTC):
//   node scripts/fx-daily.js            scan, then email the digest once for the new daily close
//   node scripts/fx-daily.js --dry-run  scan and print only; never sends email
//   node scripts/fx-daily.js --force-send  send even if this date was already sent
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

(async () => {
  const dataDir = process.env.FX_DATA_DIR
    ? path.resolve(process.env.FX_DATA_DIR)
    : path.join(__dirname, '..', 'data');
  const engine = new FxEngine({ dataDir });

  await fs.mkdir(dataDir, { recursive: true });
  await engine.loadCache();
  await engine.loadMeta();
  await engine.rebuild({ force: true });

  const state = engine.snapshot();
  const todayKey = new Date().toISOString().slice(0, 10);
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

  if (state.asOfDate !== todayKey) {
    log(`No new completed daily bar for ${todayKey} yet (market closed or holiday). Email skipped.`);
    return;
  }

  const delivery = state.delivery;
  if (!delivery.configured) {
    throw new Error('Email is not set up. Set RESEND_API_KEY and DIGEST_TO in the job environment.');
  }

  if (!forceSend && engine.lastDigestFor === state.asOfDate) {
    log(`Digest for ${state.asOfDate} was already sent. Email skipped.`);
    return;
  }

  log(`Sending digest to ${delivery.to.join(', ')} (scheduled close ${closeLabel})...`);
  const result = await engine.sendDigestInternal();
  log(`Digest sent for ${state.asOfDate}. Resend id: ${result.id || 'n/a'}.`);
})().catch((error) => {
  console.error(`[fx-daily ${stamp()}] FAILED: ${error.message}`);
  process.exit(1);
});
