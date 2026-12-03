import Decimal from 'decimal.js';
import type { PositionSide } from './calculations';
import { feeAmount } from './fees';

// =====================================================================
// Pure protective-exit rules (Trading Engine V5.2 TE-13 .. TE-19, Risk V5.1 RE-17).
//
//   * TP / SL are always REDUCE-ONLY and come in two child types:
//       MARKET: reduce-only L2 slices, partial fills allowed, retried until the residual is closed
//       LIMIT : price-constrained child, ALL-OR-NONE or PENDING, never converted to a Market order
//   * The trigger is the verified Mark; the trigger price and the child limit price are two separate fields.
//   * OCO: the first valid sequenced trigger wins, on the same event SL wins; a pending TP Limit never disables the SL.
//   * Close quantity never exceeds the live position: PermittedExitQty = min(requested, |position| - other closing qty).
// =====================================================================

export type ProtectiveKind = 'TAKE_PROFIT' | 'STOP_LOSS';
export type ProtectiveChildType = 'MARKET' | 'LIMIT';

// Mark trigger rule per position side (spec section 5 table).
//   LONG TP : Mark >= trigger     LONG SL : Mark <= trigger
//   SHORT TP: Mark <= trigger     SHORT SL: Mark >= trigger
export function protectiveTriggered(kind: ProtectiveKind, position: PositionSide, trigger: Decimal, mark: Decimal): boolean {
  const up = (kind === 'TAKE_PROFIT') === (position === 'LONG');
  return up ? mark.gte(trigger) : mark.lte(trigger);
}

// The order side that closes a position: a LONG is closed by SELL (bids), a SHORT by BUY (asks).
export const closingSideOf = (position: PositionSide): 'BUY' | 'SELL' => (position === 'LONG' ? 'SELL' : 'BUY');

export interface BracketLegInput {
  type: ProtectiveChildType;
  trigger: Decimal;
  // Required when type is LIMIT: minimum SELL price for a long, maximum BUY price for a short
  limit?: Decimal | null;
}

export type BracketIssue =
  | 'TRIGGER_NOT_POSITIVE'
  | 'LIMIT_REQUIRED'
  | 'LIMIT_NOT_ALLOWED_FOR_MARKET'
  | 'TP_DIRECTION_INVALID'
  | 'SL_DIRECTION_INVALID';

// Direction-aware validation of one protective leg against the entry reference price (fill price / last verified Mark).
// A trigger that is already active ("immediately active") is reported by the caller as a warning, not here.
// Returns the list of issues (empty = valid). The submitted prices are never changed silently.
export function validateBracketLeg(kind: ProtectiveKind, position: PositionSide, leg: BracketLegInput, reference: Decimal): BracketIssue[] {
  const issues: BracketIssue[] = [];
  if (leg.trigger.lte(0)) issues.push('TRIGGER_NOT_POSITIVE');
  if (leg.type === 'LIMIT') {
    if (!leg.limit || leg.limit.lte(0)) issues.push('LIMIT_REQUIRED');
  } else if (leg.limit) {
    issues.push('LIMIT_NOT_ALLOWED_FOR_MARKET');
  }
  // A take profit sits on the profitable side of the reference, a stop loss on the losing side
  const profitableUp = position === 'LONG';
  if (kind === 'TAKE_PROFIT') {
    const ok = profitableUp ? leg.trigger.gt(reference) : leg.trigger.lt(reference);
    if (!ok) issues.push('TP_DIRECTION_INVALID');
  } else {
    const ok = profitableUp ? leg.trigger.lt(reference) : leg.trigger.gt(reference);
    if (!ok) issues.push('SL_DIRECTION_INVALID');
  }
  return issues;
}

// PermittedExitQty = min(RequestedProtectiveQty, |CurrentSignedPositionQty| - OtherCommittedClosingQty), never negative.
export function permittedExitQty(requested: Decimal, positionAbsQty: Decimal, otherCommittedClosingQty: Decimal = new Decimal(0)): Decimal {
  return Decimal.max(0, Decimal.min(requested, positionAbsQty.minus(otherCommittedClosingQty)));
}

// RemainingExitQty = max(0, OriginalQty - sum(committedExitSlices)).
export function remainingExitQty(original: Decimal, committedSlices: Decimal[]): Decimal {
  return Decimal.max(0, committedSlices.reduce((left, s) => left.minus(s), original));
}

// ---------------------------------------------------------------------
// OCO
// ---------------------------------------------------------------------

export interface OcoCandidate {
  id: string;
  kind: ProtectiveKind;
  // Sequence of the verified event that triggered it (lower = earlier). Equal sequence = same valid event.
  triggerSeq: number;
}

