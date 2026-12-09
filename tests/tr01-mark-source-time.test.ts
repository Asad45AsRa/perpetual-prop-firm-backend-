import { describe, expect, it } from 'vitest';
import { staleMarkMs } from '../src/config/env';
import { priceFeed } from '../src/modules/markets/price-feed';

// TR-01: a mark with a VERIFIED source time is aged from that time at decision time (5000 ms ok, 5001 ms stale), and invalid, future or
// out-of-order source times are rejected.
const ctx = { markPx: '95000', oraclePx: '95000', funding: '0.00001' };

describe('TR-01 mark source time', () => {
  it('ages a verified source time at decision time: limit fresh, limit + 1 ms stale', () => {
    const now = 1_800_000_000_000;
    expect(priceFeed.ingestMark('TRA', ctx, now, 'WS', now - 100)).toBe(true);
    expect(priceFeed.getMark('TRA')?.timeBasis).toBe('SOURCE_TIME');
    expect(priceFeed.isMarkFresh('TRA', now - 100 + staleMarkMs)).toBe(true);
    expect(priceFeed.isMarkFresh('TRA', now - 100 + staleMarkMs + 1)).toBe(false);
  });

  it('rejects a delayed packet whose source time is older than the limit even though it was just received', () => {
    const now = 1_800_000_000_000;
    expect(priceFeed.ingestMark('TRB', ctx, now, 'WS', now - staleMarkMs - 1000)).toBe(false);
  });

  it('rejects a future source time', () => {
    const now = 1_800_000_000_000;
    expect(priceFeed.ingestMark('TRC', ctx, now, 'WS', now + 60_000)).toBe(false);
  });

  it('rejects an out-of-order source time', () => {
    const now = 1_800_000_000_000;
    expect(priceFeed.ingestMark('TRD', ctx, now, 'WS', now - 100)).toBe(true);
    expect(priceFeed.ingestMark('TRD', ctx, now + 50, 'WS', now - 500)).toBe(false);
  });
});