function buildSummary(pairs, asOfLabel) {
  const setups = pairs.filter((pair) => pair.setup);
  const trendUp = pairs.filter((pair) => pair.trend === 'up').length;
  const trendDown = pairs.filter((pair) => pair.trend === 'down').length;
  const trendMixed = pairs.filter((pair) => pair.trend === 'mixed').length;
  const topMover = pairs.slice().sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct))[0] || null;

  let headline;
  let copy;
  if (!setups.length) {
    headline = 'No setup today. Patience is the position.';
    copy = `None of the six major pairs completed a pullback trigger at the ${asOfLabel} close. The desk stays flat and waits for the next daily close.`;
  } else if (setups.length === 1) {
    headline = 'One setup on the board.';
    copy = `Only ${setups[0].pair} (${setups[0].signalLabel}) completed a pullback trigger at the ${asOfLabel} close. The other five pairs stay on watch.`;
  } else {
    headline = `${setups.length} setups on the board.`;
    copy = `Kestrel found ${setups.length} valid pullback setups at the ${asOfLabel} close: ${setups.map((pair) => `${pair.pair} ${pair.signalLabel}`).join(', ')}. Each ticket uses a ${CONFIG.slAtr.toFixed(1)} × ATR stop that trails behind the daily high or low.`;
  }

  return {
    headline,
    copy,
    setupCount: setups.length,
    trendUp,
    trendDown,
    trendMixed,
    topMover: topMover ? { pair: topMover.pair, changePct: topMover.changePct } : null
  };
}

/**
 * Daily, event-driven portfolio backtest. One position per pair, at most
 * `maxPositions` at once. Signals use a completed close; entries fill at the
 * next day's open with half the spread on each side. Stops are checked against
 * each day's high/low and trail by 2 × ATR(14) from the best price since entry.
 */
