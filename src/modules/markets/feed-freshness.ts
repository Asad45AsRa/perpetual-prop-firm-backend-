import { env, feedClockOffsetMs, feedClockUncertaintyMs, staleBookMs, staleMarkMs } from '../../config/env';

// =====================================================================
// Shared market-data freshness policy (TR-01 / TR-02). One implementation used by the price feed, the order engine and the forced close.
//
// Five times are kept apart: source (event) time, server receive time, trusted clock offset / uncertainty, decision time and commit time.
// The absolute age of a message is measured from its SOURCE time to the decision time, so a feed that is CONSISTENTLY late is detected,
// not only a feed that gets slower than its own fastest recent delivery. The relative delivery lag stays a diagnostic and can only make
// the age larger, never smaller. A missing timestamp is never assumed fresh and a source time is never invented from the receive time.
// =====================================================================

export type FreshnessStream = 'BBO' | 'L2' | 'MARK' | 'ORACLE';

export type RejectionReason = 'MISSING_SOURCE_TIME' | 'INVALID_SOURCE_TIME' | 'FUTURE_TIMESTAMP' | 'EXPIRED' | 'NON_MONOTONIC';

export interface FreshnessClock {
  // Server clock minus exchange clock in ms (positive = the server clock is ahead)
  offsetMs: number;
  // Added to every age (the larger the uncertainty, the older a message looks)
  uncertaintyMs: number;
  // How far a source time may lie ahead of the server clock before it is treated as a future timestamp
  futureToleranceMs: number;
}

export interface FreshnessLimits {
  // BBO and L2 depth (spec: <= 2000 ms)
  bookMs: number;
  // Mark / Oracle (spec: <= 5000 ms)
  markMs: number;
}

export type SourceTimeVerdict = { ok: true; ageMs: number } | { ok: false; reason: RejectionReason; ageMs: number | null };

// Clock and limits taken from the environment (tests pass their own).
export function currentFeedClock(): FreshnessClock {
  return { offsetMs: feedClockOffsetMs, uncertaintyMs: feedClockUncertaintyMs, futureToleranceMs: env.FEED_FUTURE_TOLERANCE_MS };
}

export function currentFeedLimits(): FreshnessLimits {
  return { bookMs: staleBookMs, markMs: staleMarkMs };
}

export const limitOf = (stream: FreshnessStream, limits: FreshnessLimits): number => (stream === 'BBO' || stream === 'L2' ? limits.bookMs : limits.markMs);

// Conservative absolute age of an event at the decision time: (decision time - source time - clock offset) + uncertainty.
// A source time slightly ahead of the server clock counts as age 0 plus the uncertainty, never as a negative age.
export function absoluteSourceAgeMs(now: number, sourceTime: number, clock: FreshnessClock): number {
  return Math.max(0, now - sourceTime - clock.offsetMs) + clock.uncertaintyMs;
}

// Validates ONE event before it may update a trusted quote. Rejects: missing / invalid time, a time materially in the future,
// a time older than the limit of its stream (queued packet, stale REST response) and a time that goes backwards.
export function validateSourceTime(args: {
  stream: FreshnessStream;
  sourceTime: number | null | undefined;
  now: number;
  previousSourceTime?: number | null;
  clock: FreshnessClock;
  limits: FreshnessLimits;
}): SourceTimeVerdict {
  const { stream, sourceTime, now, previousSourceTime, clock, limits } = args;
  if (sourceTime == null) return { ok: false, reason: 'MISSING_SOURCE_TIME', ageMs: null };
  if (typeof sourceTime !== 'number' || !Number.isFinite(sourceTime) || sourceTime <= 0) return { ok: false, reason: 'INVALID_SOURCE_TIME', ageMs: null };
  // Source time translated to the server clock, minus the uncertainty: still ahead of "now" by more than the tolerance = future
  if (sourceTime + clock.offsetMs - clock.uncertaintyMs > now + clock.futureToleranceMs) return { ok: false, reason: 'FUTURE_TIMESTAMP', ageMs: null };
  const ageMs = absoluteSourceAgeMs(now, sourceTime, clock);
  if (ageMs > limitOf(stream, limits)) return { ok: false, reason: 'EXPIRED', ageMs };
  if (previousSourceTime != null && sourceTime < previousSourceTime) return { ok: false, reason: 'NON_MONOTONIC', ageMs };
  return { ok: true, ageMs };
}

// Effective age used for the freshness decision: the LARGER of the absolute source age and (receive age + relative delivery lag).
// Infinity when the source time is unknown (unverified data is never fresh).
export function effectiveAgeMs(args: {
  now: number;
  sourceTime: number | null | undefined;
  receivedAt: number;
  relativeLagMs?: number;
  clock: FreshnessClock;
}): number {
  const { now, sourceTime, receivedAt, relativeLagMs = 0, clock } = args;
  if (sourceTime == null || !Number.isFinite(sourceTime)) return Number.POSITIVE_INFINITY;
  return Math.max(absoluteSourceAgeMs(now, sourceTime, clock), now - receivedAt + relativeLagMs);
}

// Age of the top of the book and of the L2 depth of one stored snapshot (pure, shared by the feed, the order engine and the forced close).
export function bookAgesOf(
  book: { exchangeTime: number | null; l2Time?: number | null; receivedAt: number; l2ReceivedAt?: number; sourceLagMs?: number; l2SourceLagMs?: number },
  now: number,
  clock: FreshnessClock = currentFeedClock(),
): { top: number; depth: number; topLagMs: number; depthLagMs: number } {
  const topLagMs = book.sourceLagMs ?? 0;
  const depthLagMs = book.l2SourceLagMs ?? book.sourceLagMs ?? 0;
  const top = effectiveAgeMs({ now, sourceTime: book.exchangeTime, receivedAt: book.receivedAt, relativeLagMs: topLagMs, clock });
  const depth = effectiveAgeMs({ now, sourceTime: book.l2Time ?? book.exchangeTime, receivedAt: book.l2ReceivedAt ?? book.receivedAt, relativeLagMs: depthLagMs, clock });
  return { top, depth, topLagMs, depthLagMs };
}