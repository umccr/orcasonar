import { localDate, localMonth } from './time';

describe('Melbourne time', () => {
  // 2026-10-12T13:30:00Z is 00:30 on 13 October in Melbourne (AEDT, UTC+11).
  const afterMidnight = new Date('2026-10-12T13:30:00Z');

  test('uses the Melbourne date, not the UTC date', () => {
    expect(localDate(afterMidnight)).toBe('2026-10-13');
    expect(localMonth(afterMidnight)).toBe('2026-10');
  });
});