// First genuinely sequenced valid trigger wins. On the same event the stop loss has priority.
// Returns the winner and the ids that must be cancelled (the conflicting siblings).
export function resolveOco(candidates: OcoCandidate[]): { winner: OcoCandidate | null; cancel: string[] } {
  if (candidates.length === 0) return { winner: null, cancel: [] };
  const sorted = [...candidates].sort((a, b) => a.triggerSeq - b.triggerSeq || (a.kind === 'STOP_LOSS' ? -1 : 1) - (b.kind === 'STOP_LOSS' ? -1 : 1));
  const winner = sorted[0];
  return { winner, cancel: sorted.slice(1).map((c) => c.id) };
}

// ---------------------------------------------------------------------
// Retry schedule of a triggered protective MARKET exit (spec section 10, developer question 03)
//   attempts at 0 / 500 / 1000 ms, then at most one per second through the first 30 s (at most 32 attempts in that window),
//   after 30 s the exit is PROTECTIVE_EXIT_PENDING (admin notice) and is retried at most once every 5 s, with no abandonment.
// ---------------------------------------------------------------------

export const PROTECTIVE_FAST_OFFSETS_MS = [0, 500, 1000] as const;
export const PROTECTIVE_WINDOW_MS = 30_000;
export const PROTECTIVE_WINDOW_MAX_ATTEMPTS = 32;
export const PROTECTIVE_THROTTLE_MS = 1_000;
export const PROTECTIVE_PENDING_THROTTLE_MS = 5_000;

export type ProtectivePhase = 'FAST' | 'THROTTLED' | 'PENDING';

export interface ProtectiveScheduleInput {
  // Time of the trigger event (ms since epoch)
  triggeredAtMs: number;
  // Attempts already made (every attempt counts, successful slice or not)
  attempts: number;
  // Time of the last attempt, null before the first one
  lastAttemptAtMs: number | null;
  // Time of the schedule evaluation
  nowMs: number;
}

export interface ProtectiveSchedule {
  phase: ProtectivePhase;
  // Earliest time of the next attempt
  nextAttemptAtMs: number;
  // True when the next attempt may run now
  due: boolean;
  // True after the first 30 s: PROTECTIVE_EXIT_PENDING and an admin notice
  pending: boolean;
}

export function protectiveSchedule(input: ProtectiveScheduleInput): ProtectiveSchedule {
  const { triggeredAtMs, attempts, lastAttemptAtMs, nowMs } = input;
  const elapsed = nowMs - triggeredAtMs;
  const pending = elapsed >= PROTECTIVE_WINDOW_MS || attempts >= PROTECTIVE_WINDOW_MAX_ATTEMPTS;

  let phase: ProtectivePhase;
  let next: number;
  if (attempts < PROTECTIVE_FAST_OFFSETS_MS.length) {
    phase = 'FAST';
    next = triggeredAtMs + PROTECTIVE_FAST_OFFSETS_MS[attempts];
  } else if (!pending) {
    phase = 'THROTTLED';
    next = (lastAttemptAtMs ?? triggeredAtMs) + PROTECTIVE_THROTTLE_MS;
  } else {
    phase = 'PENDING';
    next = (lastAttemptAtMs ?? triggeredAtMs) + PROTECTIVE_PENDING_THROTTLE_MS;
  }
  return { phase, nextAttemptAtMs: next, due: nowMs >= next, pending };
}

// ---------------------------------------------------------------------
// Estimated P&L preview of an exit (spec section 7). Not a promise: the real fill may differ.
//   LongGross  = (ExitPreviewPrice - AverageEntryPrice) x ExitQty
//   ShortGross = (AverageEntryPrice - ExitPreviewPrice) x ExitQty
//   IncrementalExitNet = Gross - EstimatedExitFee  (the booked entry fee and funding are NOT deducted a second time)
// ---------------------------------------------------------------------

export interface ExitPreview {
  gross: Decimal;
  fee: Decimal;
  incrementalNet: Decimal;
  exitNotional: Decimal;
}

export function previewExit(position: PositionSide, entry: Decimal, exitPrice: Decimal, qty: Decimal, feeRate: Decimal.Value): ExitPreview {
  const gross = (position === 'LONG' ? exitPrice.minus(entry) : entry.minus(exitPrice)).mul(qty);
  const exitNotional = exitPrice.mul(qty);
  const fee = feeAmount(exitNotional, feeRate);
  return { gross, fee, incrementalNet: gross.minus(fee), exitNotional };
}