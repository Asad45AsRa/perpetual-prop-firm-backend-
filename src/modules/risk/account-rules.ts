import type { Plan, Prisma, TradingAccount } from '@prisma/client';
import { Decimal, toD } from '../../utils/decimal';

// =====================================================================
// Immutable account rule snapshot (Risk V5.1 RE-03, F09).
//
// The rules an account runs with (Starting Trading Power, daily / static limits, profit target, profit split, exposure multiple,
// leverage cap, rule version) are copied into TradingAccount.ruleSnapshot when the account is activated. Every risk decision and
// every recorded version reads THIS snapshot, so an admin edit of a plan never changes an active account.
// Accounts created before the snapshot existed fall back to their linked plan row (plans in use are versioned, never edited).
// =====================================================================

export interface AccountRules {
  ruleVersion: number;
  stage: 'CHALLENGE' | 'FUNDED';
  // Original Starting Trading Power
  startingBalance: Decimal;
  profitTargetPct: Decimal;
  dailyLossPct: Decimal;
  maxDrawdownPct: Decimal;
  maxLeverage: number;
  grossExposureMultiple: number;
  // Trader profit share in percent (80 = 80 percent)
  profitSplitPct: Decimal;
  planId: string;
  planName: string;
}

export interface RuleSnapshotJson {
  ruleVersion: number;
  planId: string;
  planName: string;
  startingBalance: string;
  stage: 'CHALLENGE' | 'FUNDED';
  profitTargetPct: string;
  dailyLossPct: string;
  maxDrawdownPct: string;
  maxLeverage: number;
  grossExposureMultiple: number;
  profitSplitPct?: string;
  dailyLossMethod?: string;
  drawdownType?: string;
  // Account that this one was created from (funded account of a passed challenge)
  sourceAccountId?: string | null;
  createdAt?: string;
}

// Builds the snapshot stored at activation. startingBalance is the ORIGINAL Starting Trading Power of the account.
export function buildRuleSnapshot(plan: Plan, startingBalance: Decimal.Value, stage: 'CHALLENGE' | 'FUNDED', profitSplitPct: Decimal.Value, sourceAccountId?: string | null): Prisma.InputJsonObject {
  return {
    ruleVersion: plan.ruleVersion,
    planId: plan.id,
    planName: plan.name,
    startingBalance: new Decimal(startingBalance).toString(),
    stage,
    // A funded account has no evaluation target
    profitTargetPct: stage === 'FUNDED' ? '0' : plan.profitTargetPct.toString(),
    dailyLossPct: plan.dailyLossPct.toString(),
    maxDrawdownPct: plan.maxDrawdownPct.toString(),
    maxLeverage: plan.maxLeverage,
    grossExposureMultiple: plan.grossExposureMultiple,
    profitSplitPct: new Decimal(profitSplitPct).toString(),
    dailyLossMethod: plan.dailyLossMethod,
    drawdownType: plan.drawdownType,
    sourceAccountId: sourceAccountId ?? null,
    createdAt: new Date().toISOString(),
  } satisfies RuleSnapshotJson;
}

type AccountForRules = Pick<TradingAccount, 'ruleSnapshot' | 'startingBalance' | 'stage'> & { plan: Plan };

// The rules of one account: snapshot first, linked plan as the fallback for accounts that predate the snapshot.
export function rulesOf(account: AccountForRules, defaultSplitPct: Decimal.Value = 80): AccountRules {
  const snap = account.ruleSnapshot as RuleSnapshotJson | null;
  if (snap && typeof snap === 'object' && snap.dailyLossPct != null) {
    return {
      ruleVersion: snap.ruleVersion,
      stage: snap.stage ?? account.stage,
      // The account row carries the original STP too; the snapshot value wins when both exist
      startingBalance: toD(snap.startingBalance ?? account.startingBalance),
      profitTargetPct: toD(snap.profitTargetPct),
      dailyLossPct: toD(snap.dailyLossPct),
      maxDrawdownPct: toD(snap.maxDrawdownPct),
      maxLeverage: snap.maxLeverage,
      grossExposureMultiple: snap.grossExposureMultiple,
      profitSplitPct: toD(snap.profitSplitPct ?? defaultSplitPct),
      planId: snap.planId,
      planName: snap.planName,
    };
  }
  return {
    ruleVersion: account.plan.ruleVersion,
    stage: account.stage,
    startingBalance: toD(account.startingBalance),
    profitTargetPct: account.stage === 'FUNDED' ? new Decimal(0) : toD(account.plan.profitTargetPct),
    dailyLossPct: toD(account.plan.dailyLossPct),
    maxDrawdownPct: toD(account.plan.maxDrawdownPct),
    maxLeverage: account.plan.maxLeverage,
    grossExposureMultiple: account.plan.grossExposureMultiple,
    profitSplitPct: toD(defaultSplitPct),
    planId: account.plan.id,
    planName: account.plan.name,
  };
}
