import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { validateBody } from '../middleware/validate.js';
import { recordEvent } from '../services/log.service.js';

export const waitlistRouter = Router();

const joinSchema = z.object({
  email: z.string().email().max(320),
  source: z.string().max(40).optional(),
});

/**
 * POST /v1/waitlist — public, unauthenticated.
 *
 * Always answers 200. Signing up twice is not an error the visitor should have
 * to think about, and a distinguishable "already on the list" response would
 * turn this into an oracle for whether a given address is registered.
 */
waitlistRouter.post('/', validateBody(joinSchema), async (req, res) => {
  const body = req.body as z.infer<typeof joinSchema>;
  const email = body.email.toLowerCase().trim();

  const { error } = await supabase
    .from('waitlist')
    .upsert({ email, source: body.source ?? 'web' }, { onConflict: 'email', ignoreDuplicates: true });

  if (error) {
    // Don't fail the visitor's request over our own storage problem — log it
    // and let them see the confirmation they earned.
    await recordEvent({
      level: 'error',
      event: 'waitlist.write_failed',
      requestId: req.requestId,
      message: error.message,
    });
  } else {
    await recordEvent({ event: 'waitlist.joined', requestId: req.requestId, context: { email } });
  }

  res.json({ ok: true });
});
