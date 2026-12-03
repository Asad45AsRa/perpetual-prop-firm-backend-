import type { Prisma } from '@prisma/client';
import type { Tx } from '../../config/prisma';

// =====================================================================
// Committed, versioned account events (Trading V5.2 TE-29).
//
// Every state change that a terminal shows (order accepted / cancelled, fill, position, funding, risk decision, payout, pass) is
// written as one AccountEvent row in the SAME transaction as the change. seq increases by one per account (the account row lock
// of the caller serializes writers), so the private stream can replay everything after a client's last cursor and a client can
// never see an event that was rolled back.
// =====================================================================

export type AccountEventType =
  | 'ORDER_ACCEPTED'
  | 'ORDER_PENDING'
  | 'ORDER_TRIGGERED'
  | 'ORDER_CANCELLED'
  | 'ORDER_EXPIRED'
  | 'ORDER_REJECTED'
  | 'FILL'
  | 'POSITION'
  | 'PROTECTION_ARMED'
  | 'PROTECTIVE_EXIT_PENDING'
  | 'FUNDING'
  | 'RISK'
  | 'FORCED_CLOSE'
  | 'BACKSTOP'
  | 'PASS'
  | 'PAYOUT'
  | 'LEDGER';

// Writes one event and returns its sequence number. The caller must hold the account row lock.
export async function recordAccountEvent(tx: Tx, accountId: string, type: AccountEventType, payload: Prisma.InputJsonObject): Promise<number> {
  const account = await tx.tradingAccount.update({
    where: { id: accountId },
    data: { eventSeq: { increment: 1 }, version: { increment: 1 } },
    select: { eventSeq: true },
  });
  await tx.accountEvent.create({ data: { accountId, seq: account.eventSeq, type, payload } });
  return account.eventSeq;
}

// Events after a cursor, oldest first (replay for a reconnecting client). limit protects the server.
export async function listAccountEventsSince(tx: Tx, accountId: string, afterSeq: number, limit = 500) {
  return tx.accountEvent.findMany({ where: { accountId, seq: { gt: afterSeq } }, orderBy: { seq: 'asc' }, take: limit });
}