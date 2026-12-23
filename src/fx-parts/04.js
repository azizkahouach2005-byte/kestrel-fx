class FxEngine {
  constructor({ dataDir, cachePath, fetchImpl = fetch, forceRefresh = false }) {
    this.dataDir = dataDir;
    this.forceRefresh = Boolean(forceRefresh);
    this.cachePath = cachePath || path.join(dataDir, 'fx-cache.json');
    this.metaPath = path.join(dataDir, 'fx-state.json');
    this.fetchImpl = fetchImpl;
    this.cache = { fetchedAt: 0, bars: {} };
    this.bars = {};
    this.source = { stale: false, errors: [], fetchedAt: null };
    this.runs = [];
    this.lastDigestFor = null;
    this.delivery = { lastSentAt: null, lastSendError: null };
    this.state = null;
    this.queue = Promise.resolve();
    this.timer = null;
    this.stopped = false;
    this.tickCount = 0;
  }

  exclusive(task) {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await this.loadCache();
    await this.loadMeta();
    await this.exclusive(async () => {
      await this.rebuild({ force: this.forceRefresh });
      const now = new Date();
      const todayKey = dateKeyFromMs(now.getTime());
      const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
      const scheduledMinutes = CLOSE_HOUR_UTC * 60 + CLOSE_MINUTE_UTC;
      if (this.state.asOfDate === todayKey && minutes >= scheduledMinutes && this.state.delivery.configured && this.lastDigestFor !== todayKey) {
        try {
          await this.sendDigestInternal();
        } catch (error) {
          console.error(`[fx] Auto email failed: ${error.message}`);
        }
      }
    });
    this.schedule();
  }

  async loadCache() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.cachePath, 'utf8'));
      if (parsed && parsed.bars && typeof parsed.bars === 'object') {
        this.cache = { fetchedAt: Number(parsed.fetchedAt) || 0, bars: parsed.bars };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn(`[fx] Could not read cache: ${error.message}`);
    }
  }

  async saveCache() {
    try {
      await fs.mkdir(this.dataDir, { recursive: true });
      const temp = `${this.cachePath}.tmp`;
      await fs.writeFile(temp, JSON.stringify(this.cache), 'utf8');
      await fs.rename(temp, this.cachePath);
    } catch (error) {
      console.warn(`[fx] Could not save cache: ${error.message}`);
    }
  }

  async loadMeta() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.metaPath, 'utf8'));
      if (Array.isArray(parsed.runs)) this.runs = parsed.runs.slice(0, 30);
      this.lastDigestFor = parsed.lastDigestFor || null;
      if (parsed.delivery && typeof parsed.delivery === 'object') {
        this.delivery.lastSentAt = parsed.delivery.lastSentAt || null;
        this.delivery.lastSendError = parsed.delivery.lastSendError || null;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn(`[fx] Could not read saved meta: ${error.message}`);
    }
  }

  async saveMeta() {
    try {
      await fs.mkdir(this.dataDir, { recursive: true });
      const payload = JSON.stringify({
        runs: this.runs,
        lastDigestFor: this.lastDigestFor,
        delivery: this.delivery,
        savedAt: new Date().toISOString()
      });
      const temp = `${this.metaPath}.tmp`;
      await fs.writeFile(temp, payload, 'utf8');
      await fs.rename(temp, this.metaPath);
    } catch (error) {
      console.warn(`[fx] Could not save meta: ${error.message}`);
    }
  }

  async refreshData(force) {
    const cachedComplete = PAIRS.every((meta) => Array.isArray(this.cache.bars[meta.id]) && this.cache.bars[meta.id].length >= CONFIG.minHistoryBars);
    if (!force && cachedComplete && Date.now() - this.cache.fetchedAt < CACHE_MAX_AGE_MS) {
      this.bars = this.cache.bars;
      this.source = { stale: false, errors: [], fetchedAt: this.cache.fetchedAt };
      return;
    }

    const results = await Promise.allSettled(PAIRS.map((meta) => fetchYahooDaily(meta.id, this.fetchImpl)));
    const nextBars = { ...this.cache.bars };
    const errors = [];
    results.forEach((result, index) => {
      const meta = PAIRS[index];
      if (result.status === 'fulfilled') {
        nextBars[meta.id] = result.value;
      } else {
        errors.push(`${meta.pair}: ${normalizedError(result.reason)}`);
      }
    });
    const available = PAIRS.filter((meta) => Array.isArray(nextBars[meta.id]) && nextBars[meta.id].length >= CONFIG.minHistoryBars);
    if (!available.length) throw new Error(`Could not load daily forex history from Yahoo Finance. ${errors[0] || ''}`.trim());
    const anyMissing = available.length < PAIRS.length;
    if (anyMissing && !errors.length) errors.push('Some pairs are unavailable.');
    this.cache = { fetchedAt: anyMissing ? this.cache.fetchedAt || Date.now() : Date.now(), bars: nextBars };
    this.bars = nextBars;
    this.source = { stale: anyMissing, errors, fetchedAt: this.cache.fetchedAt };
    await this.saveCache();
  }

  deliveryInfo() {
    const apiKey = process.env.RESEND_API_KEY;
    const toRaw = process.env.DIGEST_TO || '';
    const to = toRaw.split(',').map((value) => value.trim()).filter(Boolean);
    return {
      provider: 'Resend',
      configured: Boolean(apiKey && to.length),
      to,
      from: process.env.DIGEST_FROM || 'Kestrel FX <onboarding@resend.dev>',
      lastSentAt: this.delivery.lastSentAt,
      lastSendError: this.delivery.lastSendError,
      setupHint: 'Set RESEND_API_KEY and DIGEST_TO in the server environment to turn on email delivery.'
    };
  }

  async rebuild({ force }) {
    await this.refreshData(Boolean(force));
    const now = new Date();
    const completeByPair = new Map();
    for (const meta of PAIRS) {
      const rows = (this.bars[meta.id] || []).filter((row) => isCompleteBar(row.date, now));
      if (rows.length >= 100) completeByPair.set(meta.id, rows);
    }
    if (completeByPair.size < PAIRS.length) {
      throw new Error('Not enough completed daily bars to run the forex analysis. Try refreshing in a moment.');
    }

    const allLastDates = [...completeByPair.values()].map((rows) => rows[rows.length - 1].date).sort();
    const asOfDate = allLastDates[allLastDates.length - 1];
    const clipped = new Map([...completeByPair.entries()].map(([id, rows]) => [id, rows.filter((row) => row.date <= asOfDate)]));

    const pairs = [];
    for (const meta of PAIRS) {
      const snapshot = analyzePair(meta, clipped.get(meta.id), CONFIG, now);
      if (snapshot) pairs.push(snapshot);
    }
    if (pairs.length < PAIRS.length) throw new Error('Could not calculate indicators for every pair.');

    const asOfLabel = dateLabelLong(asOfDate);
    const summary = buildSummary(pairs, asOfLabel);
    const setups = pairs.filter((pair) => pair.setup);
    const backtest = runBacktest(PAIRS.map((meta) => ({ meta, rows: clipped.get(meta.id) })), CONFIG);

    const generatedAt = Date.now();
    const existingRun = this.runs.find((run) => run.asOfDate === asOfDate);
    const runRecord = {
      asOfDate,
      asOfLabel,
      generatedAt: existingRun ? existingRun.generatedAt : new Date(generatedAt).toISOString(),
      setupCount: setups.length,
      setups: setups.map((pair) => ({ pair: pair.pair, side: pair.side, signalLabel: pair.signalLabel }))
    };
    this.runs = [runRecord, ...this.runs.filter((run) => run.asOfDate !== asOfDate)]
      .sort((a, b) => (a.asOfDate < b.asOfDate ? 1 : -1))
      .slice(0, 30);

    const state = {
      generatedAt,
      asOfDate,
      asOfLabel,
      asOfShort: dateLabelShort(asOfDate),
      data: {
        source: 'Yahoo Finance · daily indicative rates',
        stale: this.source.stale,
        errors: this.source.errors,
        fetchedAt: this.source.fetchedAt
      },
      config: { ...CONFIG },
      schedule: {
        hourUtc: CLOSE_HOUR_UTC,
        minuteUtc: CLOSE_MINUTE_UTC,
        label: `Daily at ${String(CLOSE_HOUR_UTC).padStart(2, '0')}:${String(CLOSE_MINUTE_UTC).padStart(2, '0')} UTC`,
        nextRunAt: nextRunMs()
      },
      summary,
      pairs,
      setups,
      backtest,
      history: this.runs.slice(0, 12),
      delivery: this.deliveryInfo()
    };
    state.digest = {
      subject: setups.length
        ? `Kestrel FX: ${setups.length} setup${setups.length === 1 ? '' : 's'} for the next session (${state.asOfShort} close)`
        : `Kestrel FX: no setup at the ${state.asOfShort} close`,
      text: buildDigestText(state)
    };
    this.state = state;
    await this.saveMeta();
    return state;
  }

  snapshot() {
    if (!this.state) return null;
    return {
      ...this.state,
      serverTime: Date.now(),
      schedule: {
        ...this.state.schedule,
        nextRunAt: nextRunMs()
      },
      delivery: this.deliveryInfo(),
      history: this.runs.slice(0, 12)
    };
  }

  async refresh(force = true) {
    return this.exclusive(async () => {
      await this.rebuild({ force });
      return this.snapshot();
    });
  }

  async sendDigestInternal() {
    if (!this.state) throw new Error('No digest is ready yet.');
    const delivery = this.deliveryInfo();
    const apiKey = process.env.RESEND_API_KEY;
    if (!delivery.configured || !apiKey) {
      const error = new Error('Email delivery is not set up yet. Add RESEND_API_KEY and DIGEST_TO to the server environment, then restart.');
      error.statusCode = 400;
      throw error;
    }
    let response;
    try {
      response = await this.fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: delivery.from,
          to: delivery.to,
          subject: this.state.digest.subject,
          text: this.state.digest.text,
          html: buildDigestHtml(this.state)
        }),
        signal: AbortSignal.timeout(15000)
      });
    } catch (error) {
      const message = `Could not reach the email provider. ${normalizedError(error)}`;
      this.delivery.lastSendError = message;
      await this.saveMeta();
      const wrapped = new Error(message);
      wrapped.statusCode = 502;
      throw wrapped;
    }
    let body = null;
    try { body = await response.json(); } catch (error) { body = null; }
    if (!response.ok) {
      const message = `Email provider rejected the message: ${(body && body.message) || `HTTP ${response.status}`}`;
      this.delivery.lastSendError = message;
      await this.saveMeta();
      const wrapped = new Error(message);
      wrapped.statusCode = 502;
      throw wrapped;
    }
    this.delivery.lastSentAt = Date.now();
    this.delivery.lastSendError = null;
    this.lastDigestFor = this.state.asOfDate;
    await this.saveMeta();
    return { sentAt: this.delivery.lastSentAt, to: delivery.to, id: body && body.id ? body.id : null };
  }

  async sendDigestNow() {
    return this.exclusive(async () => {
      const result = await this.sendDigestInternal();
      return { ...result, snapshot: this.snapshot() };
    });
  }

  async runDaily() {
    await this.rebuild({ force: true });
    if (this.state.delivery.configured && this.lastDigestFor !== this.state.asOfDate) {
      try {
        await this.sendDigestInternal();
      } catch (error) {
        console.error(`[fx] Scheduled email failed: ${error.message}`);
      }
    }
  }

  schedule() {
    if (this.stopped) return;
    const target = nextRunMs();
    const delay = Math.max(1000, target - Date.now());
    this.timer = setTimeout(async () => {
      try {
        await this.exclusive(() => this.runDaily());
        console.log(`[fx] Daily analysis complete for ${this.state.asOfDate}. Setups: ${this.state.setups.length}.`);
      } catch (error) {
        console.error(`[fx] Daily analysis failed: ${error.message}`);
      }
      this.schedule();
    }, delay);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

module.exports = {
  PAIRS,
  CONFIG,
  FxEngine,
  emaSeries,
  atrSeries,
  rsiSeries,
  analyzePair,
  runBacktest,
  buildDigestText,
  buildDigestHtml,
  isCompleteBar,
  nextRunMs,
  dateLabelLong,
  dateLabelShort,
  dateLabelChart,
  priceText,
  priceDecimals,
  signedPct,
  pipSize,
  fetchYahooDaily,
  CLOSE_HOUR_UTC,
  CLOSE_MINUTE_UTC
};
