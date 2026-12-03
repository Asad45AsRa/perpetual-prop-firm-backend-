import Decimal from 'decimal.js';
import { feeAmount } from './fees';

// =====================================================================
// Pure forced-close rules (Risk V5.1 RE-14 .. RE-16, Trading V5.2 TE-20 .. TE-22).
//
//   * Risk AUTHORIZES the close, Trading performs at most THREE fresh L2 partial attempts at 0 / 500 / 1000 ms.
//   * Only the residual that the book could not absorb is eligible for a verified reference settlement ("backstop").
//   * Backstop reference (spec section 11):
//       primary  : fresh Mark (<= 5 s) AND at least one fresh corroborator (Oracle <= 5 s and / or BBO Mid <= 2 s),
//                  EVERY available fresh corroborator within 1.0 percent of the Mark  -> settle at Mark
//       fallback : only when the Mark is unusable: fresh Oracle and fresh BBO Mid agree within 0.5 percent -> settle at Oracle
//       otherwise: BACKSTOP_REFERENCE_PENDING (no synthetic price, no timer based settlement)
//   * Fees: ordinary taker rate on every committed slice and on the backstop residual. No liquidation penalty.
// =====================================================================

export const FORCED_ATTEMPT_OFFSETS_MS = [0, 500, 1000] as const;
export const FORCED_MAX_ATTEMPTS = FORCED_ATTEMPT_OFFSETS_MS.length;

export const MARK_MAX_AGE_MS = 5_000;
export const ORACLE_MAX_AGE_MS = 5_000;
export const BBO_MAX_AGE_MS = 2_000;
export const PRIMARY_DIVERGENCE_MAX = new Decimal('0.01');
export const FALLBACK_DIVERGENCE_MAX = new Decimal('0.005');

// Alerts of a pending backstop (spec: +10 s warning, +60 s critical)
export const BACKSTOP_WARNING_MS = 10_000;
export const BACKSTOP_CRITICAL_MS = 60_000;

// ResidualQty = max(0, |OriginalCloseQty| - sum(CommittedForcedCloseSlices))
export const residualQty = (original: Decimal, slices: Decimal[]): Decimal => Decimal.max(0, slices.reduce((left, s) => left.minus(s), original.abs()));

// Time of the next depth attempt (ms since the batch start), null after the third attempt.
export const nextForcedAttemptOffsetMs = (attemptsMade: number): number | null => (attemptsMade < FORCED_MAX_ATTEMPTS ? FORCED_ATTEMPT_OFFSETS_MS[attemptsMade] : null);

export interface ReferenceInput {
  mark: Decimal | null;
  markAgeMs: number | null;
  oracle: Decimal | null;
  oracleAgeMs: number | null;
  // Mid of the best bid and ask and the age of that book
  mid: Decimal | null;
  midAgeMs: number | null;
}

export type BackstopSource = 'MARK' | 'ORACLE';

export interface BackstopReferenceOk {
  ok: true;
  price: Decimal;
  source: BackstopSource;
  // Observed divergences (fractions, 0.01 = 1 percent) kept as audit evidence
  deviations: { oracleVsMark: string | null; midVsMark: string | null; oracleVsMid: string | null };
}

export interface BackstopReferencePending {
  ok: false;
  // Stable status of the residual: BACKSTOP_REFERENCE_PENDING
  status: 'BACKSTOP_REFERENCE_PENDING';
  reason: string;
  deviations: { oracleVsMark: string | null; midVsMark: string | null; oracleVsMid: string | null };
}

const fresh = (value: Decimal | null, age: number | null, max: number): value is Decimal => !!value && value.gt(0) && age != null && age >= 0 && age <= max;
const diff = (a: Decimal, b: Decimal, base: Decimal): Decimal => a.minus(b).abs().div(base);

export function selectBackstopReference(input: ReferenceInput): BackstopReferenceOk | BackstopReferencePending {
  const markOk = fresh(input.mark, input.markAgeMs, MARK_MAX_AGE_MS);
  const oracleOk = fresh(input.oracle, input.oracleAgeMs, ORACLE_MAX_AGE_MS);
  const midOk = fresh(input.mid, input.midAgeMs, BBO_MAX_AGE_MS);

  const oracleVsMark = markOk && oracleOk ? diff(input.oracle!, input.mark!, input.mark!) : null;
  const midVsMark = markOk && midOk ? diff(input.mid!, input.mark!, input.mark!) : null;
  const oracleVsMid = oracleOk && midOk ? diff(input.oracle!, input.mid!, input.oracle!) : null;
  const deviations = { oracleVsMark: oracleVsMark?.toFixed() ?? null, midVsMark: midVsMark?.toFixed() ?? null, oracleVsMid: oracleVsMid?.toFixed() ?? null };

  if (markOk) {
    // Primary: at least one fresh corroborator and EVERY available one inside 1 percent
    const corroborators = [oracleVsMark, midVsMark].filter((d): d is Decimal => d != null);
    if (corroborators.length === 0) return { ok: false, status: 'BACKSTOP_REFERENCE_PENDING', reason: 'NO_FRESH_CORROBORATOR', deviations };
    if (corroborators.some((d) => d.gt(PRIMARY_DIVERGENCE_MAX))) return { ok: false, status: 'BACKSTOP_REFERENCE_PENDING', reason: 'CORROBORATOR_DIVERGES_FROM_MARK', deviations };
    return { ok: true, price: input.mark!, source: 'MARK', deviations };
  }

  // Fallback: only when the Mark is unusable. Fresh Oracle and fresh BBO Mid inside 0.5 percent, settle at the Oracle.
  if (oracleVsMid && oracleVsMid.lte(FALLBACK_DIVERGENCE_MAX)) return { ok: true, price: input.oracle!, source: 'ORACLE', deviations };
  return { ok: false, status: 'BACKSTOP_REFERENCE_PENDING', reason: oracleOk && midOk ? 'ORACLE_MID_DIVERGE' : 'REFERENCE_UNAVAILABLE', deviations };
}

// BackstopFee = |SettledQty| x VerifiedBackstopPrice x taker rate. Extra penalty is always zero.
export const backstopFee = (settledQty: Decimal, price: Decimal, takerRate: Decimal.Value): Decimal => feeAmount(settledQty.abs().mul(price), takerRate);

export type PendingAlert = 'NONE' | 'WARNING' | 'CRITICAL';
export function backstopPendingAlert(pendingForMs: number): PendingAlert {
  if (pendingForMs >= BACKSTOP_CRITICAL_MS) return 'CRITICAL';
  if (pendingForMs >= BACKSTOP_WARNING_MS) return 'WARNING';
  return 'NONE';
}
