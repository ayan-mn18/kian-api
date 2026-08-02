import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { ApiError } from '../lib/errors.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { recordEvent } from '../services/log.service.js';
import { scheduleRender } from '../services/render.queue.js';
import { ensureToday } from '../services/day.service.js';

export const tasksRouter = Router();
tasksRouter.use(requireAuth);

const TASK_COLUMNS =
  'id, title, notes, completed, completed_at, position, due_date, list_day, created_at, updated_at';

/**
 * Where the write came from. Stamped onto the row so the history trigger can
 * read it — see the v0.3 note in supabase/schema.sql for why this isn't a GUC.
 */
const SOURCES = ['api', 'web', 'macos', 'ios', 'shortcuts', 'voice'] as const;

const originSchema = {
  source: z.enum(SOURCES).optional(),
  deviceId: z.string().uuid().optional(),
};

const listQuerySchema = z.object({
  completed: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const deleteQuerySchema = z.object({
  source: z.enum(SOURCES).optional(),
  deviceId: z.string().uuid().optional(),
});

const createSchema = z.object({
  title: z.string().min(1).max(280),
  notes: z.string().max(2000).optional(),
  dueDate: z.string().date().optional(),
  position: z.number().int().min(0).optional(),
  ...originSchema,
});

const updateSchema = z
  .object({
    title: z.string().min(1).max(280).optional(),
    notes: z.string().max(2000).nullable().optional(),
    completed: z.boolean().optional(),
    dueDate: z.string().date().nullable().optional(),
    position: z.number().int().min(0).optional(),
    ...originSchema,
  })
  .refine(
    (v) => Object.keys(v).some((k) => k !== 'source' && k !== 'deviceId'),
    { message: 'No fields to update' },
  );

const reorderSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
});

/**
 * GET /v1/tasks — today's list, ordered the way the overlay renders it.
 *
 * "Today" is the user's own calendar day, and reading it is what rolls the
 * list over: anything left open yesterday is carried onto today first, so an
 * unfinished task survives midnight while a completed one stays behind on the
 * day it was ticked off.
 */
