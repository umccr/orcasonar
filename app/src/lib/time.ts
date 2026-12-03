/**
 * Calendar arithmetic in UMCCR's time zone. A reader's daily cap, and the month's spend, start again at midnight in
 * Melbourne, not UTC, so they renew overnight rather than mid-afternoon.
 */

export const TIME_ZONE = 'Australia/Melbourne';

const parts = (now: Date) => {
  const values = Object.fromEntries(
    new Intl.DateTimeFormat('en-AU', {
      timeZone: TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  );
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
  };
};

const pad = (value: number) => String(value).padStart(2, '0');

/** `2026-10-12`: the day in Melbourne. */
export const localDate = (now: Date): string => {
  const { year, month, day } = parts(now);
  return `${year}-${pad(month)}-${pad(day)}`;
};

/** `2026-10`: the month in Melbourne. */
export const localMonth = (now: Date): string => localDate(now).slice(0, 7);
