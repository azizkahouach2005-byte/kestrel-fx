function buildDigestText(state) {
  const lines = [];
  const setups = state.setups;
  lines.push('KESTREL FX — DAILY FOREX SIGNALS');
  lines.push(`Analysis date: ${state.asOfLabel} (daily close)`);
  lines.push(`Generated: ${new Date(state.generatedAt).toUTCString()}`);
  lines.push('');
  if (setups.length) {
    lines.push(`NEW SETUPS — next session (${setups.length})`);
    setups.forEach((pair, index) => {
      lines.push(`${index + 1}. ${pair.pair} — ${pair.signalLabel}`);
      lines.push(`   Reference entry: ${priceText(pair, pair.entry)} (analysis close)`);
      lines.push(`   Initial stop: ${priceText(pair, pair.stop)} (${pair.slAtr.toFixed(1)} × ATR, ${pair.stopPips.toFixed(0)} pips)`);
      lines.push(`   Trail: ${pair.trailAtr.toFixed(1)} × ATR behind each new daily ${pair.side === 'buy' ? 'high' : 'low'}`);
      lines.push(`   Risk: ${pair.riskPct.toFixed(1)}% of account equity. Size = risk ÷ stop distance.`);
      lines.push(`   Why: ${pair.rationale}`);
      lines.push('');
    });
  } else {
    lines.push('NEW SETUPS — none at this close.');
    lines.push('Stay flat. Wait for a valid pullback trigger on a completed daily candle.');
    lines.push('');
  }
  lines.push('MARKET SCAN');
  for (const pair of state.pairs) {
    lines.push(`${pair.pair.padEnd(8)} ${pair.trendLabel.padEnd(9)} close ${priceText(pair, pair.price).padStart(8)} | day ${signedPct(pair.changePct).padStart(7)} | RSI ${pair.rsi14.toFixed(1).padStart(4)} | ATR ${pair.atrPips.toFixed(0).padStart(3)} pips | ${pair.setup ? pair.signalLabel : 'no setup'}`);
  }
  lines.push('');
  const watched = state.pairs.filter((pair) => !pair.setup && pair.trend !== 'mixed');
  if (watched.length) {
    lines.push('WATCH LEVELS — where a setup would trigger (no order yet)');
    for (const pair of watched) {
      const side = pair.trend === 'up' ? 'BUY' : 'SELL';
      lines.push(`${pair.pair.padEnd(8)} ${side} watch: price must reach ${priceText(pair, pair.triggerLevel)} and close ${pair.trend === 'up' ? 'above' : 'below'} the 20-day average (${priceText(pair, pair.ema20)}) with a ${pair.trend === 'up' ? 'higher' : 'lower'} close. Initial stop would be about ${(pair.slAtr * pair.atrPips).toFixed(0)} pips.`);
    }
    lines.push('');
  }
  const bt = state.backtest;
  lines.push(`BACKTEST SNAPSHOT — ${bt.startDate} to ${bt.endDate} (${bt.years.toFixed(1)} years)`);
  lines.push(`Total return ${signedPct(bt.totalReturnPct)} | Annual ${signedPct(bt.cagrPct)} | Max drawdown ${bt.maxDrawdownPct.toFixed(2)}% | Profit factor ${bt.profitFactor === null ? '—' : bt.profitFactor.toFixed(2)} | Win rate ${bt.winRate === null ? '—' : bt.winRate.toFixed(1) + '%'} | ${bt.trades} trades`);
  lines.push('Assumptions: next-open fills, 1 pip round-trip spread, 1% risk per trade, max 4 positions, 2 × ATR trailing stop.');
  lines.push('');
  lines.push('This is not financial advice. Forex trading carries substantial risk. Past results do not guarantee future returns.');
  return lines.join('\n');
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function buildDigestHtml(state) {
  const bt = state.backtest;
  const setupCards = state.setups.length
    ? state.setups.map((pair) => `
      <tr><td style="padding:14px 16px;border:1px solid #ded9cc;border-radius:14px;background:#fbfaf6">
        <div style="font-size:17px;font-weight:800;color:#122019">${esc(pair.pair)} <span style="display:inline-block;margin-left:6px;padding:4px 9px;border-radius:99px;background:${pair.side === 'buy' ? '#e6f2ec' : '#f8e9e4'};color:${pair.side === 'buy' ? '#157a56' : '#be4c3a'};font-size:11px;letter-spacing:.06em">${esc(pair.signalLabel)}</span></div>
        <p style="margin:8px 0 0;font-size:13px;line-height:1.6;color:#34453b">${esc(pair.rationale)}</p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:10px;width:100%;border-collapse:collapse"><tr>
          <td style="padding:0 12px 0 0;font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#69756c">Entry ref<br><strong style="font-size:14px;color:#122019;font-family:monospace">${esc(priceText(pair, pair.entry))}</strong></td>
          <td style="padding:0 12px 0 0;font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#69756c">Initial stop<br><strong style="font-size:14px;color:#122019;font-family:monospace">${esc(priceText(pair, pair.stop))}</strong></td>
          <td style="padding:0;font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#69756c">Stop distance<br><strong style="font-size:14px;color:#122019;font-family:monospace">${pair.stopPips.toFixed(0)} pips</strong></td>
        </tr></table>
        <p style="margin:9px 0 0;font-size:11px;line-height:1.55;color:#69756c">Trail the stop ${pair.trailAtr.toFixed(1)} × ATR behind each new daily ${pair.side === 'buy' ? 'high' : 'low'}. Risk ${pair.riskPct.toFixed(1)}% of account equity.</p>
      </td></tr>`).join('<tr><td style="height:10px"></td></tr>')
    : '<tr><td style="padding:14px 16px;border:1px solid #ded9cc;border-radius:14px;background:#fbfaf6;font-size:13px;line-height:1.6;color:#34453b">No valid pullback setups at this close. Stay flat and wait for the next completed daily candle.</td></tr>';

  const scanRows = state.pairs.map((pair) => `
    <tr>
      <td style="padding:8px 10px 8px 0;border-bottom:1px solid #ece8de;font-size:12px;font-weight:700;color:#122019">${esc(pair.pair)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ece8de;font-size:12px;color:#34453b">${esc(pair.trendLabel)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ece8de;font-size:12px;color:#34453b;font-family:monospace">${esc(priceText(pair, pair.price))}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ece8de;font-size:12px;color:${pair.changePct >= 0 ? '#157a56' : '#be4c3a'};font-family:monospace">${esc(signedPct(pair.changePct))}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ece8de;font-size:12px;color:#34453b;font-family:monospace">${pair.rsi14.toFixed(1)}</td>
      <td style="padding:8px 0 8px 10px;border-bottom:1px solid #ece8de;font-size:12px;color:#34453b;text-align:right;font-family:monospace">${!pair.setup && pair.trend !== 'mixed' ? esc(priceText(pair, pair.triggerLevel)) : '—'}</td>
      <td style="padding:8px 0 8px 10px;border-bottom:1px solid #ece8de;font-size:12px;color:#34453b;text-align:right;font-weight:700">${pair.setup ? esc(pair.signalLabel) : '—'}</td>
    </tr>`).join('');

  return `<!doctype html><html><body style="margin:0;padding:0;background:#f2efe7;font-family:Arial,Helvetica,sans-serif;color:#122019">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#f2efe7;padding:24px 12px"><tr><td align="center">
    <table role="presentation" cellpadding="0" cellspacing="0" width="620" style="width:100%;max-width:620px;background:#f7f4ed;border-radius:20px;overflow:hidden">
      <tr><td style="padding:26px 28px;background:#0d1e17;color:#f4f1e8">
        <div style="font-size:11px;letter-spacing:.16em;color:#c9f26b;font-weight:700">KESTREL FX · DAILY SIGNALS</div>
        <h1 style="margin:10px 0 0;font-size:25px;line-height:1.2;color:#f4f1e8">${esc(state.summary.headline)}</h1>
        <p style="margin:9px 0 0;font-size:13px;line-height:1.6;color:rgba(244,241,232,.72)">${esc(state.summary.copy)}</p>
        <p style="margin:10px 0 0;font-size:11px;color:rgba(244,241,232,.5)">Analysis close: ${esc(state.asOfLabel)} · Next daily run: ${CLOSE_HOUR_UTC}:${String(CLOSE_MINUTE_UTC).padStart(2, '0')} UTC</p>
      </td></tr>
      <tr><td style="padding:22px 28px 8px">
        <div style="font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#69756c;font-weight:700;margin-bottom:10px">Trade tickets for the next session</div>
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${setupCards}</table>
      </td></tr>
      <tr><td style="padding:16px 28px 6px">
        <div style="font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#69756c;font-weight:700;margin-bottom:8px">Market scan</div>
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
          <tr><th align="left" style="padding:0 10px 6px 0;font-size:9px;letter-spacing:.1em;color:#69756c">PAIR</th><th align="left" style="padding:0 10px 6px;font-size:9px;letter-spacing:.1em;color:#69756c">TREND</th><th align="left" style="padding:0 10px 6px;font-size:9px;letter-spacing:.1em;color:#69756c">CLOSE</th><th align="left" style="padding:0 10px 6px;font-size:9px;letter-spacing:.1em;color:#69756c">DAY</th><th align="left" style="padding:0 10px 6px;font-size:9px;letter-spacing:.1em;color:#69756c">RSI</th><th align="right" style="padding:0 0 6px 10px;font-size:9px;letter-spacing:.1em;color:#69756c">WATCH</th><th align="right" style="padding:0 0 6px 10px;font-size:9px;letter-spacing:.1em;color:#69756c">SIGNAL</th></tr>
          ${scanRows}
        </table>
      </td></tr>
      <tr><td style="padding:16px 28px 22px">
        <div style="padding:15px 16px;border-radius:14px;background:#0d1e17;color:#f4f1e8">
          <div style="font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#c9f26b;font-weight:700">Backtest snapshot · ${esc(bt.periodLabel)}</div>
          <div style="margin-top:8px;font-size:13px;line-height:1.7;color:rgba(244,241,232,.82)">Total return <strong style="color:#fff">${esc(signedPct(bt.totalReturnPct))}</strong> · Annual <strong style="color:#fff">${esc(signedPct(bt.cagrPct))}</strong> · Max drawdown <strong style="color:#fff">${bt.maxDrawdownPct.toFixed(2)}%</strong> · Profit factor <strong style="color:#fff">${bt.profitFactor === null ? '—' : bt.profitFactor.toFixed(2)}</strong> · Win rate <strong style="color:#fff">${bt.winRate === null ? '—' : bt.winRate.toFixed(1) + '%'}</strong> · ${bt.trades} trades</div>
          <div style="margin-top:8px;font-size:11px;line-height:1.6;color:rgba(244,241,232,.5)">Hypothetical: next-open fills, 1 pip spread, 1% risk per trade, max 4 positions, 2 × ATR trailing stop.</div>
        </div>
      </td></tr>
      <tr><td style="padding:0 28px 26px;font-size:10.5px;line-height:1.6;color:#69756c">This is not financial advice. Forex trading carries substantial risk, and past results do not guarantee future returns. Kestrel FX only sends research signals; it does not place orders.</td></tr>
    </table>
  </td></tr></table></body></html>`;
}

