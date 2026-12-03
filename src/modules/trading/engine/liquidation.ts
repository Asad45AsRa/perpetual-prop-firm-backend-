import Decimal from 'decimal.js';
import type { PositionSide } from './calculations';
import { unrealizedPnl } from './calculations';
import { maintenanceMargin } from './market-policy';

// =====================================================================
// Conditional cross-margin liquidation ESTIMATE (Calculation V5.1 CE-09, Trading V5.2 section 8).
//
// There is no guaranteed single liquidation price in a cross account (equity moves with every position, the hard daily /
// static floors can close the account earlier, pending orders change the picture). This function only solves the portfolio
// equation for ONE symbol while every other position stays at its current mark:
//
//   LONG : C + q (P - e)  = MMother + q P m     ->  P = (MMother + q e - C) / (q (1 - m))
//   SHORT: C + q (e - P)  = MMother + q P m     ->  P = (C + q e - MMother) / (q (1 + m))
//   C = balance - liabilities + unrealized PnL of every OTHER position,  m = 0.5 / symbol max leverage
//
// The result is labelled APPROXIMATE, or UNAVAILABLE (price null) when it cannot be trusted. It is not a hard floor and not a
// promise of an execution price.
// =====================================================================

export interface LiquidationLeg {
  marketKey: string;
  side: PositionSide;
  size: Decimal;
  entryPrice: Decimal;
  mark: Decimal;
  maxLeverage: number;
}

export interface LiquidationEstimate {
  status: 'APPROXIMATE' | 'UNAVAILABLE';
  price: Decimal | null;
  // Why no price is given (null when APPROXIMATE)
  reason: string | null;
  // Fixed wording for the terminal tooltip
  note: string;
}

const NOTE = 'Approximate cross-margin estimate with all other positions unchanged. Not a guaranteed close price; the daily or static loss limit can close the account earlier.';

export function estimateLiquidationPrice(args: {
  balance: Decimal;
  // Confirmed due-but-unbooked liabilities (already part of equity)
  liabilities: Decimal;
  legs: LiquidationLeg[];
  marketKey: string;
  // True when pending opening orders exist: the estimate is then unreliable
  hasPendingOrders?: boolean;
}): LiquidationEstimate {
  const unavailable = (reason: string): LiquidationEstimate => ({ status: 'UNAVAILABLE', price: null, reason, note: NOTE });

  const own = args.legs.filter((l) => l.marketKey === args.marketKey && l.size.gt(0));
  if (own.length === 0) return unavailable('NO_POSITION');
  if (own.length > 1) return unavailable('MULTIPLE_LEGS_IN_SYMBOL');
  if (args.hasPendingOrders) return unavailable('PENDING_ORDERS_CHANGE_THE_ESTIMATE');
  const leg = own[0];
  if (leg.maxLeverage <= 0) return unavailable('SYMBOL_MAX_LEVERAGE_UNKNOWN');

  const others = args.legs.filter((l) => l !== leg && l.size.gt(0));
  const otherPnl = others.reduce((s, l) => s.plus(unrealizedPnl(l.side, l.size, l.entryPrice, l.mark)), new Decimal(0));
  const otherMm = others.reduce((s, l) => s.plus(maintenanceMargin(l.size.mul(l.mark), l.maxLeverage)), new Decimal(0));
  const c = args.balance.minus(args.liabilities).plus(otherPnl);
  const m = new Decimal('0.5').div(leg.maxLeverage);
  const q = leg.size;
  const e = leg.entryPrice;

  const price = leg.side === 'LONG' ? otherMm.plus(q.mul(e)).minus(c).div(q.mul(new Decimal(1).minus(m))) : c.plus(q.mul(e)).minus(otherMm).div(q.mul(new Decimal(1).plus(m)));
  if (!price.isFinite() || price.lte(0)) return unavailable('NO_POSITIVE_SOLUTION');
  return { status: 'APPROXIMATE', price, reason: null, note: NOTE };
}