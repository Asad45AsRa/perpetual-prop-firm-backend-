/*
 * Hyperliquid connection speed test (diagnostic only, no trading, no keys).
 * Run from the backend folder:   node scripts/hl-latency-test.js [COIN] [SECONDS]
 * Example:                       node scripts/hl-latency-test.js BTC 20
 *
 * It measures, for the SAME connection your backend uses:
 *   1. How many messages per second each websocket channel delivers (l2Book, bbo, activeAssetCtx, trades)
 *   2. The delivery delay of every message (your clock minus the exchange timestamp)
 *   3. The round trip time of the REST l2Book call
 */
const WebSocket = require('ws');

const coin = (process.argv[2] || 'BTC').toUpperCase();
const seconds = Number(process.argv[3] || 20);
const WS_URL = process.env.HYPERLIQUID_WS_URL || 'wss://api.hyperliquid.xyz/ws';
const REST_URL = process.env.HYPERLIQUID_REST_URL || 'https://api.hyperliquid.xyz';

const stats = {};
const add = (channel, delayMs) => {
  const s = (stats[channel] ||= { count: 0, delays: [] });
  s.count++;
  if (typeof delayMs === 'number') s.delays.push(delayMs);
};
const pct = (arr, p) => {
  if (arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

async function restTest() {
  const times = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${REST_URL}/info`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'l2Book', coin }) });
      await res.json();
      times.push(Date.now() - t0);
    } catch (err) {
      times.push(-1);
    }
  }
  return times;
}

console.log(`Testing ${coin} for ${seconds}s against ${WS_URL} ...`);
const ws = new WebSocket(WS_URL, { perMessageDeflate: false });
const openedAt = Date.now();

ws.on('open', () => {
  console.log(`websocket opened after ${Date.now() - openedAt} ms`);
  for (const type of ['l2Book', 'bbo', 'activeAssetCtx', 'trades']) ws.send(JSON.stringify({ method: 'subscribe', subscription: { type, coin } }));
  restTest().then((times) => console.log('REST l2Book round trips (ms, -1 = failed):', times.join(', ')));
});

ws.on('message', (raw) => {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return;
  }
  const now = Date.now();
  if (msg.channel === 'l2Book') add('l2Book', now - msg.data.time);
  else if (msg.channel === 'bbo') add('bbo', now - msg.data.time);
  else if (msg.channel === 'trades') add('trades', now - Math.max(...msg.data.map((t) => t.time)));
  else if (msg.channel === 'activeAssetCtx') add('activeAssetCtx');
  else if (msg.channel === 'error') console.log('error from Hyperliquid:', msg.data);
});

ws.on('error', (err) => console.log('websocket error:', err.message));

setTimeout(() => {
  console.log('\n=== RESULT ===');
  for (const channel of ['l2Book', 'bbo', 'activeAssetCtx', 'trades']) {
    const s = stats[channel];
    if (!s) {
      console.log(`${channel.padEnd(15)} NO MESSAGES RECEIVED`);
      continue;
    }
    const perSec = (s.count / seconds).toFixed(2);
    const d = s.delays;
    const delayText = d.length ? `delay ms  median ${pct(d, 50)}  p95 ${pct(d, 95)}  max ${Math.max(...d)}` : '';
    console.log(`${channel.padEnd(15)} ${String(s.count).padStart(5)} msgs  ${perSec}/s   ${delayText}`);
  }
  console.log('\nHow to read it: l2Book / bbo should deliver several messages per second with a median delay of a few hundred ms.');
  console.log('A very low message rate or a delay of seconds means the network path to Hyperliquid is the bottleneck, not the backend code.');
  ws.close();
  setTimeout(() => process.exit(0), 300);
}, seconds * 1000 + 3000);