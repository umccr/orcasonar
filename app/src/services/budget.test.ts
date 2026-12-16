import { MemorySpendStore } from '../testing/fakes';
import { ANSWER_HOLD_USD, Budget, limitUsd, reached, spendKeys } from './budget';

const limits = { monthlyUsd: 50, monthlyWarningShare: 0.95, callerDailyUsd: 1 };
const now = new Date('2026-10-12T03:00:00Z'); // 12 October in Melbourne

describe('limits', () => {
  test("warn at the caller's daily cap and at 95% of the month's budget", () => {
    expect(limitUsd('caller', limits)).toBe(1);
    expect(limitUsd('month', limits)).toBeCloseTo(47.5);
  });

  test('reach none while the spend is under both', () => {
    expect(reached({ month: 47.49, caller: 0.99 }, limits)).toEqual([]);
  });

  test('reach the cap, the month, or both', () => {
    expect(reached({ month: 10, caller: 1 }, limits)).toEqual(['caller']);
    expect(reached({ month: 47.5, caller: 0 }, limits)).toEqual(['month']);
    expect(reached({ month: 50, caller: 1.2 }, limits)).toEqual(['caller', 'month']);
  });
});

describe('Budget', () => {
  test('holds the most an answer can cost, then settles it at the cost', async () => {
    const store = new MemorySpendStore();
    const budget = new Budget(store, limits, () => now);
    const { hold, overruns } = await budget.reserve('reader-1');
    expect(overruns).toEqual([]);
    expect(await store.spent(spendKeys('reader-1', now))).toEqual({
      month: ANSWER_HOLD_USD,
      caller: ANSWER_HOLD_USD,
    });

    await budget.settle(hold, 0.02);
    expect(await store.spent(spendKeys('reader-1', now))).toEqual({ month: 0.02, caller: 0.02 });
    expect(await store.spent(spendKeys('reader-2', now))).toEqual({ month: 0.02, caller: 0 });
  });

  test('settles on the day the hold was taken, even after midnight', async () => {
    const store = new MemorySpendStore();
    let clock = now;
    const budget = new Budget(store, limits, () => clock);
    const { hold } = await budget.reserve('reader-1');
    clock = new Date('2026-10-12T14:00:00Z'); // 1 am on 13 October in Melbourne
    await budget.settle(hold, 0.03);
    expect((await store.spent(spendKeys('reader-1', now))).caller).toBe(0.03);
    expect((await store.spent(spendKeys('reader-1', clock))).caller).toBe(0);
  });

  test('holds an answer over the cap all the same, and names the cap for the first one only', async () => {
    const store = new MemorySpendStore();
    const budget = new Budget(store, limits, () => now);
    await store.add(spendKeys('reader-1', now), 1.05);
    const first = await budget.reserve('reader-1');
    expect(first.overruns).toEqual([{ limit: 'caller', spentUsd: 1.05, limitUsd: 1 }]);
    expect((await store.spent(spendKeys('reader-1', now))).caller).toBeCloseTo(
      1.05 + ANSWER_HOLD_USD
    );
    expect((await budget.reserve('reader-1')).overruns).toEqual([]);
    expect((await budget.reserve('reader-2')).overruns).toEqual([]);
  });

  test('names the cap again the next day', async () => {
    const store = new MemorySpendStore();
    let clock = now;
    const budget = new Budget(store, limits, () => clock);
    await store.add(spendKeys('reader-1', now), 1.05);
    await budget.reserve('reader-1');
    clock = new Date('2026-10-13T03:00:00Z');
    await store.add(spendKeys('reader-1', clock), 1.05);
    expect((await budget.reserve('reader-1')).overruns).toEqual([
      expect.objectContaining({ limit: 'caller' }),
    ]);
  });

  test('counts answers in flight against the cap', async () => {
    const store = new MemorySpendStore();
    const budget = new Budget(store, limits, () => now);
    await store.add(spendKeys('reader-1', now), 0.8);
    // $1 a day, held $0.15 at a time: two answers in flight take it from $0.80 past it, and the third is over it.
    for (let answer = 1; answer <= 2; answer++) {
      expect((await budget.reserve('reader-1')).overruns).toEqual([]);
    }
    expect((await budget.reserve('reader-1')).overruns).toEqual([
      expect.objectContaining({ limit: 'caller', spentUsd: 1.1 }),
    ]);
  });

  test("names the month's warning level once a month, for whichever reader first asks over it", async () => {
    const store = new MemorySpendStore();
    let clock = now;
    const budget = new Budget(store, limits, () => clock);
    // $47.50 is 95% of $50. One answer in flight takes the month from $47.45 past it.
    await store.add(spendKeys('reader-0', now), 47.45);
    await budget.reserve('reader-1');
    expect((await budget.reserve('reader-2')).overruns).toEqual([
      { limit: 'month', spentUsd: 47.6, limitUsd: 47.5 },
    ]);
    clock = new Date('2026-10-20T03:00:00Z');
    expect((await budget.reserve('reader-3')).overruns).toEqual([]);
    clock = new Date('2026-11-12T03:00:00Z');
    await store.add(spendKeys('reader-0', clock), 48);
    expect((await budget.reserve('reader-3')).overruns).toEqual([
      expect.objectContaining({ limit: 'month' }),
    ]);
  });

  test('of answers asked at once over the cap, one names it', async () => {
    const store = new MemorySpendStore();
    const budget = new Budget(store, limits, () => now);
    await store.add(spendKeys('reader-1', now), 1.2);
    const reservations = await Promise.all([1, 2, 3].map(() => budget.reserve('reader-1')));
    expect(reservations.flatMap((reservation) => reservation.overruns)).toHaveLength(1);
  });

  test('names a limit when its mark cannot be written, rather than say nothing', async () => {
    const store = new MemorySpendStore();
    store.markOver = () => Promise.reject(new Error('table unavailable'));
    const budget = new Budget(store, limits, () => now);
    await store.add(spendKeys('reader-1', now), 1.2);
    expect((await budget.reserve('reader-1')).overruns).toEqual([
      expect.objectContaining({ limit: 'caller' }),
    ]);
  });
});
