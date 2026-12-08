import { describe, expect, it } from 'vitest';
import { priceFeed } from '../src/modules/markets/price-feed';

const lv = (px: string, sz: string) => ({ px, sz, n: 1 });
const bids = [lv('89990', '0.2'), lv('89980', '0.5')];
const asks = [lv('90000', '0.1'), lv('90010', '0.2')];
const ctx = { markPx: '89995', oraclePx: '89990', funding: '0.0000125' };

describe('price feed freshness', () => {
  it('needs BOTH a fresh book and a fresh mark price to allow trading', () => {
    const t0 = 1_000_000;
    // Exchange time = receive time minus a normal 20 ms delivery delay (the source-time check needs realistic timestamps)
    expect(priceFeed.ingestBook('T1', bids, asks, t0 - 20, t0)).toBe(true);
    // book only: not tradable
    expect(priceFeed.isBookFresh('T1', t0 + 1000)).toBe(true);
    expect(priceFeed.isFresh('T1', t0 + 1000)).toBe(false);

    expect(priceFeed.ingestMark('T1', ctx, t0)).toBe(true);
    expect(priceFeed.isFresh('T1', t0 + 1000)).toBe(true);

    // book older than 5 s -> stale even though the mark is still fresh
    expect(priceFeed.isBookFresh('T1', t0 + 5001)).toBe(false);
    expect(priceFeed.isMarkFresh('T1', t0 + 5001)).toBe(true);
    expect(priceFeed.isFresh('T1', t0 + 5001)).toBe(false);

    // book refreshed but the mark is older than 10 s -> still blocked
    priceFeed.ingestBook('T1', bids, asks, t0 + 10_480, t0 + 10_500);
    expect(priceFeed.isBookFresh('T1', t0 + 10_600)).toBe(true);
    expect(priceFeed.isMarkFresh('T1', t0 + 10_600)).toBe(false);
    expect(priceFeed.isFresh('T1', t0 + 10_600)).toBe(false);
  });

  it('exposes mid, bid, ask, mark, oracle and funding', () => {
    const now = Date.now();
    priceFeed.ingestBook('T2', bids, asks, now - 20, now);
    priceFeed.ingestMark('T2', ctx, now);
    const tick = priceFeed.getPrice('T2')!;
    expect(tick.mid.toString()).toBe('89995');
    expect(tick.bid!.toString()).toBe('89990');
    expect(tick.ask!.toString()).toBe('90000');
    expect(tick.mark!.toString()).toBe('89995');
    expect(tick.oracle!.toString()).toBe('89990');
    expect(tick.funding!.toString()).toBe('0.0000125');
  });
});

describe('price feed input protection', () => {
  it('drops a book that is older than the stored one (reconnect replay)', () => {
    const t = Date.now();
    expect(priceFeed.ingestBook('T3', bids, asks, t - 500, t)).toBe(true);
    expect(priceFeed.ingestBook('T3', [lv('1', '1')], [lv('2', '1')], t - 600, t + 100)).toBe(false);
    expect(priceFeed.getBook('T3')!.bids[0].price.toString()).toBe('89990');
    // same or newer exchange time is accepted
    expect(priceFeed.ingestBook('T3', bids, asks, t - 500, t + 200)).toBe(true);
  });

  it('rejects a crossed or empty book', () => {
    expect(priceFeed.ingestBook('T4', [lv('100', '1')], [lv('99', '1')], 1)).toBe(false);
    expect(priceFeed.ingestBook('T4', [], asks, 1)).toBe(false);
    expect(priceFeed.getBook('T4')).toBeUndefined();
  });

  it('skips malformed and empty levels, and sorts best first', () => {
    priceFeed.ingestBook('T5', [lv('89980', '0.5'), lv('abc', '1'), lv('89990', '0'), lv('89990', '0.2')], [lv('90010', '1'), lv('90000', '1')], Date.now() - 20);
    const book = priceFeed.getBook('T5')!;
    expect(book.bids.map((l) => l.price.toString())).toEqual(['89990', '89980']);
    expect(book.asks.map((l) => l.price.toString())).toEqual(['90000', '90010']);
  });

  it('rejects an invalid mark price', () => {
    expect(priceFeed.ingestMark('T6', { markPx: '0', oraclePx: '1', funding: '0' })).toBe(false);
    expect(priceFeed.ingestMark('T6', { markPx: 'x', oraclePx: '1', funding: '0' })).toBe(false);
  });

  it('emits events for every accepted update', () => {
    const seen: string[] = [];
    const onBook = (b: { symbol: string }) => seen.push(`book:${b.symbol}`);
    priceFeed.on('book', onBook);
    priceFeed.ingestBook('T7', bids, asks, Date.now() - 20);
    priceFeed.off('book', onBook);
    expect(seen).toEqual(['book:T7']);
  });
});

// ---------------------------------------------------------------------------
// B01 source-time freshness, bbo patching and B02 depth band
// ---------------------------------------------------------------------------
import { LagTracker, applyBboToLevels, depthWithinBand } from '../src/modules/markets/price-feed';
import { Decimal } from '../src/utils/decimal';

const level = (p: string, s: string) => ({ price: new Decimal(p), size: new Decimal(s) });

