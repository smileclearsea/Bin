const https = require('https');

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch (e) { reject(new Error(`HTTP ${res.statusCode} | ${raw.slice(0,200)}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

function calcScore(funding, chg, vol) {
  let longScore = 0, shortScore = 0;
  if (funding < 0) longScore  += Math.min(40, Math.abs(funding) * 1000);
  if (funding > 0) shortScore += Math.min(40, Math.abs(funding) * 1000);
  if (chg > 0) longScore  += Math.min(35, chg * 3.5);
  if (chg < 0) shortScore += Math.min(35, Math.abs(chg) * 3.5);
  const vs = Math.min(25, Math.log10(vol + 1) * 2.5);
  longScore  += vs * (chg > 0 ? 1 : 0.3);
  shortScore += vs * (chg < 0 ? 1 : 0.3);
  longScore  = Math.min(100, Math.round(longScore));
  shortScore = Math.min(100, Math.round(shortScore));
  let signal = 'neutral';
  if (longScore > shortScore && longScore >= 40) signal = 'long';
  else if (shortScore > longScore && shortScore >= 40) signal = 'short';
  return { longScore, shortScore, signal, score: Math.max(longScore, shortScore) };
}

async function fetchBybit() {
  // Try backup domain first (bytick.com), fallback to bybit.com
  const urls = [
    'https://api.bytick.com/v5/market/tickers?category=linear',
    'https://api.bybit.com/v5/market/tickers?category=linear',
  ];
  let lastErr;
  for (const url of urls) {
    try {
      const r = await get(url);
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      if (r.body.retCode !== 0) throw new Error(`retCode ${r.body.retCode}: ${r.body.retMsg}`);
      const list = r.body.result && r.body.result.list ? r.body.result.list : [];
      return list
        .filter(t => t && t.symbol && t.symbol.endsWith('USDT') && parseFloat(t.lastPrice) > 0)
        .map(t => {
          const funding = parseFloat(t.fundingRate || '0') * 100;
          const chg     = parseFloat(t.price24hPcnt || '0') * 100;
          const vol     = parseFloat(t.turnover24h || '0');
          const price   = parseFloat(t.lastPrice || '0');
          return { sym: t.symbol, price, chg, vol, funding, exchange: 'Bybit', ...calcScore(funding, chg, vol) };
        });
    } catch(e) { lastErr = e; }
  }
  throw new Error('Bybit: ' + lastErr.message);
}

async function fetchOKX() {
  const [tickRes, fundRes] = await Promise.all([
    get('https://www.okx.com/api/v5/market/tickers?instType=SWAP'),
    get('https://www.okx.com/api/v5/public/funding-rate-summary?instType=SWAP'),
  ]);
  if (tickRes.status !== 200) throw new Error(`OKX ticker HTTP ${tickRes.status}`);

  const fundMap = {};
  if (fundRes.status === 200 && Array.isArray(fundRes.body.data)) {
    fundRes.body.data.forEach(f => {
      if (f.instId) fundMap[f.instId] = parseFloat(f.fundingRate || '0') * 100;
    });
  }

  return (tickRes.body.data || [])
    .filter(t => t && t.instId && t.instId.endsWith('USDT-SWAP') && parseFloat(t.last) > 0)
    .map(t => {
      const sym     = t.instId.replace('-USDT-SWAP', 'USDT');
      const funding = fundMap[t.instId] ?? 0;
      const price   = parseFloat(t.last || '0');
      const open24h = parseFloat(t.open24h || '0');
      const chg     = open24h > 0 ? ((price - open24h) / open24h) * 100 : 0;
      const vol     = parseFloat(t.volCcy24h || '0') * price;
      return { sym, price, chg, vol, funding, exchange: 'OKX', ...calcScore(funding, chg, vol) };
    });
}

exports.handler = async function(event) {
  const exParam = (event.queryStringParameters || {}).ex || 'all';
  try {
    const results = [], errors = [];
    const tasks = [];
    if (exParam === 'bybit' || exParam === 'all') tasks.push(fetchBybit().then(d => results.push(...d)).catch(e => errors.push(e.message)));
    if (exParam === 'okx'   || exParam === 'all') tasks.push(fetchOKX().then(d => results.push(...d)).catch(e => errors.push(e.message)));
    await Promise.all(tasks);
    if (results.length === 0) throw new Error(errors.join(' | ') || 'No data');
    results.sort((a, b) => b.score - a.score);
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=60' },
      body: JSON.stringify({ ok: true, data: results, errors, ts: Date.now() }),
    };
  } catch (e) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ ok: false, error: e.message }),
    };
  }
};
