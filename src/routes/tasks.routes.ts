import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { ApiError } from '../lib/errors.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { recordEvent } from '../services/log.service.js';

export const tasksRouter = Router();
tasksRouter.use(requireAuth);

const TASK_COLUMNS =
  'id, title, notes, completed, completed_at, position, due_date, created_at, updated_at';

const listQuerySchema = z.object({
  completed: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const createSchema = z.object({
  title: z.string().min(1).max(280),
  notes: z.string().max(2000).optional(),
  dueDate: z.string().date().optional(),
  position: z.number().int().min(0).optional(),
});

const updateSchema = z
  .object({
    title: z.string().min(1).max(280).optional(),
    notes: z.string().max(2000).nullable().optional(),
    completed: z.boolean().optional(),
    dueDate: z.string().date().nullable().optional(),
    position: z.number().int().min(0).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'No fields to update' });

const reorderSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
});

/** GET /v1/tasks — today's list, ordered the way the overlay renders it. */
tasksRouter.get('/', validateQuery(listQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const q = res.locals.query as z.infer<typeof listQuerySchema>;

  let query = supabase
    .from('tasks')
    .select(TASK_COLUMNS)
    .eq('user_id', userId)
    .order('position', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(q.limit);

  if (q.completed !== undefined) query = query.eq('completed', q.completed);

  const { data, error } = await query;
  if (error) throw new Error(`Failed to list tasks: ${error.message}`);

  const tasks = data ?? [];
  const done = tasks.filter((t) => t.completed).length;

  res.json({
    tasks,
    progress: { completed: done, total: tasks.length },
  });
});

tasksRouter.post('/', validateBody(createSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof createSchema>;

  // Default new tasks to the end of the list.
  let position = body.position;
  if (position === undefined) {
    const { data: last } = await supabase
      .from('tasks')
      .select('position')
      .eq('user_id', userId)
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
      position,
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

  res.json({ task: data });
});

tasksRouter.delete('/:id', async (req, res) => {
  const { id: userId } = currentUser(req);

  const { data, error } = await supabase
    .from('tasks')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', userId)
    .select('id')
    .maybeSingle();

  if (error) throw new Error(`Failed to delete task: ${error.message}`);
  if (!data) throw ApiError.notFound('Task not found');

  await recordEvent({
    userId,
    event: 'task.deleted',
    requestId: req.requestId,
    context: { taskId: req.params.id },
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

  res.json({ ok: true, count: ids.length });
});
