import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { ApiError } from '../lib/errors.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';

export const devicesRouter = Router();
devicesRouter.use(requireAuth);

const COLUMNS = 'id, kind, name, model, last_seen_at, created_at';

const heartbeatSchema = z.object({
  kind: z.enum(['macos', 'ios', 'web', 'shortcuts']),
  name: z.string().min(1).max(120),
  model: z.string().max(200).optional(),
});

devicesRouter.get('/', async (req, res) => {
  const { data, error } = await supabase
    .from('devices')
    .select(COLUMNS)
    .eq('user_id', currentUser(req).id)
    .order('last_seen_at', { ascending: false, nullsFirst: false });

  if (error) throw new Error(`Failed to list devices: ${error.message}`);

  res.json({ devices: data ?? [] });
});

/**
 * POST /v1/devices/heartbeat — "I'm here, and I'm still alive."
 *
 * Upsert rather than insert: the web app calls this on every load and the
 * native agents call it on a timer, and none of them should be minting a new
 * device row each time. (user_id, kind, name) is the identity — see
 * devices_user_identity_idx.
 */
devicesRouter.post('/heartbeat', validateBody(heartbeatSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof heartbeatSchema>;

  const { data, error } = await supabase
    .from('devices')
    .upsert(
      {
        user_id: userId,
        kind: body.kind,
        name: body.name,
        model: body.model ?? null,
        last_seen_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,kind,name' },
    )
    .select(COLUMNS)
    .single();

  if (error) throw new Error(`Failed to register device: ${error.message}`);

  res.json({ device: data });
});

devicesRouter.delete('/:id', async (req, res) => {
  const { data, error } = await supabase
    .from('devices')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', currentUser(req).id)
    .select('id')
    .maybeSingle();

  if (error) throw new Error(`Failed to unlink device: ${error.message}`);
  if (!data) throw ApiError.notFound('Device not found');

  res.status(204).send();
});
