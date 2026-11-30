import {
  dashboardWindow,
  fromWall,
  shiftWall,
  toWall,
} from '../../src/dashboard/cairo-time';

/** 29 Nov 2026, 15:35 in Cairo (winter, UTC+2). */
const NOW = new Date('2026-11-29T13:35:00.000Z');
const iso = (d: Date) => d.toISOString();

describe('Dashboard periods are in Cairo time, not UTC', () => {
  it('today: from midnight Cairo, one bucket per hour until now, against yesterday until the same time', () => {
    const w = dashboardWindow('today', NOW);
    expect(w.granularity).toBe('hour');
    expect(iso(w.from)).toBe('2026-11-28T22:00:00.000Z');
    expect(iso(w.to)).toBe(iso(NOW));
    expect(iso(w.previousFrom)).toBe('2026-11-27T22:00:00.000Z');
    expect(iso(w.previousTo)).toBe('2026-11-28T13:35:00.000Z');
    expect(w.buckets).toHaveLength(16);
    expect(w.buckets[0]).toEqual({
      key: '2026-11-29 00',
      previousKey: '2026-11-28 00',
      start: new Date('2026-11-28T22:00:00.000Z'),
    });
    expect(w.buckets[15].key).toBe('2026-11-29 15');
  });

  it('7d: today and the 6 days before, against the 7 days before them', () => {
    const w = dashboardWindow('7d', NOW);
    expect(w.granularity).toBe('day');
    expect(w.buckets.map((b) => b.key)).toEqual([
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
    ]);
    expect(w.buckets[0].previousKey).toBe('2026-11-16');
    expect(iso(w.from)).toBe('2026-11-22T22:00:00.000Z');
    expect(iso(w.previousFrom)).toBe('2026-11-15T22:00:00.000Z');
    expect(iso(w.previousTo)).toBe('2026-11-22T13:35:00.000Z');
  });

  it('30d: 30 days ending today', () => {
    const w = dashboardWindow('30d', NOW);
    expect(w.buckets).toHaveLength(30);
    expect(w.buckets[0].key).toBe('2026-10-31');
    expect(w.buckets[0].previousKey).toBe('2026-10-01');
    expect(w.buckets[29].key).toBe('2026-11-29');
    // 31 Oct is after the summer-time change, so its midnight is 22:00 UTC.
    expect(iso(w.from)).toBe('2026-10-30T22:00:00.000Z');
  });

  it('12m: this month and the 11 before, against the same months a year earlier', () => {
    const w = dashboardWindow('12m', NOW);
    expect(w.granularity).toBe('month');
    expect(w.buckets.map((b) => b.key)).toEqual([
      '2025-12',
      '2026-01',
      '2026-02',
      '2026-03',
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
    ]);
    expect(w.buckets[0].previousKey).toBe('2024-12');
    expect(iso(w.from)).toBe('2025-11-30T22:00:00.000Z');
    expect(iso(w.previousFrom)).toBe('2024-11-30T22:00:00.000Z');
    expect(iso(w.previousTo)).toBe('2025-11-29T13:35:00.000Z');
    // June is summer time (UTC+3): its first instant is 21:00 UTC the day before.
    expect(iso(w.buckets[6].start)).toBe('2026-05-31T21:00:00.000Z');
  });

  it('spring forward (24 Apr 2026): the missing 00:00 hour is not a bucket', () => {
    const w = dashboardWindow('today', new Date('2026-04-24T09:00:00.000Z'));
    expect(iso(w.from)).toBe('2026-04-23T22:00:00.000Z');
    expect(w.buckets.map((b) => b.key)[0]).toBe('2026-04-24 01');
    expect(w.buckets).toHaveLength(12);
  });

  it('fall back (29 Oct 2026): the repeated 23:00 is one bucket that starts at the first one', () => {
    const w = dashboardWindow('today', new Date('2026-10-29T21:30:00.000Z'));
    expect(w.buckets).toHaveLength(24);
    expect(new Set(w.buckets.map((b) => b.key)).size).toBe(24);
    expect(iso(w.buckets[23].start)).toBe('2026-10-29T20:00:00.000Z');
    const days = dashboardWindow('7d', new Date('2026-11-01T10:00:00.000Z'));
    expect(days.buckets.slice(3, 5).map((b) => iso(b.start))).toEqual([
      '2026-10-28T21:00:00.000Z',
      '2026-10-29T22:00:00.000Z',
    ]);
  });

  it('wall clock helpers round-trip and clamp month ends', () => {
    const wall = toWall(NOW);
    expect(wall).toMatchObject({ year: 2026, month: 11, day: 29, hour: 15 });
    expect(iso(fromWall(wall))).toBe(iso(NOW));
    expect(
      shiftWall({ ...wall, month: 3, day: 31 }, { months: -1 }),
    ).toMatchObject({ month: 2, day: 28 });
    expect(shiftWall({ ...wall, day: 1 }, { days: -1 })).toMatchObject({
      month: 10,
      day: 31,
    });
  });
});