import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { queryEvents, recordEvent, summarizeEvents } from '../services/log.service.js';

export const logsRouter = Router();
logsRouter.use(requireAuth);

const ingestSchema = z.object({
  event: z.string().min(1).max(120),
  level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  source: z.enum(['api', 'web', 'macos', 'ios', 'shortcuts']).default('api'),
  message: z.string().max(2000).optional(),
  context: z.record(z.unknown()).default({}),
});

const listQuerySchema = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  event: z.string().max(120).optional(),
  source: z.enum(['api', 'web', 'macos', 'ios', 'shortcuts']).optional(),
  since: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const summaryQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
});

/**
 * POST /v1/logs — clients (macOS agent, iOS app, Shortcuts) push activity here
 * so wallpaper refreshes and sync failures are visible server-side.
 */
logsRouter.post('/', validateBody(ingestSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof ingestSchema>;

  await recordEvent({
    userId,
    level: body.level,
    event: body.event,
    source: body.source,
    message: body.message,
    context: body.context,
    requestId: req.requestId,
  });

  res.status(202).json({ accepted: true });
});

/** GET /v1/logs — the caller's own event trail, newest first. */
logsRouter.get('/', validateQuery(listQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const q = res.locals.query as z.infer<typeof listQuerySchema>;

  const { events, total } = await queryEvents({ ...q, userId });

  res.json({
    events,
    pagination: { total, limit: q.limit, offset: q.offset },
  });
});

/** GET /v1/logs/summary — counts by level and event over the last N days. */
logsRouter.get('/summary', validateQuery(summaryQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const { days } = res.locals.query as z.infer<typeof summaryQuerySchema>;

  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  res.json(await summarizeEvents(userId, since));
});
