import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { emailTemplates, sendEmail } from '../../services/email.service';
import { getSetting } from '../settings/settings.service';

// =====================================================================
// Trader notifications for automatic risk decisions.
//
// Called by the risk engine AFTER the decision transaction committed. It is best effort and never throws:
// a mail problem must never undo, delay or fail a risk decision. It can be switched off with the admin
// setting risk.notifyTraderOnRiskEvents.
// =====================================================================

// The outcomes the risk engine reports (the same shapes as risk.service.ts)
export type RiskOutcomeNotice =
  | { kind: 'BREACHED'; breach: string; accountStatus: string }
  | { kind: 'MARGIN_CLOSE' }
  | { kind: 'PASS_CANDIDATE' }
  | { kind: 'PASSED'; fundedAccountId: string };

const RULE_LABELS: Record<string, string> = {
  DAILY_LOSS: 'daily loss limit',
  MAX_DRAWDOWN: 'maximum drawdown limit',
};

export async function notifyRiskOutcomes(accountId: string, outcomes: RiskOutcomeNotice[]): Promise<void> {
  try {
    // Only breaches and passes are mailed (a margin-only close leaves the account active)
    const relevant = outcomes.filter((o) => o.kind === 'BREACHED' || o.kind === 'PASSED');
    if (relevant.length === 0) return;
    if (!(await getSetting('risk')).notifyTraderOnRiskEvents) return;

    const account = await prisma.tradingAccount.findUnique({
      where: { id: accountId },
      select: { stage: true, user: { select: { email: true } }, plan: { select: { name: true } } },
    });
    if (!account) return;

    for (const outcome of relevant) {
      const mail =
        outcome.kind === 'BREACHED'
          ? emailTemplates.accountBreached(account.plan.name, RULE_LABELS[outcome.breach] ?? 'risk limit', account.stage)
          : emailTemplates.challengePassed(account.plan.name);
      await sendEmail({ to: account.user.email, ...mail });
    }
  } catch (err) {
    logger.error({ err, accountId }, 'Risk notification failed');
  }
}