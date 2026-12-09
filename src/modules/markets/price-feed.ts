import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { bboEnabled, delayedMarkMs, env, markReceiptMaxTransportMs, markReceiptTimePolicyApproved, markReferenceToleranceBps, staleBookMs, staleMarkMs } from '../../config/env';
import { logger } from '../../config/logger';
import { Decimal } from '../../utils/decimal';
import type { BookLevel, BookSnapshot } from '../trading/engine/orderbook';
import { bestAsk, bestBid, midPrice } from '../trading/engine/orderbook';
import { absoluteSourceAgeMs, bookAgesOf, currentFeedClock, currentFeedLimits, validateSourceTime, type FreshnessStream, type RejectionReason } from './feed-freshness';
import {
  fetchL2Book,
  fetchMetaAndAssetCtxs,
  type CandleInterval,
  type HlAssetCtx,
  type HlBboLevel,
  type HlCandle,
  type HlL2Book,
  type HlLevel,
  type HlTrade,
} from './hyperliquid.client';

// =====================================================================
// Live market data from Hyperliquid, kept in memory.
//   * l2Book          -> order book (bids / asks with depth), used for execution
//   * activeAssetCtx  -> mark price, oracle price, funding rate, used for PnL and funding
//                        (also 24h volume, open interest and previous day price for the terminal market bar)
//   * trades          -> public trade tape shown in the terminal (last TRADE_BUFFER_SIZE trades per symbol)
//   * candle          -> live candle updates, subscribed ON DEMAND per (symbol, interval) with reference counting
// Both streams are monitored SEPARATELY: a fresh mark with a stale book (or the other way round)
// still blocks trading, because neither a fill price nor the account risk can be trusted.
// A REST snapshot is loaded on startup and after every reconnect. A watchdog reconnects a socket
// that went silent without closing, and re-subscribes a single symbol whose stream stalled while the socket stayed alive.
//
// Latency design (the "price is 2 seconds behind Hyperliquid" fix):
//   * "bbo" channel: the top of the book is pushed on every block, much faster than the l2Book snapshots. Every bbo update patches
//     the top of the stored L2 snapshot, so the best bid / ask / mid are as fresh as the exchange.
//   * Source-time freshness (TR-01 / TR-02): every event is validated against its ABSOLUTE exchange time (feed-freshness.ts) before it may
//     update a trusted quote: missing, future and expired timestamps are rejected and the market becomes UNVERIFIED until a complete
//     valid reference set (L2 + bbo + mark) arrives. The relative delivery lag (fastest recent delivery) stays as an extra diagnostic.
//   * REST fallback marks are aged from the moment the request was SENT, never from the response time.
//   * Nagle's algorithm and per message compression are switched off on the socket.
//
// Events: "book" (BookSnapshot), "mark" (MarkInfo), "price" (PriceTick, after every update),
//         "trades" (symbol, TradeTick[]), "candle" (CandleTick).
// =====================================================================

export interface MarkInfo {
  symbol: string;
  mark: Decimal;
  oracle: Decimal;
  // Current hourly funding rate estimate published by Hyperliquid
  funding: Decimal | null;
  // Terminal statistics from the same activeAssetCtx message (null when Hyperliquid did not send them)
  prevDayPx: Decimal | null;
  // 24h traded notional in USD
  dayNtlVlm: Decimal | null;
  // Open interest in base asset units (multiply by mark for USD)
  openInterest: Decimal | null;
  premium: Decimal | null;
  // Local time the value is aged from. For a REST fallback value this is the time the request was SENT (conservative).
  receivedAt: number;
  // Where the value came from. Hyperliquid sends no source timestamp with the mark, so the origin is kept as evidence (B01).
  source: 'WS' | 'REST';
  // TR-01: Hyperliquid sends no source timestamp with the mark, so this is null. It is NEVER invented from the receive time.
  sourceTime?: number | null;
  // SOURCE_TIME = verified exchange time. RECEIPT_POLICY = aged from receipt under the owner-approved policy (MARK_RECEIPT_TIME_POLICY_APPROVED).
  // UNVERIFIED = no approved policy: the mark is never fresh.
  timeBasis?: 'SOURCE_TIME' | 'RECEIPT_POLICY' | 'UNVERIFIED';
}

// One public trade, normalised. side is the side of the AGGRESSOR (taker).
export interface TradeTick {
  symbol: string;
  price: Decimal;
  size: Decimal;
  side: 'BUY' | 'SELL';
  // Exchange timestamp in milliseconds
  time: number;
  tid: string;
}

// One candle, normalised (all numbers kept as Decimal until the JSON boundary).
export interface CandleTick {
  symbol: string;
  interval: CandleInterval;
  // Open time and close time in milliseconds
  openTime: number;
  closeTime: number;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: Decimal;
  trades: number;
}

// Compact "latest price" view used by routes, the WebSocket push and the risk engine.
export interface PriceTick {
  symbol: string;
  // Mid of the best bid and ask
  mid: Decimal;
  bid: Decimal | null;
  ask: Decimal | null;
  mark: Decimal | null;
  oracle: Decimal | null;
  funding: Decimal | null;
  // Price and exchange time (ms) of the newest public trade (null until the first trade arrived)
  last: Decimal | null;
  lastAt: number | null;
  // Unix ms of the last book update (kept as "ts" for older callers)
  ts: number;
}

export interface TrackedMarket {
  symbol: string;
  // Exact Hyperliquid coin key (HIP-3 prefixes are kept)
  coin: string;
}

const PING_INTERVAL_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 5_000;
// The REST fallback (weight 20 per call, the Hyperliquid limit is 1200 per minute) runs at most this often ...
const CTX_POLL_INTERVAL_MS = env.CTX_POLL_INTERVAL_MS;
// ... and only when the websocket mark is this old
const CTX_POLL_WHEN_OLDER_THAN_MS = env.CTX_POLL_WHEN_OLDER_THAN_MS;
// A single symbol is re-subscribed at most this often
const RESUBSCRIBE_MIN_GAP_MS = 30_000;
// After a (re)connect the streams get this long to deliver their first messages before a stall is declared
const STALL_GRACE_MS = 15_000;
// Number of delivery-delay samples kept per stream to find the fastest recent delivery
const LAG_WINDOW_SIZE = 200;
// This many future-looking messages in a row mean the delivery delay really changed: the window is reset instead of rejecting forever
const FUTURE_RESET_AFTER = 3;
// Public trades kept in memory per symbol (newest last)
const TRADE_BUFFER_SIZE = 200;
// Liquidity guard input (spec): visible depth within 1 percent of the mark, sampled over a 30 second window
const DEPTH_BAND_PCT = new Decimal('0.01');
const DEPTH_WINDOW_MS = 30_000;
const DEPTH_SAMPLE_MIN_GAP_MS = 250;
// How long a requestDepth() call keeps a symbol at the front of the depth refresh queue
const DEPTH_INTEREST_TTL_MS = 30_000;

// Delayed = mark older than DELAYED_MARK_MS, Paused = book or mark older than the hard limit
export type FeedStatus = 'LIVE' | 'DELAYED' | 'PAUSED';

interface DepthSample {
  at: number;
  // Notional (USD) of the levels within 1 percent of the mark: asks are what a BUY consumes, bids what a SELL consumes
  asks: Decimal;
  bids: Decimal;
}

