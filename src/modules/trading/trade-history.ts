import Decimal from 'decimal.js';

// =====================================================================
// Closed trades rebuilt from every fill of one account (pure, no database).
//
// Spec v1 keeps one net position per symbol, so replaying the fills in time order gives each position epoch:
//   - an epoch opens when the position leaves flat and ends when it is flat again; a fill that crosses zero
//     closes the old epoch and opens a new one at that fill's time (a flip / reversal);
//   - every fill that reduces a position is one closed trade: opened = start of its epoch, closed = fill time;
//   - entry fees and funding of an epoch are pooled and handed to each close by quantity
//     (closed size / open size), so the trades of an epoch add up exactly to what the epoch paid;
//   - the part of a flipping fill's fee that opened the new side goes to the new epoch.
// Nothing is invented: a trade whose epoch was opened before the first fill we have keeps openedAt null.
// =====================================================================

export interface TradeFillInput {
  id: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  price: Decimal;
  size: Decimal;
  fee: Decimal;
  realizedPnl: Decimal;
  at: Date;
}

export interface TradeFundingInput {
  symbol: string;
  // Signed: negative = paid, positive = received
  amount: Decimal;
  at: Date;
}

export interface ClosedTrade {
  // Id of the closing fill
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  size: Decimal;
  entryPrice: Decimal;
  exitPrice: Decimal;
  openedAt: Date | null;
  closedAt: Date;
  gross: Decimal;
  entryFee: Decimal;
  exitFee: Decimal;
  funding: Decimal;
  // gross - entryFee - exitFee + funding
  net: Decimal;
}

interface Epoch {
  // Signed size: positive long, negative short
  qty: Decimal;
  entryPrice: Decimal;
  openedAt: Date | null;
  feePool: Decimal;
  fundingPool: Decimal;
}

const ZERO = new Decimal(0);

export function buildTradeHistory(fills: TradeFillInput[], funding: TradeFundingInput[] = []) {
  type Ev = { at: number; order: number; fill?: TradeFillInput; funding?: TradeFundingInput };
  // Funding of an hour is charged on the position held at that boundary, so it sorts before fills of the same instant.
  const events: Ev[] = [
    ...funding.map((f) => ({ at: f.at.getTime(), order: 0, funding: f })),
    ...fills.map((f) => ({ at: f.at.getTime(), order: 1, fill: f })),
  ].sort((a, b) => a.at - b.at || a.order - b.order);

  const open = new Map<string, Epoch>();
  const trades: ClosedTrade[] = [];
  let unattributedFunding = ZERO;

  for (const ev of events) {
    if (ev.funding) {
      const e = open.get(ev.funding.symbol);
      if (e && !e.qty.isZero()) e.fundingPool = e.fundingPool.plus(ev.funding.amount);
      else unattributedFunding = unattributedFunding.plus(ev.funding.amount);
      continue;
    }
    const f = ev.fill!;
    const delta = f.side === 'BUY' ? f.size : f.size.neg();
    const e = open.get(f.symbol) ?? { qty: ZERO, entryPrice: ZERO, openedAt: null, feePool: ZERO, fundingPool: ZERO };

    const reduces = !e.qty.isZero() && e.qty.isPositive() !== delta.isPositive();
    if (!reduces) {
      // Opening or adding: average entry, the epoch keeps its first open time
      const newQty = e.qty.plus(delta);
      e.entryPrice = e.qty.isZero() ? f.price : e.entryPrice.mul(e.qty.abs()).plus(f.price.mul(f.size)).div(newQty.abs());
      if (e.qty.isZero()) e.openedAt = f.at;
      e.qty = newQty;
      e.feePool = e.feePool.plus(f.fee);
      open.set(f.symbol, e);
      continue;
    }

    const closeQty = Decimal.min(f.size, e.qty.abs());
    const part = (v: Decimal, of: Decimal) => v.mul(closeQty).div(of); // multiply first: exact thirds

    const entryFee = part(e.feePool, e.qty.abs());
    const fund = part(e.fundingPool, e.qty.abs());
    const exitFee = part(f.fee, f.size);
    trades.push({
      id: f.id,
      symbol: f.symbol,
      side: e.qty.isPositive() ? 'LONG' : 'SHORT',
      size: closeQty,
      entryPrice: e.entryPrice,
      exitPrice: f.price,
      openedAt: e.openedAt,
      closedAt: f.at,
      gross: f.realizedPnl,
      entryFee,
      exitFee,
      funding: fund,
      net: f.realizedPnl.minus(entryFee).minus(exitFee).plus(fund),
    });
    e.feePool = e.feePool.minus(entryFee);
    e.fundingPool = e.fundingPool.minus(fund);
    e.qty = e.qty.plus(delta.isPositive() ? closeQty : closeQty.neg());

    const rest = f.size.minus(closeQty);
    if (rest.gt(0)) {
      // Flip: the remainder opens a new epoch on the other side
      open.set(f.symbol, { qty: delta.isPositive() ? rest : rest.neg(), entryPrice: f.price, openedAt: f.at, feePool: f.fee.minus(exitFee), fundingPool: ZERO });
    } else if (e.qty.isZero()) {
      open.delete(f.symbol);
    } else {
      open.set(f.symbol, e);
    }
  }

  // Fees and funding of positions that are still open (not yet part of a closed trade)
  let openFees = ZERO;
  let openFunding = ZERO;
  for (const e of open.values()) {
    openFees = openFees.plus(e.feePool);
    openFunding = openFunding.plus(e.fundingPool);
  }
  return { trades: trades.reverse(), openFees, openFunding: openFunding.plus(unattributedFunding) };
}
