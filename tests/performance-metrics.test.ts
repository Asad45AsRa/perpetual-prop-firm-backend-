import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { computePerformanceMetrics, type FillPoint } from '../src/modules/risk/performance-metrics';

const d = (v: Decimal.Value) => new Decimal(v);
const at = (day: number, hour: number) => Date.UTC(2026, 10, day, hour);
const fill = (day: number, hour: number, realizedPnl: number, fee: number): FillPoint => ({ at: at(day, hour), realizedPnl: d(realizedPnl), fee: d(fee) });

// Day 1: open, +100 close, open, -40 close.  Day 2: open, +20, open, -10, -5.  Every fill pays a fee of 1.
const sample: FillPoint[] = [
  fill(1, 9, 0, 1),
  fill(1, 10, 100, 1),
  fill(1, 11, 0, 1),
  fill(1, 12, -40, 1),
  fill(2, 9, 0, 1),
  fill(2, 10, 20, 1),
  fill(2, 11, 0, 1),
  fill(2, 12, -10, 1),
  fill(2, 13, -5, 1),
];

describe('performance metrics', () => {
  const m = computePerformanceMetrics(sample, d(1000));

  it('counts fills, closes, wins and losses (a close is a fill that realized a result)', () => {
    expect(m.fills).toBe(9);
    expect(m.closes).toBe(5);
    expect(m.wins).toBe(2);
    expect(m.losses).toBe(3);
    expect(m.winRatePct).toBe('40.00');
  });

  it('gross amounts, profit factor, averages, payoff and expectancy', () => {
    expect(m.grossProfit).toBe('120');
    expect(m.grossLoss).toBe('55');
    expect(m.profitFactor).toBe('2.18');
    expect(m.averageWin).toBe('60.00');
    expect(m.averageLoss).toBe('18.33');
    expect(m.payoffRatio).toBe('3.27');
    // Closes net of their own fee: (100 - 1 - 40 - 1 + 20 - 1 - 10 - 1 - 5 - 1) / 5
    expect(m.expectancy).toBe('12.00');
    expect(m.largestWin).toBe('100');
    expect(m.largestLoss).toBe('40');
  });

  it('fees and the net result cover every fill', () => {
    expect(m.totalFees).toBe('9');
    expect(m.netRealizedPnl).toBe('56');
  });

  it('streaks follow the order of the closes', () => {
    expect(m.maxConsecutiveWins).toBe(1);
    expect(m.maxConsecutiveLosses).toBe(2);
    expect(m.currentStreak).toEqual({ type: 'LOSS', length: 2 });
  });

  it('daily net result, cumulative result, best and worst day (UTC days)', () => {
    expect(m.daily).toEqual([
      { date: '2026-11-01', net: '56', fills: 4, cumulative: '56' },
      { date: '2026-11-02', net: '0', fills: 5, cumulative: '56' },
    ]);
    expect(m.tradingDays).toBe(2);
    expect(m.profitableDays).toBe(1);
    expect(m.bestDay).toEqual({ date: '2026-11-01', net: '56' });
    expect(m.worstDay).toEqual({ date: '2026-11-02', net: '0' });
  });

  it('realized drawdown is the largest fall from the running peak, also as percent of the starting balance', () => {
    // Cumulative after each fill: -1, 98, 97, 56, 55, 74, 73, 62, 56. Peak 98, lowest point after it 55.
    expect(m.maxRealizedDrawdown).toBe('43');
    expect(m.maxRealizedDrawdownPct).toBe('4.30');
    expect(computePerformanceMetrics(sample).maxRealizedDrawdownPct).toBeNull();
  });

  it('does not depend on the order of the input', () => {
    const shuffled = [...sample].reverse();
    expect(computePerformanceMetrics(shuffled, d(1000))).toEqual(m);
  });
});

describe('performance metrics edge cases', () => {
  it('no fills: empty figures, nothing divides by zero', () => {
    const m = computePerformanceMetrics([]);
    expect(m.fills).toBe(0);
    expect(m.closes).toBe(0);
    expect(m.winRatePct).toBeNull();
    expect(m.profitFactor).toBeNull();
    expect(m.averageWin).toBeNull();
    expect(m.averageLoss).toBeNull();
    expect(m.payoffRatio).toBeNull();
    expect(m.expectancy).toBeNull();
    expect(m.currentStreak).toEqual({ type: 'NONE', length: 0 });
    expect(m.maxRealizedDrawdown).toBe('0');
    expect(m.bestDay).toBeNull();
    expect(m.worstDay).toBeNull();
    expect(m.daily).toEqual([]);
  });

  it('only winning closes: the profit factor is undefined (null), not infinite', () => {
    const m = computePerformanceMetrics([fill(1, 9, 50, 1), fill(1, 10, 30, 1)]);
    expect(m.wins).toBe(2);
    expect(m.losses).toBe(0);
    expect(m.profitFactor).toBeNull();
    expect(m.payoffRatio).toBeNull();
    expect(m.winRatePct).toBe('100.00');
    expect(m.maxConsecutiveWins).toBe(2);
  });

  it('only opening fills: fees are counted, there are no closes', () => {
    const m = computePerformanceMetrics([fill(1, 9, 0, 2)]);
    expect(m.closes).toBe(0);
    expect(m.totalFees).toBe('2');
    expect(m.netRealizedPnl).toBe('-2');
    expect(m.maxRealizedDrawdown).toBe('2');
  });

  it('fills after midnight UTC belong to the next trading day', () => {
    const m = computePerformanceMetrics([{ at: Date.UTC(2026, 10, 1, 23, 59, 59), realizedPnl: d(1), fee: d(0) }, { at: Date.UTC(2026, 10, 2, 0, 0, 0), realizedPnl: d(1), fee: d(0) }]);
    expect(m.daily.map((x) => x.date)).toEqual(['2026-11-01', '2026-11-02']);
  });
});