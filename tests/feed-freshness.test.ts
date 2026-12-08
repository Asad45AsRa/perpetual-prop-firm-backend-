import { describe, expect, it } from 'vitest';
import { absoluteSourceAgeMs, bookAgesOf, validateSourceTime, type FreshnessClock, type FreshnessLimits } from '../src/modules/markets/feed-freshness';
import { priceFeed } from '../src/modules/markets/price-feed';

const clock: FreshnessClock = { offsetMs: 0, uncertaintyMs: 0, futureToleranceMs: 1000 };
const limits: FreshnessLimits = { bookMs: 2000, markMs: 5000 };
const now = 10_000_000;
const check = (stream: 'BBO' | 'L2' | 'MARK', ageMs: number, c = clock) => validateSourceTime({ stream, sourceTime: now - ageMs, now, clock: c, limits });

const lv = (px: string, sz: string) => ({ px, sz, n: 1 });
const bids = [lv('89990', '0.2')];
const asks = [lv('90000', '0.1')];

describe('TR-01 absolute source-time limits', () => {
  it('BBO and L2 pass at exactly 2000 ms and fail at 2001 ms', () => {
    for (const stream of ['BBO', 'L2'] as const) {
      expect(check(stream, 2000).ok).toBe(true);
      const late = check(stream, 2001);
      expect(late.ok).toBe(false);
      if (!late.ok) expect(late.reason).toBe('EXPIRED');
    }
  });

  it('Mark / Oracle pass at exactly 5000 ms and fail at 5001 ms', () => {
    expect(check('MARK', 5000).ok).toBe(true);
    expect(check('MARK', 5001).ok).toBe(false);
  });

  it('a consistently late feed (constant 10 second lag from the first message) is rejected', () => {
    // The old relative check saw delay == baseline == 10 s and treated it as fresh
    expect(check('L2', 10_000).ok).toBe(false);
    expect(check('BBO', 10_000).ok).toBe(false);
  });

  it('a missing or invalid source time is never assumed fresh', () => {
    expect(validateSourceTime({ stream: 'L2', sourceTime: null, now, clock, limits })).toMatchObject({ ok: false, reason: 'MISSING_SOURCE_TIME' });
    expect(validateSourceTime({ stream: 'L2', sourceTime: Number.NaN, now, clock, limits })).toMatchObject({ ok: false, reason: 'INVALID_SOURCE_TIME' });
  });

  it('the clock uncertainty is added to the age and the offset is applied', () => {
    expect(absoluteSourceAgeMs(now, now - 1000, { ...clock, uncertaintyMs: 300 })).toBe(1300);
    expect(check('L2', 1800, { ...clock, uncertaintyMs: 300 }).ok).toBe(false);
    // Server clock 500 ms ahead of the exchange clock: the same timestamp is 500 ms OLDER in server time
    expect(absoluteSourceAgeMs(now, now - 1000, { ...clock, offsetMs: 500 })).toBe(500);
  });

  it('book ages never go below the receive age plus the relative lag', () => {
    const book = { exchangeTime: now - 10, l2Time: now - 10, receivedAt: now - 3000, l2ReceivedAt: now - 3000, sourceLagMs: 0, l2SourceLagMs: 0 };
    // Source time says 10 ms, but the data was received 3 s ago: the larger value wins
    expect(bookAgesOf(book, now, clock).depth).toBe(3000);
  });
});

describe('TR-02 delayed, future and unverified data', () => {
  it('rejects a materially future timestamp every time, also after five or more in a row', () => {
    const t = Date.now();
    expect(priceFeed.ingestBook('F1', bids, asks, t - 20, t)).toBe(true);
    for (let i = 0; i < 6; i++) expect(priceFeed.ingestBook('F1', bids, asks, t + 5_000, t + i)).toBe(false);
    // No new baseline can make the repeated invalid timestamp valid
    expect(priceFeed.ingestBook('F1', bids, asks, t + 5_000, t + 10)).toBe(false);
    expect(priceFeed.isUnverified('F1')).toBe(true);
  });

  it('rejects queued ten-second-old packets after a reconnect', () => {
    const t = Date.now();
    expect(priceFeed.ingestBook('Q1', bids, asks, t - 10_000, t)).toBe(false);
    expect(priceFeed.getBook('Q1')).toBeUndefined();
  });

  it('a fresh BBO does not renew stale depth', () => {
    const t = Date.now();
    expect(priceFeed.ingestBook('S1', bids, asks, t - 100, t)).toBe(true);
    // 3 s later only the top of the book moves
    const later = t + 3_000;
    expect(priceFeed.ingestBbo('S1', { px: '89991', sz: '1', n: 1 }, { px: '90001', sz: '1', n: 1 }, later - 10, later)).toBe(true);
    const ages = priceFeed.bookAgesMs('S1', later)!;
    expect(ages.top).toBeLessThanOrEqual(2000);
    expect(ages.depth).toBeGreaterThan(2000);
    expect(priceFeed.isBookFresh('S1', later)).toBe(false);
  });

  it('pauses after a failed validation and resumes only after a complete valid reference set', () => {
    const t = Date.now();
    priceFeed.ingestBook('R1', bids, asks, t - 20, t);
    priceFeed.ingestBbo('R1', { px: '89991', sz: '1', n: 1 }, { px: '90001', sz: '1', n: 1 }, t - 10, t);
    priceFeed.ingestMark('R1', { markPx: '89995', oraclePx: '89990', funding: '0.00001' }, t);
    expect(priceFeed.isFresh('R1', t + 100)).toBe(true);

    // A future packet pauses the market although the stored data is still young
    expect(priceFeed.ingestBook('R1', bids, asks, t + 9_000, t + 200)).toBe(false);
    expect(priceFeed.isFresh('R1', t + 300)).toBe(false);

    // L2 alone is not enough
    priceFeed.ingestBook('R1', bids, asks, t + 290, t + 300);
    expect(priceFeed.isUnverified('R1')).toBe(true);
    priceFeed.ingestBbo('R1', { px: '89991', sz: '1', n: 1 }, { px: '90001', sz: '1', n: 1 }, t + 295, t + 310);
    expect(priceFeed.isUnverified('R1')).toBe(true);
    // The mark completes the set
    priceFeed.ingestMark('R1', { markPx: '89995', oraclePx: '89990', funding: '0.00001' }, t + 320);
    expect(priceFeed.isUnverified('R1')).toBe(false);
    expect(priceFeed.isFresh('R1', t + 400)).toBe(true);
  });
});