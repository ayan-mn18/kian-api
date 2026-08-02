import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { scheduleRender } from '../services/render.queue.js';

export const overlayRouter = Router();
overlayRouter.use(requireAuth);

export const OVERLAY_THEMES = [
  'minimal',
  'apple-glass',
  'sticky-notes',
  'terminal',
  'notion',
  'retro-pixel',
  'dark',
  'light',
] as const;

const POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'] as const;

const SETTINGS_COLUMNS =
  'theme, position, show_progress, show_date, show_quote, max_tasks, updated_at';

const updateSchema = z
  .object({
    theme: z.enum(OVERLAY_THEMES).optional(),
    position: z.enum(POSITIONS).optional(),
    showProgress: z.boolean().optional(),
    showDate: z.boolean().optional(),
    showQuote: z.boolean().optional(),
    maxTasks: z.number().int().min(1).max(20).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'No fields to update' });

/**
 * Short content hash of everything that affects the rendered overlay. Clients
 * compare it against their last render and skip re-compositing when unchanged.
 */
function revisionOf(settings: unknown, tasks: unknown[]): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ settings, tasks }))
    .digest('hex')
    .slice(0, 16);
}

overlayRouter.get('/themes', (_req, res) => {
  res.json({ themes: OVERLAY_THEMES, positions: POSITIONS });
});

overlayRouter.get('/settings', async (req, res) => {
  const { id: userId } = currentUser(req);

  const { data, error } = await supabase
    .from('overlay_settings')
    .select(SETTINGS_COLUMNS)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw new Error(`Failed to load overlay settings: ${error.message}`);

  // Users created before overlay_settings existed won't have a row yet.
  if (!data) {
    const { data: created } = await supabase
      .from('overlay_settings')
      .insert({ user_id: userId })
      .select(SETTINGS_COLUMNS)
      .single();
    return res.json({ settings: created });
  }

  res.json({ settings: data });
});

overlayRouter.patch('/settings', validateBody(updateSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof updateSchema>;

  const patch: Record<string, unknown> = {};
  if (body.theme !== undefined) patch.theme = body.theme;
  if (body.position !== undefined) patch.position = body.position;
  if (body.showProgress !== undefined) patch.show_progress = body.showProgress;
  if (body.showDate !== undefined) patch.show_date = body.showDate;
  if (body.showQuote !== undefined) patch.show_quote = body.showQuote;
  if (body.maxTasks !== undefined) patch.max_tasks = body.maxTasks;

  const { data, error } = await supabase
    .from('overlay_settings')
    .upsert({ user_id: userId, ...patch }, { onConflict: 'user_id' })
    .select(SETTINGS_COLUMNS)
    .single();

  if (error) throw new Error(`Failed to update overlay settings: ${error.message}`);

  // Theme, position and which elements show all change the picture.
  scheduleRender({ userId, trigger: 'settings.changed', label: data.theme, source: 'web' });

  res.json({ settings: data });
});

/**
 * GET /v1/overlay/manifest — everything a client needs to render the overlay
 * in one round trip. The macOS agent and the iOS Shortcut both poll this.
 */
overlayRouter.get('/manifest', async (req, res) => {
  const { id: userId } = currentUser(req);

  const [settingsResult, tasksResult] = await Promise.all([
    supabase.from('overlay_settings').select(SETTINGS_COLUMNS).eq('user_id', userId).maybeSingle(),
    supabase
      .from('tasks')
      .select('id, title, completed, position')
      .eq('user_id', userId)
      .order('position', { ascending: true }),
  ]);

  const tasks = tasksResult.data ?? [];
  const settings = settingsResult.data ?? { theme: 'minimal', max_tasks: 7 };
  const visible = tasks.slice(0, (settings as { max_tasks: number }).max_tasks ?? 7);

  res.json({
    generatedAt: new Date().toISOString(),
    settings,
    tasks: visible,
    progress: {
      completed: tasks.filter((t) => t.completed).length,
      total: tasks.length,
    },
    // Clients cache on this: if it hasn't changed, skip re-compositing.
    revision: revisionOf(settings, visible),
  });
});