describe('LagTracker (source-time freshness, B01)', () => {
  it('measures only the EXTRA delay of a message, the clock offset cancels out', () => {
    const t = new LagTracker(50, 500);
    // The local clock is 7 s ahead of the exchange clock: every message "looks" 7 s old, but none is late
    for (let i = 0; i < 6; i++) expect(t.observe(10_000 + i * 100, 3_000 + i * 100)).toEqual({ accepted: true, lagMs: 0 });
    // One message sat in a queue for 1.5 s
    expect(t.observe(11_100, 3_600 - 1_500 + 0).accepted).toBe(true);
  });

  it('reports a delayed delivery as lag', () => {
    const t = new LagTracker(50, 500);
    for (let i = 0; i < 6; i++) t.observe(1_000 + i * 100, 980 + i * 100);
    const late = t.observe(2_000, 1_000);
    expect(late.accepted).toBe(true);
    // normal delay 20 ms, this one 1000 ms
    expect(late.lagMs).toBe(980);
  });

  it('rejects a timestamp from the future, but recovers when the new delay is stable', () => {
    const t = new LagTracker(50, 500);
    for (let i = 0; i < 6; i++) t.observe(1_000 + i * 100, 800 + i * 100);
    // exchange time suddenly 5 s ahead
    expect(t.observe(2_000, 6_800).accepted).toBe(false);
    expect(t.observe(2_100, 6_900).accepted).toBe(false);
    // the third consecutive one is a new regime: the window restarts instead of rejecting forever
    expect(t.observe(2_200, 7_000).accepted).toBe(true);
  });
});

describe('bbo channel patches the top of the book', () => {
  it('replaces the top levels and removes consumed ones', () => {
    const bids = [level('100', '1'), level('99', '2')];
    const asks = [level('101', '1'), level('102', '2')];
    // bid moved UP to 100.5, ask moved UP to 101.5 (the 101 level is gone)
    const out = applyBboToLevels(bids, asks, level('100.5', '3'), level('101.5', '4'))!;
    expect(out.bids.map((l) => l.price.toString())).toEqual(['100.5', '100', '99']);
    expect(out.asks.map((l) => l.price.toString())).toEqual(['101.5', '102']);
  });

  it('drops bids above a lower best bid and refuses a crossed result', () => {
    const bids = [level('100', '1'), level('99', '2'), level('98', '1')];
    const asks = [level('101', '1')];
    const out = applyBboToLevels(bids, asks, level('99', '5'), level('101', '1'))!;
    expect(out.bids.map((l) => l.price.toString())).toEqual(['99', '98']);
    expect(applyBboToLevels(bids, asks, level('102', '1'), level('101', '1'))).toBeNull();
  });

  it('feed: a newer bbo moves the quote, the L2 depth keeps its own time', () => {
    const now = 5_000_000;
    expect(priceFeed.ingestBook('B1', bids, asks, now - 30, now)).toBe(true);
    expect(priceFeed.ingestBbo('B1', { px: '89991', sz: '1', n: 1 }, { px: '90001', sz: '1', n: 1 }, now - 5, now + 20)).toBe(true);
    const book = priceFeed.getBook('B1')!;
    expect(book.bids[0].price.toString()).toBe('89991');
    expect(book.asks[0].price.toString()).toBe('90001');
    expect(book.l2Time).toBe(now - 30);
    expect(book.bboTime).toBe(now - 5);
    // an older bbo is ignored
    expect(priceFeed.ingestBbo('B1', { px: '89000', sz: '1', n: 1 }, { px: '89001', sz: '1', n: 1 }, now - 50, now + 40)).toBe(false);
    // a later L2 snapshot older than the bbo keeps the newer bbo on top
    priceFeed.ingestBook('B1', bids, asks, now - 8, now + 60);
    expect(priceFeed.getBook('B1')!.bids[0].price.toString()).toBe('89991');
  });

  it('feed: the L2 depth must be fresh on its own even when the bbo keeps flowing', () => {
    const now = 6_000_000;
    priceFeed.ingestBook('B2', bids, asks, now - 10, now);
    priceFeed.ingestMark('B2', ctx, now);
    for (let i = 1; i <= 30; i++) priceFeed.ingestBbo('B2', { px: '89990', sz: '1', n: 1 }, { px: '90000', sz: '1', n: 1 }, now - 10 + i * 100, now + i * 100);
    // 3 s later the quote is fresh (bbo) but the depth snapshot is 3 s old
    expect(priceFeed.isBookFresh('B2', now + 3_000)).toBe(false);
  });
});

describe('liquidity depth band (B02)', () => {
  it('counts only levels inside [mark x 0.99, mark x 1.01] on both bounds', () => {
    const book = {
      bids: [level('1020', '1'), level('1000', '1'), level('990', '1'), level('980', '1')],
      asks: [level('1000', '1'), level('1010', '1'), level('1011', '1')],
    };
    const d = depthWithinBand(book, new Decimal('1000'));
    // band = [990, 1010]: bids 1000 + 990 (1020 is ABOVE the band, 980 below), asks 1000 + 1010 (1011 above)
    expect(d.bids.toString()).toBe('1990');
    expect(d.asks.toString()).toBe('2010');
  });

  it('gives no sample without a fresh mark (no fallback to the book mid)', () => {
    const now = 7_000_000;
    priceFeed.ingestBook('D1', bids, asks, now - 10, now);
    expect(priceFeed.robustDepthUsd('D1', 'BUY', now)).toBeNull();
    priceFeed.ingestMark('D1', ctx, now + 10);
    priceFeed.ingestBook('D1', bids, asks, now + 280, now + 300);
    expect(priceFeed.robustDepthUsd('D1', 'BUY', now + 300)).not.toBeNull();
  });
});