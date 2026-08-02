/**
 * Calendar days in someone else's timezone.
 *
 * "Today" is not a UTC concept. A user in IST is on a new day five and a half
 * hours before UTC agrees, and bucketing their list and their history in UTC
 * meant the date on screen lagged their actual date for that whole window.
 * Everything day-shaped in the API goes through here instead.
 *
 * Days are always the plain `YYYY-MM-DD` string, never a Date — a Date is an
 * instant, and an instant is exactly the thing a calendar day is not.
 */

/** Falls back to UTC rather than throwing on a zone Intl doesn't recognise. */
export function safeTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/** The calendar day an instant falls on, in the given zone. */
export function dayOf(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);

  const at = (type: string) => parts.find((p) => p.type === type)?.value ?? '01';
  return `${at('year')}-${at('month')}-${at('day')}`;
}

/** Today, in the given zone. */
export function todayIn(timeZone: string): string {
  return dayOf(new Date(), timeZone);
}

/**
 * How far the zone is ahead of UTC at a given instant, in milliseconds.
 *
 * Derived by formatting the instant as wall-clock time in the zone and reading
 * it back as if it were UTC — the gap between the two is the offset. This is
 * the standard trick, and it stays correct across DST because it asks about one
 * specific instant rather than assuming a fixed offset for the zone.
 */
function offsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);

  const at = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  // Some ICU builds render midnight as hour 24 rather than 0.
  const asUtc = Date.UTC(at('year'), at('month') - 1, at('day'), at('hour') % 24, at('minute'), at('second'));

  return asUtc - instant.getTime();
}

/**
 * The instant a calendar day begins in the given zone.
 *
 * Applied twice on purpose: the first pass uses the offset in force at the
 * naive UTC instant, which is the wrong side of a DST boundary roughly one day
 * a year. Re-reading the offset at the corrected instant settles it.
 */
export function dayStart(day: string, timeZone: string): Date {
  const naive = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(naive)) throw new Error(`Not a calendar day: ${day}`);

  const firstGuess = new Date(naive - offsetMs(new Date(naive), timeZone));
  return new Date(naive - offsetMs(firstGuess, timeZone));
}

/** The instant the day after `day` begins — the exclusive end of that day. */
export function dayEnd(day: string, timeZone: string): Date {
  return dayStart(addDays(day, 1), timeZone);
}

/** Calendar arithmetic on the day string itself, so no zone is involved. */
export function addDays(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}
