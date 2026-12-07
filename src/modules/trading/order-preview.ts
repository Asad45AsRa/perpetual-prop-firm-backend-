import type { OrderSide, OrderType } from '@prisma/client';
import type { Tx } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { Decimal, toD, ZERO } from '../../utils/decimal';
import { priceFeed } from '../markets/price-feed';
import { buttonQty, CAPACITY_BUTTONS } from './engine/capacity';
import { computeMetrics, symbolSideNotional } from './engine/exposure';
import { floorToStep as floorQty, planFullFill } from './engine/execution';
import { feeAmount, resolveFeeRate } from './engine/fees';
import { estimateLiquidationPrice, type LiquidationLeg } from './engine/liquidation';
import { isBookMarketable } from './engine/matching';
import { isDivergenceExceeded } from './engine/market-policy';
import { bestAsk, bestBid } from './engine/orderbook';
import { classifyOrder, closingLegOf, openingSideOf } from './engine/positions';
import { previewExit, validateBracketLeg } from './engine/protective';
import { checkPrice, checkSize } from './engine/validation';
import { computeCapacity, legsFromRows, liquidityLimitUsd, liveQuote, loadState, reservationFor, type BracketParams } from './order-engine';
import { isHardBreach } from '../risk/risk-rules';
import { rulesOf } from '../risk/account-rules';

// =====================================================================
// Trade preview for the order ticket (spec: Trading V5.2 sections 3, 5, 7 and 8).
// A READ-ONLY calculation on the account state and the LIVE verified book / mark. It writes nothing, reserves nothing and
// reports what the order engine would decide, including the FIRST binding limit, the actionable maximum quantity, the
// 25 / 50 / 75 / 100 percent buttons, the L2 VWAP of the order, the estimated exit P&L of an attached TP / SL and an
// APPROXIMATE conditional liquidation estimate. The real fill can differ: the confirmation re-validates everything.
// =====================================================================

export interface PreviewInput {
  accountId: string;
  symbol: string;
  side: OrderSide;
  type: 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'STOP_LIMIT';
  // Exactly one way to give the quantity: coin size, USD value, or margin (value = margin x leverage)
  size?: Decimal | null;
  notionalUsd?: Decimal | null;
  marginUsd?: Decimal | null;
  leverage: number;
  limitPrice?: Decimal | null;
  triggerPrice?: Decimal | null;
  reduceOnly: boolean;
  postOnly: boolean;
  // TP / SL intents of the entry: the preview estimates the exit P&L of each leg
  bracket?: BracketParams | null;
  // Percentage button (25 / 50 / 75 / 100): the size is that share of the actionable maximum quantity
  capacityPct?: 25 | 50 | 75 | 100 | null;
}

interface Limit {
  code: string;
  message: string;
  maxNotionalUsd: Decimal;
}

