import { supabase } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface EventLogInput {
  userId?: string | null;
  level?: LogLevel;
  event: string;
  source?: string;
  message?: string;
  context?: Record<string, unknown>;
  requestId?: string;
}

export interface EventLogQuery {
  userId?: string;
  level?: LogLevel;
  event?: string;
  source?: string;
  since?: string;
  limit: number;
  offset: number;
}

/**
 * Writes a durable event to `event_logs`.
 *
 * Deliberately never throws: a failure to record telemetry must not take down
 * the request that triggered it. Failures are reported to the console logger.
 */
export async function recordEvent(input: EventLogInput): Promise<void> {
  const { error } = await supabase.from('event_logs').insert({
    user_id: input.userId ?? null,
    level: input.level ?? 'info',
    event: input.event,
    source: input.source ?? 'api',
    message: input.message ?? null,
    context: input.context ?? {},
    request_id: input.requestId ?? null,
  });

  if (error) {
    logger.warn({ err: error, event: input.event }, 'failed to write event log');
  }
}

export async function queryEvents(q: EventLogQuery) {
  let query = supabase
    .from('event_logs')
    .select('id, user_id, level, event, source, message, context, request_id, created_at', {
      count: 'exact',
    })
    .order('created_at', { ascending: false })
    .range(q.offset, q.offset + q.limit - 1);

  if (q.userId) query = query.eq('user_id', q.userId);
  if (q.level) query = query.eq('level', q.level);
  if (q.event) query = query.eq('event', q.event);
  if (q.source) query = query.eq('source', q.source);
  if (q.since) query = query.gte('created_at', q.since);

  const { data, error, count } = await query;
  if (error) throw new Error(`Failed to query event logs: ${error.message}`);

  return { events: data ?? [], total: count ?? 0 };
}

/** Aggregate counts by level and by event, for a lightweight dashboard. */
export async function summarizeEvents(userId: string, since: string) {
  const { data, error } = await supabase
    .from('event_logs')
    .select('level, event')
    .eq('user_id', userId)
    .gte('created_at', since);

  if (error) throw new Error(`Failed to summarize event logs: ${error.message}`);

  const byLevel: Record<string, number> = {};
  const byEvent: Record<string, number> = {};
  for (const row of data ?? []) {
    byLevel[row.level] = (byLevel[row.level] ?? 0) + 1;
    byEvent[row.event] = (byEvent[row.event] ?? 0) + 1;
  }

  return { since, total: data?.length ?? 0, byLevel, byEvent };
}
