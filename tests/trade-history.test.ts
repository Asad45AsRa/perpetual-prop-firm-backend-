import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { buildTradeHistory, type TradeFillInput } from '../src/modules/trading/trade-history';

const d = (v: Decimal.Value) => new Decimal(v);
const t = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 5, h, m));
let seq = 0;
const fill = (side: 'BUY' | 'SELL', size: number, price: number, fee: number, pnl: number, at: Date, symbol = 'BTC'): TradeFillInput => ({
  id: `f${++seq}`, symbol, side, size: d(size), price: d(price), fee: d(fee), realizedPnl: d(pnl), at,
});

describe('buildTradeHistory', () => {
  it('14:00 open to 14:15 close is one 15 minute trade with entry + exit fees', () => {
    const { trades, openFees } = buildTradeHistory([fill('BUY', 1, 100, 2, 0, t(14)), fill('SELL', 1, 110, 3, 10, t(14, 15))]);
    expect(trades).toHaveLength(1);
    const [tr] = trades;
    expect(tr.side).toBe('LONG');
    expect(tr.openedAt).toEqual(t(14));
    expect(tr.closedAt.getTime() - tr.openedAt!.getTime()).toBe(15 * 60_000);
    expect(tr.net.toString()).toBe('5'); // 10 - 2 - 3
    expect(openFees.toString()).toBe('0');
  });

  it('partial closes split the entry fee and funding by quantity and keep the open time', () => {
    const { trades, openFees, openFunding } = buildTradeHistory(
      [fill('BUY', 2, 100, 4, 0, t(10)), fill('BUY', 2, 100, 4, 0, t(11)), fill('SELL', 1, 120, 1, 20, t(13)), fill('SELL', 3, 120, 3, 60, t(15))],
      [{ symbol: 'BTC', amount: d(-8), at: t(12) }],
    );
    const [last, first] = trades; // newest first
    expect(first.openedAt).toEqual(t(10)); // adding keeps the epoch's open time
    expect(first.entryFee.toString()).toBe('2'); // 8 * 1/4
    expect(first.funding.toString()).toBe('-2');
    expect(last.entryFee.toString()).toBe('6');
    expect(last.funding.toString()).toBe('-6');
    // Nothing double counted: the trades carry every fee and funding of the epoch
    const fees = trades.reduce((s, x) => s.plus(x.entryFee).plus(x.exitFee), d(0));
    expect(fees.toString()).toBe('12');
    expect(openFees.toString()).toBe('0');
    expect(openFunding.toString()).toBe('0');
  });

  it('a reversal closes the long and starts a new short epoch at the flip time', () => {
    const { trades, openFees } = buildTradeHistory([fill('BUY', 1, 100, 1, 0, t(9)), fill('SELL', 3, 90, 3, -10, t(10)), fill('BUY', 2, 80, 2, 20, t(12))]);
    const [short, long] = trades;
    expect(long.side).toBe('LONG');
    expect(long.exitFee.toString()).toBe('1'); // 1/3 of the flip fill's fee
    expect(short.side).toBe('SHORT');
    expect(short.openedAt).toEqual(t(10));
    expect(short.entryFee.toString()).toBe('2'); // the other 2/3
    expect(openFees.toString()).toBe('0');
  });

  it('keeps markets apart and reports fees of positions still open', () => {
    const { trades, openFees } = buildTradeHistory([fill('BUY', 1, 100, 1, 0, t(9)), fill('SELL', 1, 50, 5, 0, t(9), 'ETH'), fill('SELL', 1, 100, 1, 0, t(10))]);
    expect(trades).toHaveLength(1);
    expect(trades[0].gross.toString()).toBe('0'); // a break-even close is still a trade
    expect(openFees.toString()).toBe('5');
  });
});
