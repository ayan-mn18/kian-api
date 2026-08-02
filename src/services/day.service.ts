import { supabase } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';
import { safeTimeZone, todayIn } from '../lib/day.js';

/**
 * The daily rollover.
 *
 * The list is per-day: a task carries the calendar day it belongs to, and
 * reading the list means reading today's rows. Without a rollover step that
 * would silently drop anything left unfinished at midnight, so the first read
 * of a new day carries every still-open task forward onto it.
 *
 * Completed tasks deliberately stay behind on the day they were finished. That
 * is what makes the day a record rather than a rolling backlog — the history
 * timeline for yesterday and yesterday's list agree with each other.
 */

export interface TodayContext {
  /** The user's local calendar day, `YYYY-MM-DD`. */
  day: string;
  /** Their IANA zone, already validated — safe to hand to Intl or Postgres. */
  timezone: string;
}

/**
 * Users already rolled forward today, so a burst of reads costs one write.
 *
 * In process memory, like the render queue: correctness never depends on it
 * (a miss just re-runs an idempotent update), so a restart or a second
 * instance is harmless. See the note in render.queue.ts.
 */
const rolled = new Map<string, string>();

export async function timezoneOf(userId: string): Promise<string> {
  const { data } = await supabase
    .from('user_preferences')
    .select('timezone')
    .eq('user_id', userId)
    .maybeSingle();

  return safeTimeZone(data?.timezone);
}

/**
 * Resolves the user's today and makes sure the list has rolled onto it.
 *
 * Call this before reading or writing the task list from anywhere — routes,
 * agent tools, the wallpaper renderer. It is cheap after the first call of the
 * day and idempotent every time.
 */
export async function ensureToday(userId: string): Promise<TodayContext> {
  const timezone = await timezoneOf(userId);
  const day = todayIn(timezone);

  if (rolled.get(userId) === day) return { day, timezone };

  const { error } = await supabase
    .from('tasks')
    .update({ list_day: day })
    .eq('user_id', userId)
    .eq('completed', false)
    .lt('list_day', day);

  if (error) {
    // A failed rollover means the user sees an empty list rather than a wrong
    // one, which is recoverable on the next read. Don't poison the memo.
    logger.warn({ err: error, userId, day }, 'failed to roll tasks onto today');
    return { day, timezone };
  }

  rolled.set(userId, day);
  return { day, timezone };
}