export async function previewOrder(tx: Tx, input: PreviewInput) {
  const market = await tx.market.findUnique({ where: { symbol: input.symbol.toUpperCase() } });
  if (!market || !market.isEnabled) throw ApiError.unprocessable('MARKET_DISABLED', 'Market is not available');
  const account = await tx.tradingAccount.findUniqueOrThrow({ where: { id: input.accountId }, include: { plan: true } });
  const rules = rulesOf(account);

  const base = {
    symbol: market.symbol,
    side: input.side,
    type: input.type as OrderType,
    feedStatus: priceFeed.feedStatus(market.symbol),
    // Optimistic version: send it back as expectedAccountVersion when the order is confirmed
    accountVersion: account.eventSeq,
  };

  // Stale data blocks the ticket, the same way it blocks the order. Capacity is zero while the data cannot be verified.
  if (!priceFeed.isFresh(market.symbol)) {
    return {
      ...base,
      status: 'BLOCKED' as const,
      maxQty: '0',
      maxNotionalUsd: '0',
      rejection: { code: 'MARKET_FEED_STALE', stableCode: 'MARKET_DATA_STALE', message: 'Price is outdated, trading is temporarily blocked' },
    };
  }
  const quote = liveQuote(market.symbol, false);
  const q = { bid: bestBid(quote.book), ask: bestAsk(quote.book), mark: quote.mark };
  const mid = q.bid && q.ask ? q.bid.plus(q.ask).div(2) : quote.mark;
  const state = await loadState(tx, input.accountId, new Set());

  const leverageCap = Math.min(market.maxLeverage, rules.maxLeverage);
  const leverage = input.leverage;
  const step = toD(market.sizeStep);
  const limit = input.limitPrice ?? null;
  const marketable = input.type === 'LIMIT' && limit ? isBookMarketable(input.side, limit, q) : false;
  const liquidity: 'MAKER' | 'TAKER' = input.type === 'LIMIT' && !marketable ? 'MAKER' : 'TAKER';
  const takerRate = resolveFeeRate({ marketType: market.marketType, liquidity: 'TAKER', schedule: state.settings.fees, makerOverride: market.makerFeeRate, takerOverride: market.takerFeeRate });
  const feeRate = resolveFeeRate({ marketType: market.marketType, liquidity, schedule: state.settings.fees, makerOverride: market.makerFeeRate, takerOverride: market.takerFeeRate });

  // Unit price used to turn a USD value / margin / capacity share into a quantity: the best price on the side that fills
  const bestOpposite = (input.side === 'BUY' ? q.ask : q.bid) ?? quote.mark;
  const unitPrice =
    input.type === 'LIMIT' && limit ? limit : input.type === 'STOP_MARKET' && input.triggerPrice ? input.triggerPrice : input.type === 'STOP_LIMIT' && input.limitPrice ? input.limitPrice : bestOpposite;

  // ---- actionable capacity (V5.2 section 3): margin + fee, exposure room, symbol cap and the 10 percent depth cap ----
  const capacity = computeCapacity({ state, market, quote, side: input.side, leverage, feeRate: takerRate, referencePrice: unitPrice, accountActive: account.status === 'ACTIVE' });
  const buttons = CAPACITY_BUTTONS.map((p) => ({ pct: p * 100, size: buttonQty(capacity.maxQty, p, step).toFixed() }));

  let size: Decimal;
  const floorToStep = (v: Decimal) => floorQty(v, step);
  if (input.capacityPct) size = buttonQty(capacity.maxQty, input.capacityPct / 100, step);
  else if (input.size) size = input.size;
  else if (input.notionalUsd) size = floorToStep(input.notionalUsd.div(unitPrice));
  else if (input.marginUsd) size = floorToStep(input.marginUsd.mul(leverage).div(unitPrice));
  else throw ApiError.badRequest('Send size, notionalUsd, marginUsd or capacityPct');

  // ---- what the order does to the position (one-way) ----
  const symbolRows = state.rows.filter((r) => r.symbol === market.symbol);
  const legOf = (side: 'LONG' | 'SHORT') => {
    const r = symbolRows.find((x) => x.side === side);
    return r ? { side, size: r.size } : null;
  };
  const cls = classifyOrder('ONE_WAY', input.side, null, legOf('LONG'), legOf('SHORT'), size);
  const reduceOnly = input.reduceOnly;
  const openSize = reduceOnly ? ZERO : cls.openSize;

  // ---- execution estimate from the verified L2 book (VWAP), the same plan the engine would use ----
  let vwap: Decimal | null = null;
  let eligibleSize: Decimal | null = null;
  let guardFailure: string | null = null;
  let pendingReason: string | null = null;
  if (input.type === 'MARKET' && size.gt(0)) {
    const plan = planFullFill(quote.book, input.side, size, { manualGuard: true });
    if (plan.ok) vwap = plan.vwap;
    else {
      eligibleSize = plan.eligibleSize;
      guardFailure = plan.failure;
    }
  } else if (input.type === 'LIMIT' && marketable && limit && size.gt(0)) {
    const plan = planFullFill(quote.book, input.side, size, { limitPrice: limit });
    if (plan.ok) vwap = plan.vwap;
    else {
      eligibleSize = plan.eligibleSize;
      pendingReason = plan.failure === 'INVALID_MARKET_SNAPSHOT' ? 'INVALID_MARKET_SNAPSHOT' : 'LIMIT_FULL_DEPTH_UNAVAILABLE';
    }
  }
  const referencePrice = vwap ?? unitPrice;

  const notional = size.mul(referencePrice);
  const openNotional = openSize.mul(referencePrice);
  const closeNotional = notional.minus(openNotional);

  // ---- fees and margin of THIS order ----
  const fee = feeAmount(notional, feeRate);
  const initialMargin = openNotional.div(leverage);
  // A resting order reserves margin + a taker fee buffer until it fills or is cancelled
  const pendingMargin = (liquidity === 'MAKER' || pendingReason) && openSize.gt(0) ? reservationFor(openSize, referencePrice, leverage, takerRate) : ZERO;

  // ---- account metrics before / after ----
  const legsBefore = legsFromRows(state.rows, market.symbol, quote.mark);
  const before = computeMetrics(state.balance, legsBefore, state.working, { liabilities: state.liabilities, holds: state.holds });
  const grossCapUsd = before.equity.mul(state.grossMultiple);

  const symbolSideBefore = symbolSideNotional(legsBefore, state.working, market.symbol, openingSideOf(input.side));
  const symbolCap = market.maxNotionalUsd ? toD(market.maxNotionalUsd) : null;
  const newLeg = openSize.gt(0) && !symbolRows.some((r) => r.side === openingSideOf(input.side));

  // ---- the limits that can bind a NEW entry, each as a maximum notional ----
  const limits: Limit[] = [];
  const nonNegative = (v: Decimal) => Decimal.max(v, ZERO);
  limits.push({
    code: 'INSUFFICIENT_MARGIN',
    message: 'Not enough margin capacity',
    maxNotionalUsd: nonNegative(before.marginCapacityRaw).div(new Decimal(1).div(leverage).plus(feeRate)),
  });
  limits.push({
    code: 'GROSS_EXPOSURE_CAP',
    message: `Total exposure is limited to ${state.grossMultiple}x equity`,
    maxNotionalUsd: nonNegative(grossCapUsd.minus(before.grossWithOrders)),
  });
  if (symbolCap) limits.push({ code: 'POSITION_CAP', message: `${market.symbol} position limit`, maxNotionalUsd: nonNegative(symbolCap.minus(symbolSideBefore)) });
  const liquidityCap = liquidityLimitUsd(market.symbol, input.side);
  if (liquidityCap) limits.push({ code: 'LIQUIDITY_GUARD', message: 'Visible liquidity limit (10 percent of the 30 second median depth)', maxNotionalUsd: liquidityCap });
  if (newLeg && state.rows.length >= state.settings.maxPositionLegs) {
    limits.push({ code: 'OPEN_POSITION_LIMIT', message: `At most ${state.settings.maxPositionLegs} open positions`, maxNotionalUsd: ZERO });
  }
  const binding = [...limits].sort((a, b) => a.maxNotionalUsd.cmp(b.maxNotionalUsd))[0] ?? null;

  // ---- TP / SL intents: direction check and estimated exit P&L (entry fee and funding are not deducted twice) ----
  const bracketOut: Array<Record<string, unknown>> = [];
  if (input.bracket && openSize.gt(0)) {
    const leg = openingSideOf(input.side);
    const entryRef = input.type === 'MARKET' || marketable ? referencePrice : (limit ?? input.triggerPrice ?? quote.mark);
    for (const [kind, l] of [['TAKE_PROFIT', input.bracket.takeProfit], ['STOP_LOSS', input.bracket.stopLoss]] as const) {
      if (!l) continue;
      const exitPrice = l.type === 'LIMIT' && l.limit ? l.limit : l.trigger;
      const est = previewExit(leg, entryRef, exitPrice, openSize, takerRate);
      bracketOut.push({
        kind,
        exitExecution: l.type,
        trigger: l.trigger.toFixed(),
        limit: l.limit?.toFixed() ?? null,
        exitPreviewPrice: exitPrice.toFixed(),
        estimatedGross: est.gross.toFixed(6),
        estimatedExitFee: est.fee.toFixed(6),
        estimatedIncrementalNet: est.incrementalNet.toFixed(6),
        issues: validateBracketLeg(kind, leg, l, entryRef),
        note: 'Estimate only. The real exit fill, fee and funding can differ.',
      });
    }
  }

  // ---- APPROXIMATE conditional liquidation estimate of the position this order would create ----
  let liquidationEstimate: { status: string; price: string | null; reason: string | null; note: string } | null = null;
  if (openSize.gt(0) && !reduceOnly) {
    const hyp = (() => {
      const same = symbolRows.find((r) => r.side === openingSideOf(input.side));
      const opposite = symbolRows.find((r) => r.side !== openingSideOf(input.side));
      if (opposite) return null; // flipping / reducing: no clean estimate
      const total = (same?.size ?? ZERO).plus(openSize);
      const entry = (same ? same.entryPrice.mul(same.size) : ZERO).plus(openSize.mul(referencePrice)).div(total);
      return { size: total, entry };
    })();
    if (hyp) {
      const others: LiquidationLeg[] = legsBefore
        .filter((l) => l.marketKey !== market.symbol)
        .map((l) => ({ marketKey: l.marketKey, side: l.side, size: l.size, entryPrice: l.entryPrice, mark: l.mark, maxLeverage: l.maxLeverage }));
      const est = estimateLiquidationPrice({
        balance: state.balance.minus(liquidity === 'TAKER' ? fee : ZERO),
        liabilities: state.liabilities,
        legs: [...others, { marketKey: market.symbol, side: openingSideOf(input.side), size: hyp.size, entryPrice: hyp.entry, mark: quote.mark, maxLeverage: market.maxLeverage }],
        marketKey: market.symbol,
        hasPendingOrders: state.working.length > 0,
      });
      liquidationEstimate = { status: est.status, price: est.price ? est.price.toFixed(2) : null, reason: est.reason, note: est.note };
    }
  }

  // ---- the first rule that rejects THIS order (same order as the engine) ----
  let rejection: { code: string; stableCode?: string; message: string; details?: unknown } | null = null;
  const fail = (code: string, message: string, stableCode?: string, details?: unknown) => {
    if (!rejection) rejection = { code, message, ...(stableCode ? { stableCode } : {}), ...(details ? { details } : {}) };
  };
  if (account.status !== 'ACTIVE' && !(account.status === 'PASS_CANDIDATE' && reduceOnly)) fail('ACCOUNT_NOT_ACTIVE', 'This account cannot trade', ['BREACHED', 'DISABLED', 'CLOSURE_PENDING'].includes(account.status) ? 'ACCOUNT_BREACHED' : 'ACCOUNT_NOT_ACTIVE');
  // B18: a reduce-only order must report the POSITION reason (never a liquidity message): no position, or larger than the position
  if (reduceOnly) {
    const closingLeg = symbolRows.find((r) => r.side === closingLegOf(input.side));
    if (!closingLeg || closingLeg.size.lte(0)) fail('NO_POSITION', 'There is no open position to reduce', 'REDUCE_ONLY_NO_POSITION');
    else if (size.gt(closingLeg.size)) fail('REDUCE_ONLY_EXCESS', `Reduce-only quantity is larger than the open position (${closingLeg.size.toFixed()}). The order would reverse the position, so it was not accepted.`, 'REDUCE_ONLY_EXCESS');
  }
  if (checkSize(size, { sizeStep: market.sizeStep, minSize: market.minSize }) !== 'OK') fail('INVALID_LOT', `Size must be a multiple of ${market.sizeStep.toString()} (minimum ${market.minSize.toString()})`);
  if (limit && !checkPrice(limit, { pricePrecision: market.pricePrecision, priceTick: market.priceTick })) fail('INVALID_TICK', `Price must be a multiple of ${market.priceTick.toString()}`);
  if (input.postOnly && marketable) fail('POST_ONLY_WOULD_TAKE', 'A post-only order would execute immediately', 'POST_ONLY_WOULD_CROSS');
  if (guardFailure) {
    fail(guardFailure === 'INVALID_MARKET_SNAPSHOT' ? 'INVALID_MARKET_SNAPSHOT' : 'PRICE_PROTECTION_EXCEEDED', 'The full order cannot be filled inside the 0.5 percent price protection of the current Mid', undefined, {
      eligibleSize: eligibleSize?.toFixed() ?? null,
      guardBound: (input.side === 'BUY' ? mid.mul('1.005') : mid.mul('0.995')).toFixed(),
    });
  }
  if (openSize.gt(0)) {
    if (market.isCloseOnly) fail('MARKET_CLOSE_ONLY', `${market.symbol} only accepts orders that reduce a position`);
    if (leverage < 1 || leverage > leverageCap) fail('LEVERAGE_CAP', `Leverage must be between 1 and ${leverageCap}`, 'LEVERAGE_TOO_HIGH');
    if (isDivergenceExceeded(market.symbol, priceFeed.divergencePct(market.symbol))) fail('MARKET_PRICE_DIVERGENCE', 'New positions are paused: book and mark disagree');
    if (notional.lt(toD(market.minNotionalUsd))) fail('BELOW_MIN_NOTIONAL', `Minimum order value is ${market.minNotionalUsd.toString()} USD`);
    if (!liquidityCap) fail('LIQUIDITY_UNAVAILABLE', 'Order book depth is not available yet', 'ENTRY_LIQUIDITY_10PCT');
    for (const l of limits) {
      if (openNotional.gt(l.maxNotionalUsd)) {
        fail(l.code, l.message, l.code === 'LIQUIDITY_GUARD' ? 'ENTRY_LIQUIDITY_10PCT' : l.code === 'GROSS_EXPOSURE_CAP' ? 'GROSS_EXPOSURE_LIMIT' : undefined, { maxQty: capacity.maxQty.toFixed() });
      }
    }
    // A taker entry books its fee at once: refused when the equity after the fee would be at or below a risk floor (same rule as the engine)
    if (liquidity === 'TAKER' && !pendingReason && isHardBreach(before.equity.minus(fee), state.floors)) {
      fail('WOULD_BREACH', 'This order would take the account to its daily or static loss limit');
    }
  }
  if (input.bracket) {
    const issues = bracketOut.flatMap((b) => (b.issues as string[]).map((i) => `${b.kind}:${i}`));
    if (issues.length > 0) fail('INVALID_TP_SL', 'The take-profit / stop-loss setup needs correction or confirmation of the atypical setup', 'INVALID_TP_SL', { issues });
  }

  const balanceAfter = state.balance.minus(liquidity === 'TAKER' || closeNotional.gt(0) ? fee : ZERO);
  return {
    ...base,
    status: rejection ? ('BLOCKED' as const) : ('READY' as const),
    markPrice: quote.mark.toFixed(),
    midPrice: mid.toFixed(),
    // Estimated execution price: the L2 VWAP for an order that fills now, otherwise the order price / best opposite price
    referencePrice: referencePrice.toFixed(),
    estimatedVwap: vwap ? vwap.toFixed() : null,
    // Why the order would wait instead of filling now (marketable limit without full price-qualified depth)
    pendingReason,
    liquidity,
    size: size.toFixed(),
    notionalUsd: notional.toFixed(2),
    openNotionalUsd: openNotional.toFixed(2),
    closeNotionalUsd: closeNotional.toFixed(2),
    leverage,
    maxLeverage: leverageCap,
    initialMargin: initialMargin.toFixed(6),
    pendingMargin: pendingMargin.toFixed(6),
    feeRate: feeRate.toFixed(),
    estimatedFee: fee.toFixed(6),
    balanceAfterFee: balanceAfter.toFixed(6),
    marginCapacity: before.availableMargin.toFixed(6),
    liabilities: state.liabilities.toFixed(6),
    holds: state.holds.toFixed(6),
    // Risk room: equity above the effective (daily / static) floor, before and after the entry fee
    effectiveFloor: state.floors.effectiveFloor.toFixed(6),
    riskRoom: before.equity.minus(state.floors.effectiveFloor).toFixed(6),
    riskRoomAfterFee: before.equity.minus(fee).minus(state.floors.effectiveFloor).toFixed(6),
    grossExposure: before.grossWithOrders.toFixed(2),
    grossExposureLimit: grossCapUsd.toFixed(2),
    // Largest valid notional of a NEW entry right now and the rule that sets it
    // B08: the legacy fields describe ACTIONABLE capacity as well. A breached / locked / unverified account shows 0 and the real reason,
    // the figure that ignores the account state is only available under the explicit "theoretical" name.
    maxNotionalUsd: capacity.binding === 'ACCOUNT_NOT_ACTIVE' ? '0.00' : binding ? binding.maxNotionalUsd.toFixed(2) : null,
    binding: capacity.binding === 'ACCOUNT_NOT_ACTIVE' ? { code: 'ACCOUNT_NOT_ACTIVE', message: 'This account cannot open new positions' } : binding ? { code: binding.code, message: binding.message } : null,
    theoreticalMaxNotionalUsd: binding ? binding.maxNotionalUsd.toFixed(2) : null,
    // Actionable capacity of the ticket: a locked / breached / unverified account shows 0 here even when free margin is positive
    capacity: {
      maxNotionalUsd: capacity.maxNotional.toFixed(2),
      maxQty: capacity.maxQty.toFixed(),
      theoreticalNotionalUsd: capacity.theoreticalNotional.toFixed(2),
      binding: capacity.binding,
      buttons,
    },
    maxQty: capacity.maxQty.toFixed(),
    bracket: bracketOut,
    liquidationEstimate,
    rejection,
    note: 'Estimate from the verified L2 order book. Ordinary orders fill in full at the L2 VWAP or not at all. The confirmation re-validates everything.',
  };
}