const median = (values: Decimal[]): Decimal => {
  const sorted = [...values].sort((a, b) => a.cmp(b));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : sorted[mid - 1].plus(sorted[mid]).div(2);
};

// Tracks how long the messages of ONE stream take from the exchange timestamp to our receive time.
// The fastest recent delivery is the baseline. A later message is "lagging" by (its delay - baseline), so a queued or slow message is aged
// correctly even though the local clock and the exchange clock are not synchronised (the clock offset cancels out in the difference).
// A message whose delay is far BELOW the baseline carries a timestamp from the future and is rejected.
export class LagTracker {
  private samples: number[] = [];
  private consecutiveFuture = 0;

  constructor(
    private readonly size = LAG_WINDOW_SIZE,
    private readonly futureToleranceMs = env.FEED_FUTURE_TOLERANCE_MS,
  ) {}

  baseline(): number | null {
    if (this.samples.length === 0) return null;
    let min = this.samples[0];
    for (const v of this.samples) if (v < min) min = v;
    return min;
  }

  // accepted = false: the source timestamp is ahead of what the stream normally delivers (future timestamp)
  observe(receivedAt: number, sourceTime: number): { accepted: boolean; lagMs: number } {
    const delay = receivedAt - sourceTime;
    const base = this.baseline();
    if (base != null && this.samples.length >= 5 && delay < base - this.futureToleranceMs) {
      this.consecutiveFuture++;
      if (this.consecutiveFuture < FUTURE_RESET_AFTER) return { accepted: false, lagMs: 0 };
      // The new delay is stable: the connection really got faster (or the clock was corrected), start a new baseline
      this.samples = [];
    }
    this.consecutiveFuture = 0;
    this.samples.push(delay);
    if (this.samples.length > this.size) this.samples.shift();
    const newBase = this.baseline() ?? delay;
    return { accepted: true, lagMs: Math.max(0, delay - newBase) };
  }

  reset() {
    this.samples = [];
    this.consecutiveFuture = 0;
  }
}

// Applies the best bid / offer of the "bbo" channel to the top of an older L2 snapshot (pure, no side effects).
// Bids above the new best bid and asks below the new best ask no longer exist, the bbo level itself replaces the level at its price.
// Returns null when the result would be crossed or empty (the patch is then not applied).
export function applyBboToLevels(
  bids: BookLevel[],
  asks: BookLevel[],
  bboBid: BookLevel | null,
  bboAsk: BookLevel | null,
): { bids: BookLevel[]; asks: BookLevel[] } | null {
  const nextBids = bboBid ? [bboBid, ...bids.filter((l) => l.price.lt(bboBid.price))] : bids;
  const nextAsks = bboAsk ? [bboAsk, ...asks.filter((l) => l.price.gt(bboAsk.price))] : asks;
  if (nextBids.length === 0 || nextAsks.length === 0) return null;
  if (nextBids[0].price.gte(nextAsks[0].price)) return null;
  return { bids: nextBids, asks: nextAsks };
}

// Liquidity guard input (B02): visible notional of each side that lies INSIDE the band [mark x (1 - 1%), mark x (1 + 1%)].
// Both bounds are applied to both sides. Needs a verified mark: there is no fallback to the book mid.
export function depthWithinBand(book: Pick<BookSnapshot, 'bids' | 'asks'>, mark: Decimal): { bids: Decimal; asks: Decimal } {
  const low = mark.mul(new Decimal(1).minus(DEPTH_BAND_PCT));
  const high = mark.mul(new Decimal(1).plus(DEPTH_BAND_PCT));
  const notionalWithin = (levels: BookLevel[]) =>
    levels.filter((l) => l.price.gte(low) && l.price.lte(high)).reduce((sum, l) => sum.plus(l.price.mul(l.size)), new Decimal(0));
  return { bids: notionalWithin(book.bids), asks: notionalWithin(book.asks) };
}

// Level of the "bbo" channel to a normalised book level (null when empty or invalid).
function parseBboLevel(raw: HlBboLevel | null | undefined): BookLevel | null {
  if (!raw) return null;
  try {
    const price = new Decimal(raw.px);
    const size = new Decimal(raw.sz);
    return price.gt(0) && size.gt(0) ? { price, size } : null;
  } catch {
    return null;
  }
}

// The value the public "price" field carries (PRICE_DISPLAY_SOURCE). The trading engine never uses this, only the display does.
export function displayPriceOf(tick: Pick<PriceTick, 'mid' | 'mark' | 'last'>): Decimal {
  if (env.PRICE_DISPLAY_SOURCE === 'last') return tick.last ?? tick.mid;
  if (env.PRICE_DISPLAY_SOURCE === 'mark') return tick.mark ?? tick.mid;
  return tick.mid;
}

