import Decimal from 'decimal.js';
import { floorToStep } from './execution';

// =====================================================================
// Pure order-ticket capacity rules (Trading V5.2 sections 3 and 5, Calculation V5.1 CE-05).
//
//   NMargin             = FreeMargin / (1 / L + feeRate)         (initial margin AND the conservative entry fee)
//   MaxOpeningNotional  = max(0, min(NMargin, ExposureRoom, SymbolCap, 0.10 x Robust30sDepth))
//   MaxQty              = floorToStep(MaxOpeningNotional / ConservativePreviewUnitPrice)
//   ButtonQty(p)        = floorToStep(MaxQty x p), p in {0.25, 0.50, 0.75, 1.00}
//   A breached / locked / inactive account has ACTIONABLE capacity 0, even when the theoretical free margin is positive.
// =====================================================================

export const CAPACITY_BUTTONS = [0.25, 0.5, 0.75, 1] as const;
export type CapacityButton = (typeof CAPACITY_BUTTONS)[number];

export interface CapacityInput {
  // Authoritative free margin: max(0, min(B, E) - UsedIM - PendingIM - holds)
  freeMargin: Decimal;
  leverage: number;
  // Fee rate used for the conservative entry fee (taker for a marketable entry)
  feeRate: Decimal.Value;
  // Room under the gross exposure cap: max(0, E x multiple - gross - reserved)
  exposureRoom: Decimal;
  // Room under the symbol notional cap, null = no per-symbol cap
  symbolRoom: Decimal | null;
  // 10 percent of the robust 30 s relevant-side depth, null = depth samples missing (opening is blocked)
  depthCap: Decimal | null;
  // False for a breached / locked / inactive / risk unverified account
  accountActionable: boolean;
}

export type CapacityLimitCode = 'ACCOUNT_NOT_ACTIVE' | 'INSUFFICIENT_MARGIN' | 'GROSS_EXPOSURE_LIMIT' | 'POSITION_CAP' | 'ENTRY_LIQUIDITY_10PCT';

export interface CapacityResult {
  // Theoretical capacity from margin only (what a locked account would still "show")
  theoreticalNotional: Decimal;
  // Actionable maximum opening notional
  maxNotional: Decimal;
  // The rule that sets the maximum (null when nothing binds, which cannot happen with a depth cap)
  binding: CapacityLimitCode | null;
}

export const marginCapNotional = (freeMargin: Decimal, leverage: number, feeRate: Decimal.Value): Decimal =>
  freeMargin.lte(0) ? new Decimal(0) : freeMargin.div(new Decimal(1).div(leverage).plus(feeRate));

export function maxOpeningNotional(input: CapacityInput): CapacityResult {
  const margin = marginCapNotional(input.freeMargin, input.leverage, input.feeRate);
  if (!input.accountActionable) return { theoreticalNotional: margin, maxNotional: new Decimal(0), binding: 'ACCOUNT_NOT_ACTIVE' };

  const candidates: Array<{ code: CapacityLimitCode; value: Decimal }> = [
    { code: 'INSUFFICIENT_MARGIN', value: margin },
    { code: 'GROSS_EXPOSURE_LIMIT', value: Decimal.max(0, input.exposureRoom) },
  ];
  if (input.symbolRoom) candidates.push({ code: 'POSITION_CAP', value: Decimal.max(0, input.symbolRoom) });
  // Missing depth samples block opening: the cap is zero
  candidates.push({ code: 'ENTRY_LIQUIDITY_10PCT', value: input.depthCap ? Decimal.max(0, input.depthCap) : new Decimal(0) });

  const first = candidates.reduce((best, c) => (c.value.lt(best.value) ? c : best));
  return { theoreticalNotional: margin, maxNotional: Decimal.max(0, first.value), binding: first.code };
}

export const maxQtyOf = (notional: Decimal, unitPrice: Decimal, step: Decimal.Value): Decimal => (unitPrice.lte(0) ? new Decimal(0) : floorToStep(notional.div(unitPrice), step));

// Quantity selected by one of the 25 / 50 / 75 / 100 percent buttons (Max = 100 percent of the same snapshot).
export const buttonQty = (maxQty: Decimal, pct: CapacityButton | number, step: Decimal.Value): Decimal => floorToStep(maxQty.mul(pct), step);

// Is an entered quantity above the actionable maximum? (ORDER_CAPACITY_EXCEEDED, never silently resized)
export const exceedsCapacity = (qty: Decimal, maxQty: Decimal): boolean => qty.gt(maxQty);