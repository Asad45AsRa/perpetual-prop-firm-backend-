import Decimal from 'decimal.js';

// =====================================================================
// Pure trading performance metrics (no database, no network, no clock).
//
// Input is the fills of one account. Definitions (the same as the existing risk status view):
//   - A "close" is a fill that realized a profit or a loss (realizedPnl is not zero). Opening fills realize nothing.
//   - A win is a close with realizedPnl > 0, a loss is a close with realizedPnl < 0.
//   - Profit factor and payoff use the gross realized amounts (fees are reported separately).
//   - Expectancy is the average of (realizedPnl - fee of the closing fill) per close.
//   - The daily and drawdown figures use NET amounts of EVERY fill (realizedPnl - fee), so they match the balance change.
//     Payouts and adjustments are not part of them, a payout is never a trading loss.
// =====================================================================

export interface FillPoint {
  // Epoch milliseconds
  at: number;
  realizedPnl: Decimal;
  fee: Decimal;
}

export interface DailyPnl {
  // UTC date, YYYY-MM-DD
  date: string;
  // Net result of the day (realized PnL minus fees)
  net: string;
  fills: number;
  // Net result since the first fill, at the end of this day
  cumulative: string;
}

export interface PerformanceMetrics {
  fills: number;
  closes: number;
  wins: number;
  losses: number;
  winRatePct: string | null;
  grossProfit: string;
  // Positive magnitude of the gross loss
  grossLoss: string;
  // Gross profit divided by gross loss (null while there is no loss)
  profitFactor: string | null;
  averageWin: string | null;
  // Positive magnitude
  averageLoss: string | null;
  // Average win divided by average loss (null until both exist)
  payoffRatio: string | null;
  expectancy: string | null;
  largestWin: string;
  // Positive magnitude
  largestLoss: string;
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  currentStreak: { type: 'WIN' | 'LOSS' | 'NONE'; length: number };
  totalFees: string;
  netRealizedPnl: string;
  // Largest fall of the cumulative net result from its own peak (starts at zero)
  maxRealizedDrawdown: string;
  // The same, in percent of the starting balance (null when no starting balance is given)
  maxRealizedDrawdownPct: string | null;
  tradingDays: number;
  profitableDays: number;
  bestDay: { date: string; net: string } | null;
  worstDay: { date: string; net: string } | null;
  daily: DailyPnl[];
}

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);

const dayKey = (at: number): string => new Date(at).toISOString().slice(0, 10);
const ratio = (a: Decimal, b: Decimal, digits = 2): string => a.div(b).toFixed(digits);

export function computePerformanceMetrics(input: FillPoint[], startingBalance?: Decimal): PerformanceMetrics {
  // Oldest first; the sort is stable, so fills with the same time keep their order
  const fills = [...input].sort((a, b) => a.at - b.at);

  let grossProfit = ZERO;
  let grossLoss = ZERO;
  let largestWin = ZERO;
  let largestLoss = ZERO;
  let wins = 0;
  let losses = 0;
  let totalFees = ZERO;
  let netRealized = ZERO;
  let closeNet = ZERO;

  let streakType: 'WIN' | 'LOSS' | 'NONE' = 'NONE';
  let streakLength = 0;
  let maxWins = 0;
  let maxLosses = 0;

  let cumulative = ZERO;
  let peak = ZERO;
  let maxDrawdown = ZERO;

  const days = new Map<string, { net: Decimal; fills: number }>();

  for (const f of fills) {
    const net = f.realizedPnl.minus(f.fee);
    totalFees = totalFees.plus(f.fee);
    netRealized = netRealized.plus(net);

    // Realized drawdown on the cumulative net result, fill by fill
    cumulative = cumulative.plus(net);
    if (cumulative.gt(peak)) peak = cumulative;
    const fall = peak.minus(cumulative);
    if (fall.gt(maxDrawdown)) maxDrawdown = fall;

    const key = dayKey(f.at);
    const day = days.get(key);
    if (day) {
      day.net = day.net.plus(net);
      day.fills++;
    } else {
      days.set(key, { net, fills: 1 });
    }

    if (f.realizedPnl.isZero()) continue; // an opening fill, not a close

    closeNet = closeNet.plus(net);
    if (f.realizedPnl.gt(0)) {
      wins++;
      grossProfit = grossProfit.plus(f.realizedPnl);
      if (f.realizedPnl.gt(largestWin)) largestWin = f.realizedPnl;
      if (streakType === 'WIN') {
        streakLength++;
      } else {
        streakType = 'WIN';
        streakLength = 1;
      }
      if (streakLength > maxWins) maxWins = streakLength;
    } else {
      losses++;
      const loss = f.realizedPnl.abs();
      grossLoss = grossLoss.plus(loss);
      if (loss.gt(largestLoss)) largestLoss = loss;
      if (streakType === 'LOSS') {
        streakLength++;
      } else {
        streakType = 'LOSS';
        streakLength = 1;
      }
      if (streakLength > maxLosses) maxLosses = streakLength;
    }
  }

  const closes = wins + losses;

  const daily: DailyPnl[] = [];
  let running = ZERO;
  let best: { date: string; net: Decimal } | null = null;
  let worst: { date: string; net: Decimal } | null = null;
  let profitableDays = 0;
  for (const date of [...days.keys()].sort()) {
    const d = days.get(date)!;
    running = running.plus(d.net);
    daily.push({ date, net: d.net.toString(), fills: d.fills, cumulative: running.toString() });
    if (d.net.gt(0)) profitableDays++;
    if (!best || d.net.gt(best.net)) best = { date, net: d.net };
    if (!worst || d.net.lt(worst.net)) worst = { date, net: d.net };
  }

  return {
    fills: fills.length,
    closes,
    wins,
    losses,
    winRatePct: closes > 0 ? ratio(new Decimal(wins).mul(HUNDRED), new Decimal(closes)) : null,
    grossProfit: grossProfit.toString(),
    grossLoss: grossLoss.toString(),
    profitFactor: grossLoss.gt(0) ? ratio(grossProfit, grossLoss) : null,
    averageWin: wins > 0 ? grossProfit.div(wins).toFixed(2) : null,
    averageLoss: losses > 0 ? grossLoss.div(losses).toFixed(2) : null,
    payoffRatio: wins > 0 && losses > 0 ? ratio(grossProfit.div(wins), grossLoss.div(losses)) : null,
    expectancy: closes > 0 ? closeNet.div(closes).toFixed(2) : null,
    largestWin: largestWin.toString(),
    largestLoss: largestLoss.toString(),
    maxConsecutiveWins: maxWins,
    maxConsecutiveLosses: maxLosses,
    currentStreak: { type: streakType, length: streakLength },
    totalFees: totalFees.toString(),
    netRealizedPnl: netRealized.toString(),
    maxRealizedDrawdown: maxDrawdown.toString(),
    maxRealizedDrawdownPct: startingBalance && startingBalance.gt(0) ? ratio(maxDrawdown.mul(HUNDRED), startingBalance) : null,
    tradingDays: days.size,
    profitableDays,
    bestDay: best ? { date: best.date, net: best.net.toString() } : null,
    worstDay: worst ? { date: worst.date, net: worst.net.toString() } : null,
    daily,
  };
}