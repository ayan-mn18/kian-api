import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { ApiError } from '../lib/errors.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateQuery } from '../middleware/validate.js';
import { BUCKETS, signUrls } from '../services/storage.service.js';
import { RENDER_COLUMNS, type RenderRow } from '../services/wallpaper.render.js';
import { timezoneOf } from '../services/day.service.js';
import { dayEnd, dayStart } from '../lib/day.js';

export const historyRouter = Router();
historyRouter.use(requireAuth);

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const activityQuerySchema = z
  .object({
    from: z.string().regex(DAY, 'Expected YYYY-MM-DD'),
    to: z.string().regex(DAY, 'Expected YYYY-MM-DD'),
  })
  .refine((v) => v.from <= v.to, { message: '`from` must not be after `to`' })
  .refine((v) => dayDiff(v.from, v.to) <= 370, {
    // The calendar asks for a month at a time; a year is generous headroom and
    // stops a hand-crafted request from generating a million-row series.
    message: 'Range must be 370 days or fewer',
  });

function dayDiff(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
}

interface EventRow {
  id: number;
  task_id: string | null;
  action: string;
  title_snapshot: string;
  source: string;
  detail: Record<string, unknown>;
  occurred_at: string;
  devices: { name: string; kind: string } | null;
}

interface ApplicationRow {
  id: string;
  theme: string;
  overlay_revision: string;
  status: string;
  error: string | null;
  applied_at: string;
  devices: { name: string; kind: string } | null;
}

/**
 * GET /v1/history/activity?from=&to= — one row per day in range, including
 * empty days, so the calendar grid renders continuously without the client
 * filling gaps itself.
 */
historyRouter.get('/activity', validateQuery(activityQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const q = res.locals.query as z.infer<typeof activityQuerySchema>;

  const timezone = await timezoneOf(userId);

  const { data, error } = await supabase.rpc('kian_daily_activity', {
    p_user_id: userId,
    p_from: q.from,
    p_to: q.to,
    p_timezone: timezone,
  });

  if (error) throw new Error(`Failed to load activity: ${error.message}`);

  res.json({
    from: q.from,
    to: q.to,
    days: (data ?? []).map(
      (d: {
        day: string;
        created_count: number;
        completed_count: number;
        deleted_count: number;
        wallpaper_count: number;
      }) => ({
        day: d.day,
        created: d.created_count,
        completed: d.completed_count,
        deleted: d.deleted_count,
        wallpapers: d.wallpaper_count,
      }),
    ),
  });
});

/**
 * GET /v1/history/day/:day — the full timeline for one day.
 *
 * Bucketed in the user's own zone to match kian_daily_activity, so a cell in
 * the calendar and the timeline it opens always agree on what happened that
 * day. The window is derived rather than assumed to be 24 hours — on a DST
 * changeover the local day is 23 or 25.
 */
historyRouter.get('/day/:day', async (req, res) => {
  const { id: userId } = currentUser(req);
  const day = req.params.day;

  if (!DAY.test(day)) throw ApiError.badRequest('Expected a YYYY-MM-DD day');

  const timezone = await timezoneOf(userId);

  let start: string;
  let end: string;
  try {
    start = dayStart(day, timezone).toISOString();
    end = dayEnd(day, timezone).toISOString();
  } catch {
    throw ApiError.badRequest('Not a real date');
  }

  const [eventsResult, applicationsResult, rendersResult] = await Promise.all([
    supabase
      .from('task_events')
      .select('id, task_id, action, title_snapshot, source, detail, occurred_at, devices(name, kind)')
      .eq('user_id', userId)
      .gte('occurred_at', start)
      .lt('occurred_at', end)
      .order('occurred_at', { ascending: true }),
    supabase
      .from('wallpaper_applications')
      .select('id, theme, overlay_revision, status, error, applied_at, devices(name, kind)')
      .eq('user_id', userId)
      .gte('applied_at', start)
      .lt('applied_at', end)
      .order('applied_at', { ascending: true }),
    supabase
      .from('wallpaper_renders')
      .select(RENDER_COLUMNS)
      .eq('user_id', userId)
      .gte('created_at', start)
      .lt('created_at', end)
      .order('created_at', { ascending: true }),
  ]);

  if (eventsResult.error) throw new Error(`Failed to load events: ${eventsResult.error.message}`);
  if (applicationsResult.error) {
    throw new Error(`Failed to load applications: ${applicationsResult.error.message}`);
  }
  if (rendersResult.error) throw new Error(`Failed to load renders: ${rendersResult.error.message}`);

  const events = (eventsResult.data ?? []) as unknown as EventRow[];
  const applications = (applicationsResult.data ?? []) as unknown as ApplicationRow[];

  // The calendar counts renders, so the timeline it opens has to list them —
  // otherwise a day reading "3 wallpapers" shows nothing when you click it.
  const renders = (rendersResult.data ?? []) as RenderRow[];
  const signed = await signUrls(
    BUCKETS.renders,
    renders.map((r) => r.storage_path),
  );

  res.json({
    day,
    renders: renders.map((r) => ({
      ...r,
      url: signed.get(r.storage_path) ?? null,
    })),
    events: events.map((e) => ({
      id: e.id,
      taskId: e.task_id,
      action: e.action,
      titleSnapshot: e.title_snapshot,
      source: e.source,
      deviceName: e.devices?.name ?? null,
      detail: e.detail,
      occurredAt: e.occurred_at,
    })),
    applications: applications.map((a) => ({
      id: a.id,
      theme: a.theme,
      overlayRevision: a.overlay_revision,
      deviceName: a.devices?.name ?? 'this device',
      deviceKind: a.devices?.kind ?? 'web',
      status: a.status,
      error: a.error,
      appliedAt: a.applied_at,
    })),
  });
});