tasksRouter.get('/', validateQuery(listQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const q = res.locals.query as z.infer<typeof listQuerySchema>;

  const { day } = await ensureToday(userId);

  let query = supabase
    .from('tasks')
    .select(TASK_COLUMNS)
    .eq('user_id', userId)
    .eq('list_day', day)
    .order('position', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(q.limit);

  if (q.completed !== undefined) query = query.eq('completed', q.completed);

  const { data, error } = await query;
  if (error) throw new Error(`Failed to list tasks: ${error.message}`);

  const tasks = data ?? [];
  const done = tasks.filter((t) => t.completed).length;

  res.json({
    day,
    tasks,
    progress: { completed: done, total: tasks.length },
  });
});

tasksRouter.post('/', validateBody(createSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof createSchema>;

  const { day } = await ensureToday(userId);

  // Default new tasks to the end of today's list. Positions are per-day, so a
  // fresh day starts back at zero rather than continuing yesterday's numbering.
  let position = body.position;
  if (position === undefined) {
    const { data: last } = await supabase
      .from('tasks')
      .select('position')
      .eq('user_id', userId)
      .eq('list_day', day)
      .order('position', { ascending: false })
      .limit(1)
      .maybeSingle();
    position = (last?.position ?? -1) + 1;
  }

  const { data, error } = await supabase
    .from('tasks')
    .insert({
      user_id: userId,
      title: body.title,
      notes: body.notes ?? null,
      due_date: body.dueDate ?? null,
      list_day: day,
      position,
      origin_source: body.source ?? 'api',
      origin_device_id: body.deviceId ?? null,
    })
    .select(TASK_COLUMNS)
    .single();

  if (error || !data) throw new Error(`Failed to create task: ${error?.message}`);

  await recordEvent({
    userId,
    event: 'task.created',
    requestId: req.requestId,
    context: { taskId: data.id },
  });

  // The list changed, so the wallpaper is now stale. Queued rather than awaited:
  // compositing takes a few hundred ms and the caller shouldn't pay for it.
  scheduleRender({
    userId,
    trigger: 'task.created',
    label: data.title,
    source: body.source ?? 'api',
    deviceId: body.deviceId ?? null,
  });

  res.status(201).json({ task: data });
});

tasksRouter.patch('/:id', validateBody(updateSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof updateSchema>;

  const patch: Record<string, unknown> = {};
  if (body.title !== undefined) patch.title = body.title;
  if (body.notes !== undefined) patch.notes = body.notes;
  if (body.position !== undefined) patch.position = body.position;
  if (body.dueDate !== undefined) patch.due_date = body.dueDate;
  if (body.source !== undefined) patch.origin_source = body.source;
  if (body.deviceId !== undefined) patch.origin_device_id = body.deviceId;
  if (body.completed !== undefined) {
    patch.completed = body.completed;
    patch.completed_at = body.completed ? new Date().toISOString() : null;
  }

  const { data, error } = await supabase
    .from('tasks')
    .update(patch)
    .eq('id', req.params.id)
    .eq('user_id', userId)
    .select(TASK_COLUMNS)
    .maybeSingle();

  if (error) throw new Error(`Failed to update task: ${error.message}`);
  if (!data) throw ApiError.notFound('Task not found');

  if (body.completed !== undefined) {
    await recordEvent({
      userId,
      event: body.completed ? 'task.completed' : 'task.reopened',
      requestId: req.requestId,
      context: { taskId: data.id },
    });
  }

  scheduleRender({
    userId,
    trigger:
      body.completed === undefined
        ? 'task.updated'
        : body.completed
          ? 'task.completed'
          : 'task.reopened',
    label: data.title,
    source: body.source ?? 'api',
    deviceId: body.deviceId ?? null,
  });

  res.json({ task: data });
});

tasksRouter.delete('/:id', validateQuery(deleteQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const q = res.locals.query as z.infer<typeof deleteQuerySchema>;

  // Stamp the provenance before the row disappears: the AFTER DELETE trigger
  // reads it off OLD, and without this a task added by voice would be recorded
  // as "removed via voice" no matter where the delete actually came from. An
  // origin-only update writes no history row of its own.
  if (q.source || q.deviceId) {
    await supabase
      .from('tasks')
      .update({
        ...(q.source ? { origin_source: q.source } : {}),
        ...(q.deviceId ? { origin_device_id: q.deviceId } : {}),
      })
      .eq('id', req.params.id)
      .eq('user_id', userId);
  }

  const { data, error } = await supabase
    .from('tasks')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', userId)
    // The title comes back with the deletion so the render history can say
    // which task went, rather than just that something did.
    .select('id, title')
    .maybeSingle();

  if (error) throw new Error(`Failed to delete task: ${error.message}`);
  if (!data) throw ApiError.notFound('Task not found');

  await recordEvent({
    userId,
    event: 'task.deleted',
    requestId: req.requestId,
    context: { taskId: req.params.id },
  });

  scheduleRender({
    userId,
    trigger: 'task.deleted',
    label: data.title,
    source: q.source ?? 'api',
    deviceId: q.deviceId ?? null,
  });

  res.status(204).send();
});

/** PUT /v1/tasks/reorder — ids in the order they should appear on the overlay. */
tasksRouter.put('/reorder', validateBody(reorderSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const { ids } = req.body as z.infer<typeof reorderSchema>;

  await Promise.all(
    ids.map((id, index) =>
      supabase.from('tasks').update({ position: index }).eq('id', id).eq('user_id', userId),
    ),
  );

  // Order is what the overlay renders top to bottom, so this changes the image.
  scheduleRender({ userId, trigger: 'task.updated', label: 'Reordered the list', source: 'web' });

  res.json({ ok: true, count: ids.length });
});
