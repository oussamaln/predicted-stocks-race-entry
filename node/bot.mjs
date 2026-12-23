// Live US equities trading bot for predicted-stocks-race-01 (Node 22+, stdlib only).
// Uses Finnhub free API for market prices, trades SPY/QQQ/AAPL/NVDA with EMA momentum strategy.
// Tags every order with client_order_id "mf1.<commit8>.<n>" for repo-to-tape attribution.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';
const FINNHUB_BASE = 'https://finnhub.io/api/v1';

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchFinnhubPrices(symbols, apiKey) {
  const prices = new Map();
  for (const symbol of symbols) {
    try {
      const res = await fetch(`${FINNHUB_BASE}/quote?symbol=${symbol}&token=${apiKey}`);
      if (!res.ok) throw new Error(`Finnhub HTTP ${res.status}`);
      const data = await res.json();
      if (data.c && data.c > 0) prices.set(symbol, data.c);
    } catch (e) {
      console.warn(`[${new Date().toISOString()}] Finnhub fetch failed for ${symbol}: ${e.message}`);
    }
  }
  return prices;
}

/** EMA-based momentum signal with conservative risk for MPPM(gamma=10). */
function computeSignal(history) {
  if (history.length < 20) return 0;
  const ema = (arr, period) => {
    const k = 2 / (period + 1);
    let emaVal = arr[0];
    for (let i = 1; i < arr.length; i++) {
      emaVal = arr[i] * k + emaVal * (1 - k);
    }
    return emaVal;
  };
  const prices = history.map(p => p.price);
  const fastEMA = ema(prices, 8);
  const slowEMA = ema(prices, 20);
  const diff = (fastEMA - slowEMA) / slowEMA;
  
  // Conservative thresholds for gamma=10 MPPM
  if (diff > 0.006) return 1;
  if (diff < -0.006) return -1;
  return 0;
}

async function step(state) {
  const [account, posList, fhPrices] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
    fetchFinnhubPrices(state.symbols, state.finnhubKey),
  ]);
  
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      { qty: Number(p.qty ?? 0), markPrice: p.mark_price != null ? Number(p.mark_price) : null },
    ]),
  );

  for (const symbol of state.symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, markPrice: null };
    const price = fhPrices.get(symbol);
    
    if (!price) {
      console.warn(`[${new Date().toISOString()}] no price for ${symbol} from Finnhub`);
      continue;
    }

    const hist = state.history.get(symbol) ?? [];
    hist.push({ price, time: Date.now() });
    if (hist.length > 50) hist.shift();
    state.history.set(symbol, hist);

    const signal = computeSignal(hist);
    const currentValue = pos.qty * price;
    const targetNotional = signal > 0 ? equity * state.maxPosFrac : 0;
    const deltaNotional = targetNotional - currentValue;
    
    // Minimum trade threshold: 1% of equity
    if (Math.abs(deltaNotional) < equity * 0.01) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    
    if (deltaNotional > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty = Math.min(pos.qty, Math.abs(deltaNotional) / price);
      if (!(sellQty > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty.toFixed(6),
        time_in_force: TIME_IN_FORCE,
      };
    }

    try {
      const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      const orderStatus = accepted.order?.status ?? 'accepted';
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
      console.log(`[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
    } catch (e) {
      console.error(`[${new Date().toISOString()}] order failed ${clientOrderId}: ${e.message}`);
    }
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const finnhubKey = requiredEnv(['FINNHUB_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? 'SPY,QQQ,AAPL,NVDA')
    .split(',').map(s => s.trim()).filter(Boolean);
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '120'));
  const maxPosFrac = Math.min(0.2, Math.max(0.05, Number(process.env.MAX_POSITION_FRAC ?? '0.1')));
  const runOnce = process.env.ONCE === '1';

  const state = { baseUrl, apiKey, finnhubKey, commit8, symbols, maxPosFrac, seq: 0, history: new Map() };
  console.log(`Starting predicted-stocks-race-01 bot: symbols=${symbols.join(',')}, commit8=${commit8}, maxPosFrac=${maxPosFrac}, poll=${pollSec}s`);

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise(r => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => { console.error(err.message); process.exit(1); });
}