// Optional numeric field of a Hyperliquid context: missing, empty or invalid values become null.
function optionalDecimal(value: string | null | undefined): Decimal | null {
  if (value == null || value === '') return null;
  try {
    const d = new Decimal(value);
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

// Converts raw Hyperliquid levels into sorted, validated levels. Bad rows are skipped.
function parseLevels(raw: HlLevel[] | undefined, side: 'BID' | 'ASK'): BookLevel[] {
  const levels: BookLevel[] = [];
  for (const row of raw ?? []) {
    try {
      const price = new Decimal(row.px);
      const size = new Decimal(row.sz);
      if (price.gt(0) && size.gt(0)) levels.push({ price, size });
    } catch {
      // ignore a malformed level
    }
  }
  // Hyperliquid already sends best-first, sorting again makes the result independent of that
  levels.sort((a, b) => (side === 'BID' ? b.price.comparedTo(a.price) : a.price.comparedTo(b.price)));
  return levels;
}

class PriceFeed extends EventEmitter {
  private ws: WebSocket | null = null;
  private books = new Map<string, BookSnapshot>();
  private depthSamples = new Map<string, DepthSample[]>();
  private marks = new Map<string, MarkInfo>();
  // symbol -> Hyperliquid coin key
  private tracked = new Map<string, string>();
  private coinToSymbol = new Map<string, string>();
  // symbol -> last trades (oldest first)
  private trades = new Map<string, TradeTick[]>();
  // "SYMBOL|interval" -> live candle subscription with the number of interested consumers
  private candleSubs = new Map<string, { symbol: string; coin: string; interval: CandleInterval; refs: number }>();
  // "SYMBOL|interval" -> newest candle received from the stream
  private latestCandles = new Map<string, CandleTick>();
  // Delivery delay trackers: "SYMBOL|l2" and "SYMBOL|bbo"
  private lagTrackers = new Map<string, LagTracker>();
  // Newest best bid / offer per symbol, re-applied on top of an L2 snapshot that is older than it
  private lastBbo = new Map<string, { bid: BookLevel | null; ask: BookLevel | null; time: number; receivedAt: number; lagMs: number }>();
  private lastResubscribeAt = new Map<string, number>();
  private resubscribes = 0;
  // Diagnostics per symbol: L2 messages received from the socket / refused as out of order / depth refreshes done through REST
  private l2Stats = new Map<string, { received: number; dropped: number; restRefreshes: number }>();
  private depthRefreshing = new Set<string>();
  // Symbols that a client (websocket book channel) or the order matcher (working orders) currently looks at: symbol -> last request time.
  // Their depth is refreshed first when it ages (the refresh rules and the 10 per second cap themselves are unchanged).
  private depthInterest = new Map<string, number>();
  // Time the current socket opened (stall checks wait for a grace period after it)
  private connectedAt = 0;
  private rejectedFuture = 0;
  // TR-02: per symbol verification state. A failed validation pauses the market (UNVERIFIED) until a complete valid reference set
  // (L2 + bbo + mark) arrived AFTER the failure.
  private verification = new Map<string, { reason: string; since: number; awaiting: Set<FreshnessStream> }>();
  // Rejection evidence: counters per reason and the last rejected event per symbol
  private rejectionCounts = new Map<string, number>();
  private lastRejection = new Map<string, { stream: FreshnessStream; reason: RejectionReason; sourceTime: number | null; receivedAt: number }>();

  private pingTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private ctxPollTimer: NodeJS.Timeout | null = null;
  private stallTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private reconnects = 0;
  private stopped = true;
  private lastMessageAt = 0;
  private seq = 0;
  private droppedOutOfOrder = 0;

  // ------------------------------ lifecycle ------------------------------

  start(markets: Array<string | TrackedMarket>) {
    markets.forEach((m) => this.addTracked(m));
    this.stopped = false;
    this.connect();
    this.watchdogTimer = setInterval(() => this.watchdog(), WATCHDOG_INTERVAL_MS);
    this.ctxPollTimer = setInterval(() => void this.pollContexts(), CTX_POLL_INTERVAL_MS);
    // Per symbol stall check: one silent stream must not wait for the global socket watchdog
    this.stallTimer = setInterval(() => {
      this.refreshAgingDepth();
      this.resubscribeStalled();
    }, 1_000);
  }

  stop() {
    this.stopped = true;
    [this.pingTimer, this.watchdogTimer, this.ctxPollTimer, this.stallTimer].forEach((t) => t && clearInterval(t));
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.pingTimer = this.watchdogTimer = this.ctxPollTimer = this.stallTimer = this.reconnectTimer = null;
    this.ws?.removeAllListeners();
    this.ws?.terminate();
    this.ws = null;
  }

  // Start tracking a market that an admin just enabled.
  track(symbol: string, coin: string = symbol) {
    if (this.tracked.has(symbol)) return;
    this.addTracked({ symbol, coin });
    this.subscribe(coin);
    void this.loadSnapshot([{ symbol, coin }]);
  }

  untrack(symbol: string) {
    const coin = this.tracked.get(symbol);
    if (!coin) return;
    this.send({ method: 'unsubscribe', subscription: { type: 'l2Book', coin } });
    this.send({ method: 'unsubscribe', subscription: { type: 'activeAssetCtx', coin } });
    this.send({ method: 'unsubscribe', subscription: { type: 'trades', coin } });
    if (bboEnabled) this.send({ method: 'unsubscribe', subscription: { type: 'bbo', coin } });
    for (const [key, sub] of [...this.candleSubs]) {
      if (sub.symbol !== symbol) continue;
      this.send({ method: 'unsubscribe', subscription: { type: 'candle', coin, interval: sub.interval } });
      this.candleSubs.delete(key);
      this.latestCandles.delete(key);
    }
    this.tracked.delete(symbol);
    this.coinToSymbol.delete(coin);
    // A market that is no longer tracked must not keep a price that can look fresh
    this.books.delete(symbol);
    this.marks.delete(symbol);
    this.trades.delete(symbol);
    this.depthSamples.delete(symbol);
    this.lastBbo.delete(symbol);
    this.lagTrackers.delete(`${symbol}|l2`);
    this.lagTrackers.delete(`${symbol}|bbo`);
    this.lastResubscribeAt.delete(symbol);
    this.verification.delete(symbol);
    this.lastRejection.delete(symbol);
    this.depthInterest.delete(symbol);
  }

  // Live candles on demand. Every call must be paired with one unsubscribeCandle call.
  // The Hyperliquid subscription exists while at least one consumer needs it.
  subscribeCandle(symbol: string, interval: CandleInterval): boolean {
    const coin = this.tracked.get(symbol);
    if (!coin) return false;
    const key = `${symbol}|${interval}`;
    const existing = this.candleSubs.get(key);
    if (existing) {
      existing.refs++;
      return true;
    }
    this.candleSubs.set(key, { symbol, coin, interval, refs: 1 });
    this.send({ method: 'subscribe', subscription: { type: 'candle', coin, interval } });
    return true;
  }

  unsubscribeCandle(symbol: string, interval: CandleInterval) {
    const key = `${symbol}|${interval}`;
    const sub = this.candleSubs.get(key);
    if (!sub) return;
    sub.refs--;
    if (sub.refs > 0) return;
    this.send({ method: 'unsubscribe', subscription: { type: 'candle', coin: sub.coin, interval } });
    this.candleSubs.delete(key);
    this.latestCandles.delete(key);
  }

  // ------------------------------- readers -------------------------------

  getBook(symbol: string): BookSnapshot | undefined {
    return this.books.get(symbol);
  }

  getMark(symbol: string): MarkInfo | undefined {
    return this.marks.get(symbol);
  }

  // Newest trades first, at most "limit" rows.
  getTrades(symbol: string, limit = 50): TradeTick[] {
    const list = this.trades.get(symbol) ?? [];
    return list.slice(-limit).reverse();
  }

  getLatestCandle(symbol: string, interval: CandleInterval): CandleTick | undefined {
    return this.latestCandles.get(`${symbol}|${interval}`);
  }

  // Symbol and exact Hyperliquid coin key for a tracked symbol (used by the REST candle loader).
  getCoin(symbol: string): string | undefined {
    return this.tracked.get(symbol);
  }

  // Age (ms) of the top of the book and of the L2 depth (TR-01). Each is the CONSERVATIVE absolute age measured from the exchange (source)
  // time, never smaller than the receive age plus the relative delivery lag. Infinity = no verified source time = never fresh.
  bookAgesMs(symbol: string, now = Date.now()): { top: number; depth: number; topLagMs?: number; depthLagMs?: number } | null {
    const book = this.books.get(symbol);
    if (!book) return null;
    return bookAgesOf(book, now, currentFeedClock());
  }

  // TR-02: true while the market waits for a complete valid reference set after a failed validation or a reconnect.
  isUnverified(symbol: string): boolean {
    return this.verification.has(symbol);
  }

  // The book is fresh when BOTH the top of the book (bbo) and the L2 depth are not older than STALE_BOOK_MS (spec: BBO / L2 <= 2 s).
  isBookFresh(symbol: string, now = Date.now()): boolean {
    const book = this.books.get(symbol);
    const ages = this.bookAgesMs(symbol, now);
    return !this.isUnverified(symbol) && !!book && !!ages && ages.top <= staleBookMs && ages.depth <= staleBookMs && !!bestBid(book) && !!bestAsk(book);
  }

  // TR-01: Mark / oracle freshness, evaluated at DECISION time (the age is never frozen at receipt).
  //  * SOURCE_TIME: the age is measured from the verified exchange timestamp (plus the clock uncertainty) and may not exceed STALE_MARK_MS.
  //  * RECEIPT_POLICY (only under the owner-approved exception): the age is measured from receipt, and the value is trusted only while the
  //    websocket connection is healthy and the value arrived after the latest (re)connect, and (when the owner approved a tolerance) while the
  //    mark stays consistent with the current book mid.
  //  * UNVERIFIED: never fresh. A source time is never invented from the receive time.
  isMarkFresh(symbol: string, now = Date.now()): boolean {
    const mark = this.marks.get(symbol);
    if (!mark || this.isUnverified(symbol) || mark.timeBasis === 'UNVERIFIED' || mark.timeBasis == null) return false;
    const clock = currentFeedClock();
    if (mark.timeBasis === 'SOURCE_TIME') {
      return mark.sourceTime != null && absoluteSourceAgeMs(now, mark.sourceTime, clock) <= staleMarkMs && now - mark.receivedAt <= staleMarkMs;
    }
    // RECEIPT_POLICY
    if (!markReceiptTimePolicyApproved) return false;
    if (now - mark.receivedAt + clock.uncertaintyMs > staleMarkMs) return false;
    // Healthy current connection and post-reconnect confirmation (only enforced once a socket has been opened at least once)
    if (mark.source === 'WS' && this.connectedAt > 0 && (this.ws?.readyState !== WebSocket.OPEN || mark.receivedAt < this.connectedAt)) return false;
    // Inconsistent reference detection against the live book (owner-approved tolerance only)
    if (markReferenceToleranceBps != null) {
      const book = this.books.get(symbol);
      const mid = book ? midPrice(book) : null;
      if (mid && mark.mark.gt(0) && mid.minus(mark.mark).abs().div(mark.mark).mul(10_000).gt(markReferenceToleranceBps)) return false;
    }
    return true;
  }

  // Trading is allowed only when BOTH the book and the mark price are fresh.
  isFresh(symbol: string, now = Date.now()): boolean {
    return this.isBookFresh(symbol, now) && this.isMarkFresh(symbol, now);
  }

  // Age of the newest mark price in milliseconds (null = no mark received yet).
  markAgeMs(symbol: string, now = Date.now()): number | null {
    const mark = this.marks.get(symbol);
    if (!mark) return null;
    // TR-01: with a verified source time the age is the absolute source age, otherwise the receipt age
    return mark.timeBasis === 'SOURCE_TIME' && mark.sourceTime != null ? absoluteSourceAgeMs(now, mark.sourceTime, currentFeedClock()) : now - mark.receivedAt;
  }

  // LIVE: healthy. DELAYED: mark older than DELAYED_MARK_MS (warning only). PAUSED: book or mark too old, trading is blocked.
  feedStatus(symbol: string, now = Date.now()): FeedStatus {
    if (!this.isFresh(symbol, now)) return 'PAUSED';
    const age = this.markAgeMs(symbol, now);
    return age != null && age >= delayedMarkMs ? 'DELAYED' : 'LIVE';
  }

  // Distance between the book mid and the mark price in percent (null when either is missing).
  divergencePct(symbol: string): Decimal | null {
    const book = this.books.get(symbol);
    const mark = this.marks.get(symbol);
    if (!book || !mark || mark.mark.lte(0)) return null;
    const mid = midPrice(book);
    return mid ? mid.minus(mark.mark).abs().div(mark.mark).mul(100) : null;
  }

  // Robust (median) visible depth of the relevant side over the last 30 seconds, in USD notional.
  // A BUY consumes asks, a SELL consumes bids. Returns null until at least one sample exists.
  robustDepthUsd(symbol: string, side: 'BUY' | 'SELL', now = Date.now()): Decimal | null {
    const samples = (this.depthSamples.get(symbol) ?? []).filter((s) => now - s.at <= DEPTH_WINDOW_MS);
    if (samples.length === 0) return null;
    return median(samples.map((s) => (side === 'BUY' ? s.asks : s.bids)));
  }

  getPrice(symbol: string): PriceTick | undefined {
    const book = this.books.get(symbol);
    if (!book) return undefined;
    const mid = midPrice(book);
    if (!mid) return undefined;
    const mark = this.marks.get(symbol);
    const trades = this.trades.get(symbol);
    const lastTrade = trades && trades.length > 0 ? trades[trades.length - 1] : null;
    return {
      symbol,
      mid,
      bid: bestBid(book),
      ask: bestAsk(book),
      mark: mark?.mark ?? null,
      oracle: mark?.oracle ?? null,
      funding: mark?.funding ?? null,
      last: lastTrade?.price ?? null,
      lastAt: lastTrade?.time ?? null,
      ts: book.receivedAt,
    };
  }

  allPrices(): PriceTick[] {
    return [...this.books.keys()].map((s) => this.getPrice(s)).filter((t): t is PriceTick => !!t);
  }

  trackedSymbols(): string[] {
    return [...this.tracked.keys()];
  }

  status(now = Date.now()) {
    return {
      connected: this.ws?.readyState === WebSocket.OPEN,
      tracked: [...this.tracked.keys()],
      lastMessageAgeMs: this.lastMessageAt ? now - this.lastMessageAt : null,
      reconnects: this.reconnects,
      droppedOutOfOrder: this.droppedOutOfOrder,
      rejectedFutureTimestamps: this.rejectedFuture,
      rejectionsByReason: Object.fromEntries(this.rejectionCounts),
      clock: currentFeedClock(),
      markTimeBasis: markReceiptTimePolicyApproved ? 'RECEIPT_POLICY' : 'UNVERIFIED',
      markReceiptPolicyApproved: markReceiptTimePolicyApproved,
      markUncertaintyMs: currentFeedClock().uncertaintyMs,
      symbolResubscribes: this.resubscribes,
      bboChannel: bboEnabled,
      candleSubscriptions: [...this.candleSubs.values()].map((c) => ({ symbol: c.symbol, interval: c.interval, consumers: c.refs })),
      limits: { staleBookMs, staleMarkMs, delayedMarkMs },
      symbols: [...this.tracked.keys()].map((symbol) => {
        const book = this.books.get(symbol);
        const mark = this.marks.get(symbol);
        return {
          symbol,
          bookAgeMs: book ? now - book.receivedAt : null,
          // Effective ages used for freshness (receive age + extra delivery delay)
          topOfBookAgeMs: this.bookAgesMs(symbol, now)?.top ?? null,
          l2DepthAgeMs: this.bookAgesMs(symbol, now)?.depth ?? null,
          markAgeMs: this.markAgeMs(symbol, now),
          markSource: mark?.source ?? null,
          markTimeBasis: mark?.timeBasis ?? null,
          markSourceTime: mark?.sourceTime ?? null,
          l2Messages: this.l2Stats.get(symbol) ?? { received: 0, dropped: 0, restRefreshes: 0 },
          bookFresh: this.isBookFresh(symbol, now),
          markFresh: this.isMarkFresh(symbol, now),
          verification: this.verification.has(symbol)
            ? { state: 'UNVERIFIED', reason: this.verification.get(symbol)!.reason, sinceMs: now - this.verification.get(symbol)!.since, awaiting: [...this.verification.get(symbol)!.awaiting] }
            : { state: 'VERIFIED' },
          lastRejection: this.lastRejection.get(symbol) ?? null,
          feedStatus: this.feedStatus(symbol, now),
          divergencePct: this.divergencePct(symbol)?.toFixed(4) ?? null,
          bufferedTrades: this.trades.get(symbol)?.length ?? 0,
        };
      }),
    };
  }

  // ------------------------------- ingestion -------------------------------
  // Public so tests (and recovery code) can feed data without a socket.

  private tracker(symbol: string, stream: 'l2' | 'bbo'): LagTracker {
    const key = `${symbol}|${stream}`;
    let t = this.lagTrackers.get(key);
    if (!t) {
      t = new LagTracker();
      this.lagTrackers.set(key, t);
    }
    return t;
  }

  // TR-02: a validation failure is recorded as evidence (counter, last event) and pauses the market until a complete valid reference set arrives.
  private rejectEvent(symbol: string, stream: FreshnessStream, reason: RejectionReason, sourceTime: number | null, now: number) {
    this.rejectionCounts.set(reason, (this.rejectionCounts.get(reason) ?? 0) + 1);
    if (reason === 'FUTURE_TIMESTAMP') this.rejectedFuture++;
    this.lastRejection.set(symbol, { stream, reason, sourceTime, receivedAt: now });
    logger.warn({ symbol, stream, reason, sourceTime, receivedAt: now }, 'Rejected market data event (source-time validation)');
    // An out-of-order replay does not damage the stored data, every other failure puts the market in UNVERIFIED
    if (reason === 'NON_MONOTONIC') return;
    this.markUnverified(symbol, `${stream}:${reason}`, now);
  }

  // Starts (or restarts) the wait for a complete valid reference set: L2, bbo (when enabled) and mark must each be accepted again.
  private markUnverified(symbol: string, reason: string, now: number) {
    const awaiting = new Set<FreshnessStream>(['L2', 'MARK']);
    if (bboEnabled) awaiting.add('BBO');
    this.verification.set(symbol, { reason, since: now, awaiting });
  }

  // A valid event of one stream arrived. The market resumes when every stream it waited for was accepted after the failure.
  private confirmStream(symbol: string, stream: FreshnessStream) {
    const state = this.verification.get(symbol);
    if (!state) return;
    state.awaiting.delete(stream);
    if (state.awaiting.size === 0) {
      this.verification.delete(symbol);
      logger.info({ symbol }, 'Market data verified again, trading may resume');
    }
  }

  // Full L2 snapshot (websocket "l2Book" or REST). Returns false when the update was rejected
  // (invalid, crossed, older than the stored depth, or carrying a timestamp from the future).
  ingestBook(symbol: string, rawBids: HlLevel[], rawAsks: HlLevel[], exchangeTime: number | null, now = Date.now()): boolean {
    const stat = this.l2Stats.get(symbol) ?? { received: 0, dropped: 0, restRefreshes: 0 };
    stat.received++;
    this.l2Stats.set(symbol, stat);
    const bids = parseLevels(rawBids, 'BID');
    const asks = parseLevels(rawAsks, 'ASK');
    if (bids.length === 0 || asks.length === 0) return false;
    // A crossed book can not be traded against
    if (bids[0].price.gte(asks[0].price)) {
      logger.warn({ symbol }, 'Ignored crossed order book update');
      return false;
    }

    const previous = this.books.get(symbol);
    // Out-of-order protection (reconnect replays): never go back in time. Compared with the time of the stored L2 DEPTH,
    // because exchangeTime of the stored book may come from a newer (faster) bbo patch.
    const previousL2Time = previous ? (previous.l2Time ?? previous.exchangeTime) : null;
    if (previous && exchangeTime != null && previousL2Time != null && exchangeTime < previousL2Time) {
      this.droppedOutOfOrder++;
      stat.dropped++;
      return false;
    }

    // TR-01 / TR-02: ABSOLUTE source-time validation first (missing, future, expired). A rejected event never touches a trusted quote.
    // A REST response is validated the same way, so an old REST snapshot can never renew stale depth.
    const verdict = validateSourceTime({ stream: 'L2', sourceTime: exchangeTime, now, clock: currentFeedClock(), limits: currentFeedLimits() });
    if (!verdict.ok) {
      this.rejectEvent(symbol, 'L2', verdict.reason, exchangeTime, now);
      return false;
    }
    // The relative delivery lag stays as an additional diagnostic (it can only make the age larger)
    const observed = this.tracker(symbol, 'l2').observe(now, exchangeTime as number);
    if (!observed.accepted) {
      this.rejectEvent(symbol, 'L2', 'FUTURE_TIMESTAMP', exchangeTime, now);
      return false;
    }
    const lagMs = observed.lagMs;
    this.confirmStream(symbol, 'L2');

    let finalBids = bids;
    let finalAsks = asks;
    let topReceivedAt = now;
    let topLagMs = lagMs;
    let newestTime = exchangeTime;
    let bboTime: number | null = null;

    // A best bid / offer that is NEWER than this snapshot (the bbo channel is faster) stays on top of the new depth
    const bbo = this.lastBbo.get(symbol);
    if (bbo && exchangeTime != null && bbo.time > exchangeTime && bbo.bid && bbo.ask) {
      const patched = applyBboToLevels(bids, asks, bbo.bid, bbo.ask);
      if (patched) {
        finalBids = patched.bids;
        finalAsks = patched.asks;
        topReceivedAt = bbo.receivedAt;
        topLagMs = bbo.lagMs;
        newestTime = bbo.time;
        bboTime = bbo.time;
      }
    }

    const book: BookSnapshot = {
      symbol,
      bids: finalBids,
      asks: finalAsks,
      receivedAt: topReceivedAt,
      exchangeTime: newestTime,
      seq: ++this.seq,
      l2Time: exchangeTime,
      l2ReceivedAt: now,
      bboTime,
      sourceLagMs: topLagMs,
      l2SourceLagMs: lagMs,
    };
    this.books.set(symbol, book);
    this.sampleDepth(symbol, book, now);
    this.emit('book', book);
    this.emitPrice(symbol);
    return true;
  }

  // Best bid / offer of the "bbo" channel: patches the top of the stored L2 snapshot, so the quote is as fresh as the exchange.
  // The L2 depth keeps its own (older) time and must stay fresh on its own. Returns false when nothing was applied.
  ingestBbo(symbol: string, rawBid: HlBboLevel | null | undefined, rawAsk: HlBboLevel | null | undefined, exchangeTime: number, now = Date.now()): boolean {
    if (!bboEnabled || typeof exchangeTime !== 'number' || !Number.isFinite(exchangeTime)) return false;
    const bid = parseBboLevel(rawBid);
    const ask = parseBboLevel(rawAsk);
    // A one-sided or crossed quote is never patched in: the next L2 snapshot carries the truth
    if (!bid || !ask || bid.price.gte(ask.price)) return false;

    const previous = this.books.get(symbol);
    if (previous && previous.exchangeTime != null && exchangeTime < previous.exchangeTime) {
      this.droppedOutOfOrder++;
      return false;
    }
    const verdict = validateSourceTime({ stream: 'BBO', sourceTime: exchangeTime, now, clock: currentFeedClock(), limits: currentFeedLimits() });
    if (!verdict.ok) {
      this.rejectEvent(symbol, 'BBO', verdict.reason, exchangeTime, now);
      return false;
    }
    const observed = this.tracker(symbol, 'bbo').observe(now, exchangeTime);
    if (!observed.accepted) {
      this.rejectEvent(symbol, 'BBO', 'FUTURE_TIMESTAMP', exchangeTime, now);
      return false;
    }
    this.confirmStream(symbol, 'BBO');
    this.lastBbo.set(symbol, { bid, ask, time: exchangeTime, receivedAt: now, lagMs: observed.lagMs });
    // Without an L2 base there is nothing to patch yet
    if (!previous) return false;

    const patched = applyBboToLevels(previous.bids, previous.asks, bid, ask);
    if (!patched) return false;
    const book: BookSnapshot = {
      ...previous,
      bids: patched.bids,
      asks: patched.asks,
      receivedAt: now,
      exchangeTime,
      seq: ++this.seq,
      // The depth part keeps the time of the L2 snapshot it came from
      l2Time: previous.l2Time ?? previous.exchangeTime,
      l2ReceivedAt: previous.l2ReceivedAt ?? previous.receivedAt,
      l2SourceLagMs: previous.l2SourceLagMs ?? previous.sourceLagMs ?? 0,
      bboTime: exchangeTime,
      sourceLagMs: observed.lagMs,
    };
    this.books.set(symbol, book);
    this.emit('book', book);
    this.emitPrice(symbol);
    return true;
  }

  // Keeps a rolling 30 second history of the visible depth near the mark (input of the liquidity guard).
  // B02: the band is [mark x 0.99, mark x 1.01] on BOTH bounds and needs a FRESH verified mark. There is no fallback to the book mid:
  // an unverified reference must never size the liquidity cap, without a sample the cap is simply unavailable.
  private sampleDepth(symbol: string, book: BookSnapshot, now: number) {
    const markInfo = this.marks.get(symbol);
    if (!markInfo || !this.isMarkFresh(symbol, now)) return;
    const list = this.depthSamples.get(symbol) ?? [];
    const last = list[list.length - 1];
    if (last && now - last.at < DEPTH_SAMPLE_MIN_GAP_MS) return;

    const depth = depthWithinBand(book, markInfo.mark);
    list.push({ at: now, bids: depth.bids, asks: depth.asks });
    const cutoff = now - DEPTH_WINDOW_MS;
    while (list.length > 0 && list[0].at < cutoff) list.shift();
    this.depthSamples.set(symbol, list);
  }

  // TR-01: records one mark / oracle context. Optional arguments (existing callers are unchanged):
  //  * sourceTime: a VERIFIED exchange timestamp of the value (Hyperliquid does not send one with activeAssetCtx today). It is validated
  //    (invalid, future, expired, non-monotonic are rejected) and makes the value SOURCE_TIME based.
  //  * responseAt: the time a REST answer arrived. Under the receipt-time exception a round trip longer than MARK_RECEIPT_MAX_TRANSPORT_MS is rejected.
  // Without a source time and without the owner-approved exception the value is stored as UNVERIFIED and is never fresh.
  ingestMark(
    symbol: string,
    ctx: Pick<HlAssetCtx, 'markPx' | 'oraclePx' | 'funding'> & Partial<Pick<HlAssetCtx, 'prevDayPx' | 'dayNtlVlm' | 'openInterest' | 'premium'>>,
    now = Date.now(),
    source: 'WS' | 'REST' = 'WS',
    sourceTime: number | null = null,
    responseAt: number | null = null,
  ): boolean {
    try {
      const mark = new Decimal(ctx.markPx);
      const oracle = new Decimal(ctx.oraclePx);
      if (!mark.isFinite() || !oracle.isFinite() || mark.lte(0) || oracle.lte(0)) {
        this.rejectionCounts.set('INVALID_REFERENCE', (this.rejectionCounts.get('INVALID_REFERENCE') ?? 0) + 1);
        return false;
      }
      // A value that is OLDER than the stored one (a slow REST answer that was requested before a websocket update) never replaces it
      const stored = this.marks.get(symbol);
      if (stored && stored.receivedAt > now) {
        this.rejectionCounts.set('NON_MONOTONIC', (this.rejectionCounts.get('NON_MONOTONIC') ?? 0) + 1);
        return false;
      }

      let timeBasis: NonNullable<MarkInfo['timeBasis']>;
      if (sourceTime != null) {
        // Verified source time: absolute validation (missing / invalid / future / expired / going backwards)
        const verdict = validateSourceTime({ stream: 'MARK', sourceTime, now, previousSourceTime: stored?.sourceTime ?? null, clock: currentFeedClock(), limits: currentFeedLimits() });
        if (!verdict.ok) {
          this.rejectEvent(symbol, 'MARK', verdict.reason, sourceTime, now);
          return false;
        }
        timeBasis = 'SOURCE_TIME';
      } else if (markReceiptTimePolicyApproved) {
        timeBasis = 'RECEIPT_POLICY';
        // A slow REST round trip cannot prove how old the returned economic value is
        if (source === 'REST' && responseAt != null && responseAt - now > markReceiptMaxTransportMs) {
          this.rejectionCounts.set('TRANSPORT_TOO_SLOW', (this.rejectionCounts.get('TRANSPORT_TOO_SLOW') ?? 0) + 1);
          logger.warn({ symbol, roundTripMs: responseAt - now, limitMs: markReceiptMaxTransportMs }, 'Rejected REST mark: request round trip too slow for the receipt-time policy');
          return false;
        }
        // Mark and oracle of ONE message must agree inside the owner-approved tolerance, otherwise the reference is inconsistent
        if (markReferenceToleranceBps != null && mark.minus(oracle).abs().div(oracle).mul(10_000).gt(markReferenceToleranceBps)) {
          this.rejectionCounts.set('INCONSISTENT_REFERENCE', (this.rejectionCounts.get('INCONSISTENT_REFERENCE') ?? 0) + 1);
          logger.warn({ symbol, mark: mark.toFixed(), oracle: oracle.toFixed() }, 'Rejected mark: mark and oracle are inconsistent');
          this.markUnverified(symbol, 'MARK:INCONSISTENT_REFERENCE', now);
          return false;
        }
      } else {
        // No verified source time and no owner-approved exception: the value is kept for display only and is never fresh
        timeBasis = 'UNVERIFIED';
      }

      const info: MarkInfo = {
        symbol,
        mark,
        oracle,
        funding: ctx.funding != null && ctx.funding !== '' ? new Decimal(ctx.funding) : null,
        prevDayPx: optionalDecimal(ctx.prevDayPx),
        dayNtlVlm: optionalDecimal(ctx.dayNtlVlm),
        openInterest: optionalDecimal(ctx.openInterest),
        premium: optionalDecimal(ctx.premium),
        receivedAt: now,
        source,
        sourceTime: sourceTime ?? null,
        timeBasis,
      };
      this.marks.set(symbol, info);
      // An UNVERIFIED value never confirms the verification state of the market
      if (timeBasis !== 'UNVERIFIED') this.confirmStream(symbol, 'MARK');
      this.emit('mark', info);
      this.emitPrice(symbol);
      return true;
    } catch {
      return false;
    }
  }

  // Public trades. Duplicates (same trade id, e.g. the snapshot after a reconnect) are ignored.
  // Returns the trades that were actually added, oldest first.
  ingestTrades(symbol: string, raw: HlTrade[]): TradeTick[] {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const list = this.trades.get(symbol) ?? [];
    const known = new Set(list.map((t) => t.tid));
    const added: TradeTick[] = [];

    for (const row of raw) {
      try {
        const tid = String(row.tid ?? row.hash ?? '');
        const price = new Decimal(row.px);
        const size = new Decimal(row.sz);
        if (!tid || known.has(tid) || price.lte(0) || size.lte(0) || typeof row.time !== 'number') continue;
        known.add(tid);
        added.push({ symbol, price, size, side: row.side === 'B' ? 'BUY' : 'SELL', time: row.time, tid });
      } catch {
        // ignore a malformed trade
      }
    }
    if (added.length === 0) return [];

    added.sort((a, b) => a.time - b.time);
    const merged = [...list, ...added].sort((a, b) => a.time - b.time).slice(-TRADE_BUFFER_SIZE);
    this.trades.set(symbol, merged);
    this.emit('trades', symbol, added);
    // The last trade price is part of the price tick (PRICE_DISPLAY_SOURCE=last)
    this.emitPrice(symbol);
    return added;
  }

  // One live candle update. Returns false for malformed rows or an interval nobody asked for.
  ingestCandle(symbol: string, raw: HlCandle): boolean {
    try {
      const interval = raw.i as CandleInterval;
      const key = `${symbol}|${interval}`;
      if (!this.candleSubs.has(key)) return false;
      const candle: CandleTick = {
        symbol,
        interval,
        openTime: Number(raw.t),
        closeTime: Number(raw.T),
        open: new Decimal(raw.o),
        high: new Decimal(raw.h),
        low: new Decimal(raw.l),
        close: new Decimal(raw.c),
        volume: new Decimal(raw.v),
        trades: Number(raw.n) || 0,
      };
      if (!Number.isFinite(candle.openTime) || !Number.isFinite(candle.closeTime) || candle.open.lte(0) || candle.close.lte(0)) return false;
      // A candle older than the newest one we hold is a replay: ignore it
      const latest = this.latestCandles.get(key);
      if (latest && candle.openTime < latest.openTime) return false;
      this.latestCandles.set(key, candle);
      this.emit('candle', candle);
      return true;
    } catch {
      return false;
    }
  }

  // --------------------------------- internals ---------------------------------

  private addTracked(m: string | TrackedMarket) {
    const { symbol, coin } = typeof m === 'string' ? { symbol: m, coin: m } : m;
    this.tracked.set(symbol, coin);
    this.coinToSymbol.set(coin, symbol);
  }

  private emitPrice(symbol: string) {
    const tick = this.getPrice(symbol);
    if (tick) this.emit('price', tick);
  }

  private connect() {
    if (this.stopped) return;
    // No per message compression: it only adds CPU time on every update, and the feed is small enough without it
    const ws = new WebSocket(env.HYPERLIQUID_WS_URL, { perMessageDeflate: false, handshakeTimeout: 10_000 });
    this.ws = ws;

    // Disable Nagle's algorithm: subscribe and ping frames leave immediately instead of waiting to be batched
    ws.on('upgrade', (res) => {
      try {
        res.socket?.setNoDelay(true);
      } catch {
        // an option that cannot be set is not a reason to drop the connection
      }
    });

    ws.on('open', () => {
      logger.info('Hyperliquid WebSocket connected');
      this.attempts = 0;
      this.lastMessageAt = Date.now();
      this.connectedAt = Date.now();
      // A new connection has a new delivery delay: the old baselines and quotes must not judge it
      this.lagTrackers.clear();
      this.lastBbo.clear();
      // TR-02: after a reconnect queued packets and stale replays are possible, so every market waits for a complete valid reference set
      for (const symbol of this.tracked.keys()) this.markUnverified(symbol, 'RECONNECT', Date.now());
      for (const coin of this.tracked.values()) this.subscribe(coin);
      // Live candle streams that consumers still need are restored after a reconnect
      for (const sub of this.candleSubs.values()) {
        this.send({ method: 'subscribe', subscription: { type: 'candle', coin: sub.coin, interval: sub.interval } });
      }
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.send({ method: 'ping' }), PING_INTERVAL_MS);
      // Recovery: fill the cache from REST so we do not wait for the first tick
      void this.loadSnapshot([...this.tracked].map(([symbol, coin]) => ({ symbol, coin })));
    });

    ws.on('message', (raw) => {
      this.lastMessageAt = Date.now();
      try {
        this.handleMessage(JSON.parse(raw.toString()));
      } catch (err) {
        logger.warn({ err }, 'Could not parse Hyperliquid message');
      }
    });

    ws.on('close', () => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.stopped || this.ws !== ws) return;
      // Exponential backoff, capped at 30 seconds
      const delay = Math.min(30_000, 1000 * 2 ** this.attempts++);
      this.reconnects++;
      logger.warn({ delay }, 'Hyperliquid WebSocket closed, reconnecting');
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });

    ws.on('error', (err) => logger.error({ err }, 'Hyperliquid WebSocket error'));
  }

  // A socket that is "open" but silent is dead (half-open TCP). Close it so it reconnects.
  private watchdog() {
    if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastMessageAt > env.HYPERLIQUID_WS_SILENCE_MS) {
      logger.warn('Hyperliquid WebSocket is silent, forcing a reconnect');
      this.ws.terminate();
    }
  }

  private send(payload: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
  }

  private subscribe(coin: string) {
    this.send({ method: 'subscribe', subscription: { type: 'l2Book', coin } });
    this.send({ method: 'subscribe', subscription: { type: 'activeAssetCtx', coin } });
    this.send({ method: 'subscribe', subscription: { type: 'trades', coin } });
    // Top of the book on every block (faster than the l2Book snapshots)
    if (bboEnabled) this.send({ method: 'subscribe', subscription: { type: 'bbo', coin } });
  }

  // The L2 depth must be <= 2 s old for trading. When the websocket l2Book pushes slow down, the depth of a symbol that is about to age out
  // is re-read through REST (one l2Book call has weight 2). The result goes through the normal ingestion (ordering, delivery-delay and
  // crossed-book checks), so it can never make a book look fresher than it is. At most 10 symbols per second.
  // Marks a symbol as wanted: its full depth is kept fresh with priority (see refreshAgingDepth).
  requestDepth(symbol: string, now = Date.now()): void {
    if (this.tracked.has(symbol)) this.depthInterest.set(symbol, now);
  }

  refreshAgingDepth(now = Date.now()): string[] {
    if (this.stopped || this.ws?.readyState !== WebSocket.OPEN) return [];
    const due: TrackedMarket[] = [];
    // Symbols with a recent depth request come first, then the rest in their normal order (nothing is skipped)
    const interested = (symbol: string) => now - (this.depthInterest.get(symbol) ?? -Infinity) <= DEPTH_INTEREST_TTL_MS;
    const ordered = [...this.tracked.entries()].sort((a, b) => Number(interested(b[0])) - Number(interested(a[0])));
    for (const [symbol, coin] of ordered) {
      const book = this.books.get(symbol);
      if (!book || this.depthRefreshing.has(symbol)) continue;
      const depthAge = bookAgesOf(book, now, currentFeedClock()).depth;
      if (depthAge >= staleBookMs * 0.6) due.push({ symbol, coin });
      if (due.length >= 10) break;
    }
    for (const { symbol, coin } of due) {
      this.depthRefreshing.add(symbol);
      void fetchL2Book(coin)
        .then((snapshot: HlL2Book) => {
          if (this.ingestBook(symbol, snapshot.levels[0], snapshot.levels[1], snapshot.time)) {
            const stat = this.l2Stats.get(symbol);
            if (stat) stat.restRefreshes++;
          }
        })
        .catch((err: unknown) => logger.debug({ err, symbol }, 'REST depth refresh failed'))
        .finally(() => this.depthRefreshing.delete(symbol));
    }
    return due.map((m) => m.symbol);
  }

  // A symbol whose book or mark stream went silent while the socket itself is alive is re-subscribed and re-synchronised from REST.
  // Returns the symbols that were re-subscribed. Throttled per symbol.
  resubscribeStalled(now = Date.now()): string[] {
    if (this.stopped || this.ws?.readyState !== WebSocket.OPEN) return [];
    // Right after connecting the snapshots and first pushes are still on their way: not a stall
    if (now - this.connectedAt < STALL_GRACE_MS) return [];
    const stalled: TrackedMarket[] = [];
    for (const [symbol, coin] of this.tracked) {
      const last = this.lastResubscribeAt.get(symbol) ?? 0;
      if (now - last < RESUBSCRIBE_MIN_GAP_MS) continue;
      const book = this.books.get(symbol);
      const mark = this.marks.get(symbol);
      const depthAge = book ? now - (book.l2ReceivedAt ?? book.receivedAt) : Number.POSITIVE_INFINITY;
      const markAge = mark ? now - mark.receivedAt : Number.POSITIVE_INFINITY;
      // The book stream is busy, so silence of the depth is a real stall. The mark is allowed twice as long (the REST fallback covers it first).
      if (depthAge <= env.SYMBOL_STALL_RESUBSCRIBE_MS && markAge <= env.SYMBOL_STALL_RESUBSCRIBE_MS * 2) continue;
      this.lastResubscribeAt.set(symbol, now);
      stalled.push({ symbol, coin });
    }
    if (stalled.length === 0) return [];

    this.resubscribes += stalled.length;
    logger.warn(
      {
        symbols: stalled.map((m) => m.symbol),
        // Evidence: age (ms) of the L2 depth and of the mark per symbol, and how many messages were refused as future timestamps so far
        ages: stalled.map((m) => ({ symbol: m.symbol, l2AgeMs: this.books.get(m.symbol) ? now - (this.books.get(m.symbol)!.l2ReceivedAt ?? this.books.get(m.symbol)!.receivedAt) : null, markAgeMs: this.marks.get(m.symbol) ? now - this.marks.get(m.symbol)!.receivedAt : null })),
        rejectedFutureTimestamps: this.rejectedFuture,
        l2Messages: stalled.map((m) => ({ symbol: m.symbol, ...(this.l2Stats.get(m.symbol) ?? { received: 0, dropped: 0, restRefreshes: 0 }) })),
        droppedOutOfOrder: this.droppedOutOfOrder,
      },
      'Hyperliquid stream stalled for a symbol, re-subscribing',
    );
    for (const { symbol, coin } of stalled) {
      this.send({ method: 'unsubscribe', subscription: { type: 'l2Book', coin } });
      this.send({ method: 'unsubscribe', subscription: { type: 'activeAssetCtx', coin } });
      if (bboEnabled) this.send({ method: 'unsubscribe', subscription: { type: 'bbo', coin } });
      this.lagTrackers.delete(`${symbol}|l2`);
      this.lagTrackers.delete(`${symbol}|bbo`);
      this.lastBbo.delete(symbol);
      // Only the streams that were unsubscribed above. The trades stream was never dropped: subscribing it again is an error
      // on the exchange side ("Already subscribed").
      this.send({ method: 'subscribe', subscription: { type: 'l2Book', coin } });
      this.send({ method: 'subscribe', subscription: { type: 'activeAssetCtx', coin } });
      if (bboEnabled) this.send({ method: 'subscribe', subscription: { type: 'bbo', coin } });
    }
    // One REST call re-synchronises every stalled symbol at once
    void this.loadSnapshot(stalled);
    return stalled.map((m) => m.symbol);
  }

  // REST snapshot of books and contexts (startup, reconnect, newly enabled market).
  private async loadSnapshot(markets: TrackedMarket[]) {
    try {
      const { ctxs, requestedAt } = await fetchMetaAndAssetCtxs();
      for (const { symbol, coin } of markets) {
        const ctx = ctxs.get(coin);
        // Aged from the moment the request was sent, never from the (later) response time
        if (ctx) this.ingestMark(symbol, ctx, requestedAt, 'REST', null, Date.now());
      }
    } catch (err) {
      logger.warn({ err }, 'Could not load Hyperliquid mark snapshot');
    }
    await Promise.all(
      markets.map(async ({ symbol, coin }) => {
        try {
          const book: HlL2Book = await fetchL2Book(coin);
          this.ingestBook(symbol, book.levels[0], book.levels[1], book.time);
        } catch (err) {
          logger.warn({ err, symbol }, 'Could not load Hyperliquid order book snapshot');
        }
      }),
    );
  }

  // Backup for the mark stream: one REST call refreshes every tracked market.
  private async pollContexts() {
    if (this.stopped || this.tracked.size === 0) return;
    const now = Date.now();
    const needsRefresh = [...this.tracked.keys()].some((s) => {
      const mark = this.marks.get(s);
      return !mark || now - mark.receivedAt > CTX_POLL_WHEN_OLDER_THAN_MS;
    });
    if (!needsRefresh) return;
    try {
      const { ctxs, requestedAt } = await fetchMetaAndAssetCtxs();
      for (const [symbol, coin] of this.tracked) {
        const ctx = ctxs.get(coin);
        if (ctx) this.ingestMark(symbol, ctx, requestedAt, 'REST', null, Date.now());
      }
    } catch (err) {
      logger.warn({ err }, 'Mark price REST fallback failed');
    }
  }

  private handleMessage(msg: { channel?: string; data?: any }) {
    switch (msg.channel) {
      case 'l2Book': {
        const symbol = this.coinToSymbol.get(msg.data?.coin);
        if (!symbol) return;
        const levels = msg.data?.levels;
        this.ingestBook(symbol, levels?.[0], levels?.[1], typeof msg.data?.time === 'number' ? msg.data.time : null);
        return;
      }
      case 'bbo': {
        const symbol = this.coinToSymbol.get(msg.data?.coin);
        const bbo = msg.data?.bbo;
        if (symbol && Array.isArray(bbo) && typeof msg.data?.time === 'number') this.ingestBbo(symbol, bbo[0], bbo[1], msg.data.time);
        return;
      }
      case 'activeAssetCtx': {
        const symbol = this.coinToSymbol.get(msg.data?.coin);
        if (symbol && msg.data?.ctx) this.ingestMark(symbol, msg.data.ctx);
        return;
      }
      case 'trades': {
        const rows: HlTrade[] = Array.isArray(msg.data) ? msg.data : [];
        const symbol = this.coinToSymbol.get(rows[0]?.coin);
        if (symbol) this.ingestTrades(symbol, rows);
        return;
      }
      case 'candle': {
        // Hyperliquid sends one candle or a list of candles, accept both
        const rows: HlCandle[] = Array.isArray(msg.data) ? msg.data : msg.data ? [msg.data] : [];
        for (const row of rows) {
          const symbol = this.coinToSymbol.get(row?.s);
          if (symbol) this.ingestCandle(symbol, row);
        }
        return;
      }
      case 'error':
        logger.warn({ data: msg.data }, 'Hyperliquid WebSocket reported an error');
        return;
      default:
        // subscriptionResponse, pong and other channels need no handling
        return;
    }
  }
}

export const priceFeed = new PriceFeed();