function runBacktest(pairData, config) {
  const startCash = config.startCash;
  const allDates = [...new Set(pairData.flatMap((entry) => entry.rows.map((row) => row.date)))].sort();
  const byPair = new Map();
  for (const entry of pairData) {
    const rows = entry.rows;
    const closes = rows.map((row) => row.close);
    byPair.set(entry.meta.id, {
      meta: entry.meta,
      rows,
      dateIndex: new Map(rows.map((row, index) => [row.date, index])),
      ema20: emaSeries(closes, 20),
      ema50: emaSeries(closes, 50),
      ema200: emaSeries(closes, 200),
      atr: atrSeries(rows, 14)
    });
  }

  const halfSpread = (meta) => (config.spreadPips * pipSize(meta)) / 2;
  const isUsdBase = (meta) => meta.base === 'USD';
  const pnlUsd = (meta, pos, exitPrice) => (isUsdBase(meta) ? (pos.units * (exitPrice - pos.entry)) / exitPrice : pos.units * (exitPrice - pos.entry));

  const positions = new Map();
  const pending = new Map();
  const trades = [];
  const curve = [];
  const lastClose = new Map();
  let cash = startCash;
  let exposureDays = 0;

  const markEquity = () => {
    let equity = cash;
    for (const [id, pos] of positions) {
      const px = lastClose.get(id);
      if (px !== undefined) equity += pnlUsd(pos.meta, pos, px);
    }
    return equity;
  };

  const makeTrade = (pos, exitPrice, exitDate, pnl, reason) => ({
    pair: pos.meta.pair,
    pairId: pos.meta.id,
    side: pos.side === 1 ? 'long' : 'short',
    entry: round(pos.entry, priceDecimals(pos.meta)),
    exit: round(exitPrice, priceDecimals(pos.meta)),
    entryDate: pos.date,
    exitDate,
    pnl: round(pnl, 2),
    r: round(pnl / pos.risk, 2),
    reason
  });

  for (const date of allDates) {
    // 1) Fill yesterday's signals at today's open.
    for (const [id, data] of byPair) {
      const index = data.dateIndex.get(date);
      if (index === undefined) continue;
      if (!pending.has(id)) continue;
      const signal = pending.get(id);
      pending.delete(id);
      if (positions.has(id) || positions.size >= config.maxPositions) continue;
      const row = data.rows[index];
      const meta = data.meta;
      const half = halfSpread(meta);
      const entry = row.open + (signal.side === 1 ? half : -half);
      const stopDistance = config.slAtr * signal.atr;
      const stop = entry - signal.side * stopDistance;
      const risk = markEquity() * (config.riskPct / 100);
      const units = isUsdBase(meta) ? risk / (stopDistance / entry) : risk / stopDistance;
      positions.set(id, {
        meta,
        side: signal.side,
        entry,
        units,
        stop,
        risk,
        atr: signal.atr,
        date,
        extreme: signal.side === 1 ? row.high : row.low
      });
    }

    // 2) Check trailing stops against today's high/low.
    for (const [id, pos] of [...positions]) {
      const data = byPair.get(id);
      const index = data.dateIndex.get(date);
      if (index === undefined) continue;
      const row = data.rows[index];
      const half = halfSpread(pos.meta);
      let fill = null;
      if (pos.side === 1) {
        const stopFill = pos.stop - half;
        if (row.low <= stopFill) fill = stopFill;
      } else {
        const stopFill = pos.stop + half;
        if (row.high >= stopFill) fill = stopFill;
      }
      if (fill !== null) {
        const pnl = pnlUsd(pos.meta, pos, fill);
        cash += pnl;
        trades.push(makeTrade(pos, fill, date, pnl, 'Trailing stop'));
        positions.delete(id);
      }
    }

    // 3) Mark to market at the close.
    for (const [id, data] of byPair) {
      const index = data.dateIndex.get(date);
      if (index !== undefined) lastClose.set(id, data.rows[index].close);
    }
    if (positions.size > 0) exposureDays += 1;
    curve.push({ date, equity: round(markEquity(), 2) });

    // 4) Close-based updates, then look for new signals.
    for (const [id, data] of byPair) {
      const index = data.dateIndex.get(date);
      if (index === undefined || index < config.warmupBars) continue;
      const row = data.rows[index];
      const atr = data.atr[index];
      const e20 = data.ema20[index];
      const e50 = data.ema50[index];
      const e200 = data.ema200[index];
      if (![atr, e20, e50, e200].every(Number.isFinite)) continue;

      const pos = positions.get(id);
      if (pos) {
        if (pos.side === 1) {
          pos.extreme = Math.max(pos.extreme, row.high);
          pos.stop = Math.max(pos.stop, pos.extreme - config.trailAtr * atr);
        } else {
          pos.extreme = Math.min(pos.extreme, row.low);
          pos.stop = Math.min(pos.stop, pos.extreme + config.trailAtr * atr);
        }
        continue;
      }
      if (pending.has(id)) continue;

      const upStack = e20 > e50 && e50 > e200;
      const downStack = e20 < e50 && e50 < e200;
      let side = 0;
      if (upStack && row.low <= e20 * (1 - config.pullbackPct / 100) && row.close > e20 && row.close > row.open) side = 1;
      else if (downStack && row.high >= e20 * (1 + config.pullbackPct / 100) && row.close < e20 && row.close < row.open) side = -1;
      if (side !== 0) pending.set(id, { side, atr });
    }
  }

  // Close open trades at the final close so the result has no unrealized P&L.
  for (const [id, pos] of [...positions]) {
    const data = byPair.get(id);
    const px = lastClose.get(id);
    if (px === undefined) continue;
    const fill = px - pos.side * halfSpread(pos.meta);
    const pnl = pnlUsd(pos.meta, pos, fill);
    cash += pnl;
    const exitDate = data.rows[data.rows.length - 1].date;
    trades.push(makeTrade(pos, fill, exitDate, pnl, 'Open at end'));
    positions.delete(id);
  }
  if (curve.length) curve[curve.length - 1].equity = round(cash, 2);

  const finalEquity = cash;
  const startDate = curve[0].date;
  const endDate = curve[curve.length - 1].date;
  const years = (dateFromKey(endDate) - dateFromKey(startDate)) / (365.25 * 24 * 3600 * 1000);

  let peak = startCash;
  let maxDrawdownPct = 0;
  const dailyReturns = [];
  for (let i = 0; i < curve.length; i += 1) {
    const equity = curve[i].equity;
    if (i > 0) dailyReturns.push(equity / curve[i - 1].equity - 1);
    if (equity > peak) peak = equity;
    maxDrawdownPct = Math.min(maxDrawdownPct, (equity / peak - 1) * 100);
  }
  const avgDaily = dailyReturns.length ? mean(dailyReturns) : 0;
  const stdev = sampleStdev(dailyReturns);
  const sharpe = stdev > 0 ? (avgDaily / stdev) * Math.sqrt(252) : 0;
  const downside = dailyReturns.length ? Math.sqrt(mean(dailyReturns.map((r) => Math.min(r, 0) ** 2))) : 0;
  const sortino = downside > 0 ? (avgDaily / downside) * Math.sqrt(252) : 0;
  const cagrPct = finalEquity > 0 && years > 0 ? ((finalEquity / startCash) ** (1 / years) - 1) * 100 : 0;
  const calmar = maxDrawdownPct < 0 ? cagrPct / Math.abs(maxDrawdownPct) : 0;

  const wins = trades.filter((trade) => trade.pnl > 0);
  const losses = trades.filter((trade) => trade.pnl <= 0);
  const grossProfit = wins.reduce((sum, trade) => sum + trade.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + trade.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? null : 0);
  const totalR = trades.reduce((sum, trade) => sum + trade.r, 0);
  const avgR = trades.length ? totalR / trades.length : 0;
  const avgWinR = wins.length ? wins.reduce((sum, trade) => sum + trade.r, 0) / wins.length : 0;
  const avgLossR = losses.length ? losses.reduce((sum, trade) => sum + trade.r, 0) / losses.length : 0;

  const perPair = PAIRS.map((meta) => {
    const ts = trades.filter((trade) => trade.pairId === meta.id);
    const w = ts.filter((trade) => trade.pnl > 0);
    const l = ts.filter((trade) => trade.pnl <= 0);
    const gp = w.reduce((sum, trade) => sum + trade.pnl, 0);
    const gl = Math.abs(l.reduce((sum, trade) => sum + trade.pnl, 0));
    return {
      pair: meta.pair,
      trades: ts.length,
      wins: w.length,
      losses: l.length,
      winRate: ts.length ? (w.length / ts.length) * 100 : null,
      profitFactor: gl > 0 ? gp / gl : (ts.length ? null : null),
      totalR,
      netPnl: round(ts.reduce((sum, trade) => sum + trade.pnl, 0), 2)
    };
  }).map((item) => ({
    ...item,
    totalR: round(trades.filter((trade) => trade.pair === item.pair).reduce((sum, trade) => sum + trade.r, 0), 2)
  }));

  const totalReturnPct = (finalEquity / startCash - 1) * 100;
  const roundMetric = (value, digits = 2) => (value === null || !Number.isFinite(value) ? null : round(value, digits));
  const result = {
    startDate,
    endDate,
    periodLabel: `${dateLabelShort(startDate)} ${dateFromKey(startDate).getUTCFullYear()} – ${dateLabelShort(endDate)} ${dateFromKey(endDate).getUTCFullYear()}`,
    years: round(years, 2),
    startingCash: startCash,
    finalEquity: round(finalEquity, 2),
    totalReturnPct: round(totalReturnPct, 2),
    cagrPct: round(cagrPct, 2),
    maxDrawdownPct: round(maxDrawdownPct, 2),
    sharpe: round(sharpe, 2),
    sortino: round(sortino, 2),
    calmar: round(calmar, 2),
    profitFactor: roundMetric(profitFactor, 2),
    winRate: trades.length ? round((wins.length / trades.length) * 100, 1) : null,
    wins: wins.length,
    losses: losses.length,
    trades: trades.length,
    tradesPerYear: years > 0 ? round(trades.length / years, 1) : 0,
    avgR: round(avgR, 3),
    expectancyR: round(avgR, 3),
    totalR: round(totalR, 2),
    avgWinR: round(avgWinR, 2),
    avgLossR: round(avgLossR, 2),
    bestTradePnl: trades.length ? round(Math.max(...trades.map((trade) => trade.pnl)), 2) : 0,
    worstTradePnl: trades.length ? round(Math.min(...trades.map((trade) => trade.pnl)), 2) : 0,
    exposurePct: curve.length ? round((exposureDays / curve.length) * 100, 1) : 0,
    perPair: perPair.map((item) => ({
      ...item,
      winRate: roundMetric(item.winRate, 1),
      profitFactor: roundMetric(item.profitFactor, 2)
    })),
    recentTrades: trades.slice(-10).reverse(),
    curve,
    assumptions: [
      'Six major pairs, daily bars from Yahoo Finance (indicative rates).',
      'Only completed daily bars are used. Signals fill at the next day’s open.',
      'Spread cost: 1.0 pip per round trip. No commission, swaps, or taxes.',
      'Risk: 1% of current equity per trade. At most four open positions.',
      'Stop: 2 × ATR(14), then trailed 2 × ATR(14) behind the best daily high or low.',
      'Entry: 20/50/200 EMA stacked, pullback to the 20 EMA, close back in trend direction.',
      'Open trades at the end are closed at the last close. Results are hypothetical.'
    ]
  };

  if (!trades.length) {
    result.verdictTitle = 'No trades in this test.';
    result.verdictText = 'The rules did not trigger on this history. Treat the result as untested.';
  } else if (profitFactor !== null && profitFactor >= 1.25 && cagrPct > 0) {
    result.verdictTitle = 'Positive, but a thin edge.';
    result.verdictText = `Profit factor ${result.profitFactor.toFixed(2)} means the rules won $${result.profitFactor.toFixed(2)} for every $1.00 lost. The account grew ${signedPct(result.totalReturnPct)} over ${result.years.toFixed(1)} years, or ${signedPct(result.cagrPct)} a year, with a ${Math.abs(result.maxDrawdownPct).toFixed(2)}% worst drawdown. Expect long flat periods and about ${result.tradesPerYear.toFixed(0)} trades a year. This is a baseline, not a promise.`;
  } else if (profitFactor !== null && profitFactor > 1) {
    result.verdictTitle = 'Marginal positive edge.';
    result.verdictText = `The account grew ${signedPct(result.totalReturnPct)} over ${result.years.toFixed(1)} years, but profit factor ${result.profitFactor.toFixed(2)} is barely above break-even. Costs or a few bad trades could erase the edge.`;
  } else {
    result.verdictTitle = 'No positive edge in this test.';
    result.verdictText = `The rules lost ${signedPct(result.totalReturnPct)} over ${result.years.toFixed(1)} years after costs. Do not trade this version with real money.`;
  }

  return result;
}

