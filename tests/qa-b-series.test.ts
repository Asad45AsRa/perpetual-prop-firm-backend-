// QA handover B-series regression tests (pure rules, no database).
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { fundingCashflow } from '../src/modules/trading/engine/calculations';
import { computeFloors, evalEligibleNet, evaluateRisk, isEligibleTargetMet, isHardBreach, type RiskInput } from '../src/modules/risk/risk-rules';
import { planFullFill } from '../src/modules/trading/engine/execution';
import type { BookSnapshot } from '../src/modules/trading/engine/orderbook';

const d = (v: Decimal.Value) => new Decimal(v);

// Manual QA account of the handover: 100k, 5% daily, 10% static, 8% target
const base: RiskInput = {
  stage: 'CHALLENGE',
  startingBalance: d(100000),
  dayStartBalance: d(100000),
  equity: d(100000),
  dailyLossPct: d(5),
  maxDrawdownPct: d(10),
  profitTargetPct: d(8),
};

describe('B23 static hard breach binds independently', () => {
  // Day start 93,000: daily floor = 93,000 - 5,000 = 88,000 which is BELOW the static floor 90,000
  const input = { ...base, dayStartBalance: d(93000) };
  const floors = computeFloors(input);

  it('uses the static floor when it is the higher one', () => {
    expect(floors.staticFloor.toString()).toBe('90000');
    expect(floors.effectiveFloor.toString()).toBe('90000');
    expect(floors.bindingRule).toBe('MAX_DRAWDOWN');
  });

  it('one smallest unit above, equality and below the floor', () => {
    expect(isHardBreach(d('90000.00000001'), floors)).toBe(false);
    expect(isHardBreach(d('90000'), floors)).toBe(true);
    expect(isHardBreach(d('89999.99999999'), floors)).toBe(true);
    expect(evaluateRisk({ ...input, equity: d('90000') }).breach).toBeTruthy();
  });
});

describe('B05 official target progress uses the eligible CLOSED net only', () => {
  const target = d(8000);
  it('floating profit and positive funding never pass the target', () => {
    // closed PnL 7,000, fees 100, funding +2,000 (positive funding is excluded) -> 6,900
    const net = evalEligibleNet(d(7000), d(100), d(2000));
    expect(net.toString()).toBe('6900');
    expect(isEligibleTargetMet(net, target)).toBe(false);
    // floating PnL of +5,000 would project above the target, but the OFFICIAL net is unchanged
    expect(isEligibleTargetMet(net.plus(5000).minus(0), target)).toBe(true);
    expect(isEligibleTargetMet(net, target)).toBe(false);
  });
  it('negative funding reduces the eligible net, target met exactly at the target', () => {
    expect(evalEligibleNet(d(8100), d(50), d(-50)).toString()).toBe('8000');
    expect(isEligibleTargetMet(d(8000), target)).toBe(true);
  });
});

describe('B27 funding sign and precision', () => {
  const oracle = d('90000');
  const rate = d('0.0000125');
  it('positive rate: long pays, short receives', () => {
    expect(fundingCashflow('LONG', d(1), oracle, rate).toString()).toBe('-1.125');
    expect(fundingCashflow('SHORT', d(1), oracle, rate).toString()).toBe('1.125');
  });
  it('negative rate: long receives, short pays', () => {
    expect(fundingCashflow('LONG', d(1), oracle, d('-0.0000125')).toString()).toBe('1.125');
    expect(fundingCashflow('SHORT', d(1), oracle, d('-0.0000125')).toString()).toBe('-1.125');
  });
  it('zero rate pays nothing and tiny sizes keep exact decimals', () => {
    expect(fundingCashflow('LONG', d(1), oracle, 0).isZero()).toBe(true);
    expect(fundingCashflow('LONG', d('0.00001'), oracle, rate).toString()).toBe('-0.00001125');
  });
});

describe('B03 manual price protection edges', () => {
  const lv = (p: string, s: string) => ({ price: d(p), size: d(s) });
  const book = (asks: Array<[string, string]>): BookSnapshot => ({
    symbol: 'T',
    bids: [lv('99.9', '10')],
    asks: asks.map(([p, s]) => lv(p, s)),
    receivedAt: 1,
    exchangeTime: 1,
    seq: 1,
  });
  // Mid = (99.9 + 100.1) / 2 = 100, bound = 100.5
  it('a level exactly at the bound passes, just over fails', () => {
    expect(planFullFill(book([['100.1', '1'], ['100.5', '1']]), 'BUY', d(2), { manualGuard: true }).ok).toBe(true);
    expect(planFullFill(book([['100.1', '1'], ['100.51', '1']]), 'BUY', d(2), { manualGuard: true }).ok).toBe(false);
  });
  it('a good VWAP never excuses one out-of-bound tail level', () => {
    const plan = planFullFill(book([['100.1', '100'], ['100.6', '1']]), 'BUY', d(101), { manualGuard: true });
    expect(plan.ok).toBe(false);
  });
});