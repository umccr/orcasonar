import { localDate, localMonth } from '../lib/time';

/**
 * Watching chat's spend. Two limits warn the team; neither ever refuses an answer.
 *
 * - Each caller (a reader's Cognito `sub`, or a machine client's ID) has a daily cap, reset at midnight in Melbourne.
 *   Some readers need more on some days, so going over it only tells the team.
 * - The month's spend is watched against the month's budget, and the team is told once it reaches
 *   `monthlyWarningShare` of it (95%).
 *
 * Before an answer, the most it can cost is held against the caller's and the month's spend, so answers in flight count
 * towards the limits. Once the answer's cost is known, from the tokens actually used, it replaces the hold; when it
 * never becomes known (the model call failed part way), the hold stays as the cost.
 *
 * An answer asked once the spend has reached a limit goes ahead all the same. The first such answer reports it: once a
 * day for each caller, and once a month for the month. The only hard stop is the AWS Budgets backstop, which denies
 * Bedrock to the chat function once the month's budget is spent.
 */

export interface BudgetLimits {
  readonly monthlyUsd: number;
  /** The share of the month's budget whose spending warns the team. */
  readonly monthlyWarningShare: number;
  readonly callerDailyUsd: number;
}

/** Spend so far, in US dollars: the month's, and the caller's today. */
export interface Spend {
  readonly month: number;
  readonly caller: number;
}

export interface SpendKeys {
  readonly month: string;
  readonly caller: string;
}

/** A limit that warns: the caller's daily cap, or the month's warning level. */
export type Limit = 'caller' | 'month';

export interface SpendStore {
  spent(keys: SpendKeys): Promise<Spend>;
  /** Adds `usd`, which may be negative, to the month's and the caller's spend: both, or neither. */
  add(keys: SpendKeys, usd: number): Promise<void>;
  /**
   * Marks the caller's spend (`caller`) or the month's (`month`) as over its limit. True only for the first mark on
   * its counter, so that of answers asked at the same moment, one reports it.
   */
  markOver(keys: SpendKeys, limit: Limit): Promise<boolean>;
}

/** What each limit is, in US dollars. */
export const limitUsd = (limit: Limit, limits: BudgetLimits): number =>
  limit === 'caller' ? limits.callerDailyUsd : limits.monthlyUsd * limits.monthlyWarningShare;

/** The limits that the spend has reached. */
export const reached = (spent: Spend, limits: BudgetLimits): Limit[] =>
  (['caller', 'month'] as const).filter((limit) => spent[limit] >= limitUsd(limit, limits));

export const spendKeys = (callerId: string, now: Date): SpendKeys => ({
  month: localMonth(now),
  caller: `${callerId}#${localDate(now)}`,
});

/**
 * What an answer is held at until its cost is known: more than the most expensive answer the per-request limits allow,
 * on Claude Sonnet 5.5, the dearest allowed model. With 1,000 output tokens that was about 8 cents (1,000 characters
 * of question, six turns of history, eight passages); the 3,000-token limit adds about 2 cents of output, and up to
 * about 3 cents for the longer answers it lets the history hold. On Claude Haiku 5.5 an answer costs well under a cent.
 */
export const ANSWER_HOLD_USD = 0.15;

/** Spend held for one answer, until `Budget.settle` replaces it with what the answer cost. */
export interface Hold {
  readonly keys: SpendKeys;
  readonly usd: number;
}

/** A limit an answer was the first to be asked over: what was spent against it, and the limit, in dollars. */
export interface Overrun {
  readonly limit: Limit;
  readonly spentUsd: number;
  readonly limitUsd: number;
}

export interface Reservation {
  readonly hold: Hold;
  /** The limits to warn the team about: those this answer is the first to be asked over, today or this month. */
  readonly overruns: readonly Overrun[];
}

const cents = (usd: number) => Math.round(usd * 100) / 100;

export class Budget {
  constructor(
    private readonly store: SpendStore,
    private readonly limits: BudgetLimits,
    private readonly clock: () => Date = () => new Date()
  ) {}

  /**
   * Holds the most an answer can cost against the caller's and the month's spend, before any of it is spent, and names
   * the limits the spend had already reached, if this answer is the first to be asked over them.
   */
  async reserve(callerId: string): Promise<Reservation> {
    const keys = spendKeys(callerId, this.clock());
    const spent = await this.store.spent(keys);
    await this.store.add(keys, ANSWER_HOLD_USD);
    const overruns: Overrun[] = [];
    for (const limit of reached(spent, this.limits)) {
      // A mark that cannot be written warns all the same: twice is better than not at all.
      if (await this.store.markOver(keys, limit).catch(() => true)) {
        overruns.push({
          limit,
          spentUsd: cents(spent[limit]),
          limitUsd: cents(limitUsd(limit, this.limits)),
        });
      }
    }
    return { hold: { keys, usd: ANSWER_HOLD_USD }, overruns };
  }

  /** Replaces the hold with what the answer cost, on the day it was held. */
  async settle(hold: Hold, usd: number): Promise<void> {
    const difference = Math.round((usd - hold.usd) * 1_000_000) / 1_000_000;
    if (difference !== 0) {
      await this.store.add(hold.keys, difference);
    }
  }
}
