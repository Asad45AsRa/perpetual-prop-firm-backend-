import type { OrderStatus } from '@prisma/client';
import type { Tx } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { findBurstDuplicate, normalizeDuplicateWindow, orderPayloadDiff, type OrderShape, type RecentOrder } from '../risk/risk-guards';
import { getSetting } from '../settings/settings.service';
import { lockAccount, type OrderParams } from './order-engine';

// =====================================================================
// Account-level order safety, checked BEFORE the order engine runs (inside the same transaction).
//
//   1. Idempotency key reuse : a clientOrderId / Idempotency-Key that already belongs to an order may only be retried with the
//                              SAME order. A different order under the same key is refused (IDEMPOTENCY_KEY_REUSED), so a client
//                              can never believe that a new order was placed when the server only returned the old one.
//                              A genuine retry passes through and the engine answers with the original order.
//   2. Duplicate order burst : an identical new order sent again within a very short window (double click, a client that creates
//                              a fresh key for every click) is refused (DUPLICATE_ORDER). The window is the admin setting
//                              risk.duplicateOrderWindowMs (0 = off).
//
// The account row is locked first (the same lock the engine takes), so two simultaneous requests are checked one after the other.
// =====================================================================

const EXIT_TYPES = ['TAKE_PROFIT', 'STOP_LOSS'];

// Orders that count as "already sent" for the burst check (cancelled, rejected and replaced orders do not)
const BURST_STATUSES: OrderStatus[] = ['NEW', 'PARTIALLY_FILLED', 'FILLED'];

// Upper bound of orders read for the burst check (the engine allows only a few new-exposure orders per second anyway)
const BURST_LOOKUP_LIMIT = 20;

// What the trader asked for, in the same form as a stored order.
export function shapeOfParams(p: Pick<OrderParams, 'symbol' | 'side' | 'type' | 'size' | 'limitPrice' | 'triggerPrice' | 'reduceOnly' | 'postOnly' | 'closePosition'>): OrderShape {
  return {
    symbol: p.symbol.toUpperCase(),
    side: p.side,
    type: p.type,
    size: p.size ?? null,
    limitPrice: p.limitPrice ?? null,
    triggerPrice: p.triggerPrice ?? null,
    // The engine stores take-profit and stop-loss orders as reduce-only whatever the request said
    reduceOnly: EXIT_TYPES.includes(p.type) ? true : p.reduceOnly,
    postOnly: !!p.postOnly,
    closePosition: !!p.closePosition,
  };
}

export interface OrderSafetyOptions {
  // Switches the duplicate burst check on (the public order endpoint does; internal callers do not)
  guardDuplicates: boolean;
}

export async function assertOrderSafety(tx: Tx, params: OrderParams, opts: OrderSafetyOptions): Promise<void> {
  // Same lock as the engine: it is reentrant inside one transaction and orders of one account are checked one at a time
  await lockAccount(tx, params.accountId);
  const incoming = shapeOfParams(params);

  // ---- 1) idempotency key reuse ----
  if (params.clientOrderId) {
    const existing = await tx.order.findUnique({
      where: { accountId_clientOrderId: { accountId: params.accountId, clientOrderId: params.clientOrderId } },
      include: { market: { select: { symbol: true } } },
    });
    if (existing) {
      const differing = orderPayloadDiff(
        {
          symbol: existing.market.symbol,
          side: existing.side,
          type: existing.type,
          size: existing.size,
          limitPrice: existing.limitPrice,
          triggerPrice: existing.triggerPrice,
          reduceOnly: existing.reduceOnly,
          postOnly: existing.postOnly,
          closePosition: existing.closePosition,
        },
        incoming,
      );
      if (differing.length > 0) {
        throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This idempotency key was already used for a different order. Send a new key for a new order.', {
          orderId: existing.id,
          differingFields: differing,
        });
      }
      // A genuine retry: the engine returns the original order, nothing else to check
      return;
    }
  }

  // ---- 2) duplicate order burst ----
  // Only new orders of a trader: not internal / risk engine orders, not a replacement of a working order, not an exit
  if (!opts.guardDuplicates || params.force || params.replaceOrderId || incoming.reduceOnly) return;
  const windowMs = normalizeDuplicateWindow((await getSetting('risk')).duplicateOrderWindowMs);
  if (windowMs === 0) return;

  const now = Date.now();
  const rows = await tx.order.findMany({
    where: {
      accountId: params.accountId,
      createdAt: { gte: new Date(now - windowMs) },
      reduceOnly: false,
      status: { in: BURST_STATUSES },
      market: { symbol: incoming.symbol },
    },
    include: { market: { select: { symbol: true } } },
    orderBy: { createdAt: 'desc' },
    take: BURST_LOOKUP_LIMIT,
  });
  const recent: RecentOrder[] = rows.map((o) => ({
    id: o.id,
    createdAtMs: o.createdAt.getTime(),
    symbol: o.market.symbol,
    side: o.side,
    type: o.type,
    size: o.size,
    limitPrice: o.limitPrice,
    triggerPrice: o.triggerPrice,
    reduceOnly: o.reduceOnly,
    postOnly: o.postOnly,
    closePosition: o.closePosition,
  }));

  const duplicate = findBurstDuplicate(recent, incoming, now, windowMs);
  if (duplicate) {
    throw ApiError.unprocessable('DUPLICATE_ORDER', 'An identical order was just placed. Wait a moment before sending the same order again.', {
      duplicateOfOrderId: duplicate.order.id,
      windowMs,
      retryAfterMs: duplicate.retryAfterMs,
    });
  }
}