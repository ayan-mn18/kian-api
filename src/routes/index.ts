import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { authRouter } from './auth.routes.js';
import { tasksRouter } from './tasks.routes.js';
import { logsRouter } from './logs.routes.js';
import { overlayRouter } from './overlay.routes.js';
import { preferencesRouter } from './preferences.routes.js';
import { devicesRouter } from './devices.routes.js';
import { wallpapersRouter } from './wallpapers.routes.js';
import { historyRouter } from './history.routes.js';
import { waitlistRouter } from './waitlist.routes.js';
import { agentRouter } from './agent.routes.js';

export const apiRouter = Router();

/** Liveness — process is up. Never touches the database. */
apiRouter.get('/health/live', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

/** Readiness — we can actually reach Supabase. */
apiRouter.get('/health', async (_req, res) => {
  const started = Date.now();
  const { error } = await supabase.from('users').select('id', { head: true, count: 'exact' });

  const db = error
    ? { reachable: false as const, error: error.message }
    : { reachable: true as const, latencyMs: Date.now() - started };

  res.status(error ? 503 : 200).json({
    status: error ? 'degraded' : 'ok',
    service: 'kian-api',
    version: '0.1.0',
    db,
  });
});

apiRouter.use('/v1/auth', authRouter);
apiRouter.use('/v1/tasks', tasksRouter);
apiRouter.use('/v1/logs', logsRouter);
apiRouter.use('/v1/overlay', overlayRouter);
apiRouter.use('/v1/preferences', preferencesRouter);
apiRouter.use('/v1/devices', devicesRouter);
apiRouter.use('/v1/wallpapers', wallpapersRouter);
apiRouter.use('/v1/history', historyRouter);
apiRouter.use('/v1/waitlist', waitlistRouter);
apiRouter.use('/v1/agent', agentRouter);
