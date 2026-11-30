/**
 * Dashboard periods in the owner's clock (Africa/Cairo), not UTC.
 *
 * Egypt has summer time again, so "midnight" is not always 22:00 UTC: every
 * boundary is worked out from the wall clock with Intl and turned back into an
 * instant. Buckets are named by their wall-clock key ("2026-11-29 15",
 * "2026-11-29", "2026-11"), the same text PostgreSQL makes with to_char.
 */
export const DASHBOARD_TIME_ZONE = 'Africa/Cairo';
export const DASHBOARD_RANGES = ['today', '7d', '30d', '12m'] as const;
export type DashboardRange = (typeof DASHBOARD_RANGES)[number];
export type Granularity = 'hour' | 'day' | 'month';

/** A wall-clock time in Cairo. month is 1-12. */
export interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ms: number;
}

export interface Bucket {
  /** Wall-clock key, same format as the SQL to_char pattern. */
  key: string;
  /** The bucket's key in the previous period (same hour yesterday, n days / 12 months back). */
  previousKey: string;
  /** First instant of the bucket. */
  start: Date;
}

export interface DashboardWindow {
  range: DashboardRange;
  granularity: Granularity;
  /** Current period: [from, to] (to = now). */
  from: Date;
  to: Date;
  /** Same length, just before: [previousFrom, previousTo]. */
  previousFrom: Date;
  previousTo: Date;
  buckets: Bucket[];
}

const parts = new Intl.DateTimeFormat('en-US', {
  timeZone: DASHBOARD_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function toWall(instant: Date): Wall {
  const p: Record<string, number> = {};
  for (const part of parts.formatToParts(instant))
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  return {
    year: p.year,
    month: p.month,
    day: p.day,
    hour: p.hour,
    minute: p.minute,
    second: p.second,
    ms: instant.getUTCMilliseconds(),
  };
}

const wallAsUtc = (w: Wall) =>
  Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, w.ms);
const offsetAt = (instant: number) =>
  wallAsUtc(toWall(new Date(instant))) - instant;

/**
 * The instant Cairo's clock shows [w]. Two passes settle the offset around a
 * summer-time change; a wall time that does not exist (00:30 on the spring-forward
 * night) lands on the first instant after the gap.
 */
export function fromWall(w: Wall): Date {
  const naive = wallAsUtc(w);
  const first = naive - offsetAt(naive);
  return new Date(naive - offsetAt(first));
}

/** Calendar arithmetic on a wall time; the day is clamped (31 March - 1 month = 28/29 Feb). */
export function shiftWall(
  w: Wall,
  by: { days?: number; months?: number },
): Wall {
  const monthIndex = w.year * 12 + (w.month - 1) + (by.months ?? 0);
  const year = Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const date = new Date(
    Date.UTC(year, month - 1, Math.min(w.day, lastDay) + (by.days ?? 0)),
  );
  return {
    ...w,
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

const pad = (n: number) => String(n).padStart(2, '0');
export function wallKey(w: Wall, granularity: Granularity): string {
  const month = `${w.year}-${pad(w.month)}`;
  if (granularity === 'month') return month;
  const day = `${month}-${pad(w.day)}`;
  return granularity === 'day' ? day : `${day} ${pad(w.hour)}`;
}

/** PostgreSQL date_trunc unit and to_char pattern for each granularity. */
export const SQL_BUCKET: Record<
  Granularity,
  { unit: string; pattern: string }
> = {
  hour: { unit: 'hour', pattern: 'YYYY-MM-DD HH24' },
  day: { unit: 'day', pattern: 'YYYY-MM-DD' },
  month: { unit: 'month', pattern: 'YYYY-MM' },
};

const midnight = (w: Wall): Wall => ({
  ...w,
  hour: 0,
  minute: 0,
  second: 0,
  ms: 0,
});

/**
 * today = since midnight, hour by hour, against yesterday until the same time.
 * 7d / 30d = today and the days before it, day by day, against the n days before.
 * 12m = this month and the 11 before it, month by month, against a year earlier.
 */
export function dashboardWindow(
  range: DashboardRange,
  now: Date,
): DashboardWindow {
  const wall = toWall(now);
  const today = midnight(wall);

  if (range === 'today') {
    const from = fromWall(today);
    const buckets: Bucket[] = [];
    // Step through real hours: the spring-forward hour never appears and the
    // repeated autumn hour is one bucket, exactly like date_trunc on wall time.
    for (let t = from.getTime(); t <= now.getTime(); t += 3_600_000) {
      const w = toWall(new Date(t));
      const key = wallKey(w, 'hour');
      if (buckets.some((b) => b.key === key)) continue;
      buckets.push({
        key,
        previousKey: wallKey(shiftWall(w, { days: -1 }), 'hour'),
        // Midnight is on the hour and Cairo's offsets are whole hours, so t
        // is the bucket's first instant (the first of a repeated 23:00).
        start: new Date(t),
      });
    }
    return {
      range,
      granularity: 'hour',
      from,
      to: now,
      previousFrom: fromWall(shiftWall(today, { days: -1 })),
      previousTo: fromWall(shiftWall(wall, { days: -1 })),
      buckets,
    };
  }

  if (range === '12m') {
    const firstMonth = shiftWall({ ...today, day: 1 }, { months: -11 });
    const buckets = Array.from({ length: 12 }, (_, i) => {
      const w = shiftWall(firstMonth, { months: i });
      return {
        key: wallKey(w, 'month'),
        previousKey: wallKey(shiftWall(w, { months: -12 }), 'month'),
        start: fromWall(w),
      };
    });
    return {
      range,
      granularity: 'month',
      from: buckets[0].start,
      to: now,
      previousFrom: fromWall(shiftWall(firstMonth, { months: -12 })),
      previousTo: fromWall(shiftWall(wall, { months: -12 })),
      buckets,
    };
  }

  const days = range === '7d' ? 7 : 30;
  const firstDay = shiftWall(today, { days: -(days - 1) });
  const buckets = Array.from({ length: days }, (_, i) => {
    const w = shiftWall(firstDay, { days: i });
    return {
      key: wallKey(w, 'day'),
      previousKey: wallKey(shiftWall(w, { days: -days }), 'day'),
      start: fromWall(w),
    };
  });
  return {
    range,
    granularity: 'day',
    from: buckets[0].start,
    to: now,
    previousFrom: fromWall(shiftWall(firstDay, { days: -days })),
    previousTo: fromWall(shiftWall(wall, { days: -days })),
    buckets,
  };
}
