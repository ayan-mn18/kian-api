import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';

export const preferencesRouter = Router();
preferencesRouter.use(requireAuth);

export const VOICE_IDS = ['rachel', 'adam', 'bella', 'browser'] as const;

const COLUMNS =
  'voice_id, speak_replies, wake_word, auto_apply_wallpaper, notify_on_failure, timezone, updated_at';

const updateSchema = z
  .object({
    voiceId: z.enum(VOICE_IDS).optional(),
    speakReplies: z.boolean().optional(),
    wakeWord: z.boolean().optional(),
    autoApplyWallpaper: z.boolean().optional(),
    notifyOnFailure: z.boolean().optional(),
    // The renderer prints "today" onto the wallpaper, so it needs the user's
    // day boundary rather than the server's. Reported by the browser.
    timezone: z.string().min(1).max(64).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'No fields to update' });

/**
 * Preferences are lazily materialised: a user created before this table existed
 * (or before their first visit to Settings) has no row, and the column defaults
 * are the correct answer for them.
 */
async function ensureRow(userId: string) {
  const { data, error } = await supabase
    .from('user_preferences')
    .select(COLUMNS)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw new Error(`Failed to load preferences: ${error.message}`);
  if (data) return data;

  const { data: created, error: insertError } = await supabase
    .from('user_preferences')
    .insert({ user_id: userId })
    .select(COLUMNS)
    .single();

  if (insertError) throw new Error(`Failed to create preferences: ${insertError.message}`);
  return created;
}

preferencesRouter.get('/', async (req, res) => {
  res.json({ preferences: await ensureRow(currentUser(req).id) });
});

preferencesRouter.patch('/', validateBody(updateSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof updateSchema>;

  const patch: Record<string, unknown> = {};
  if (body.voiceId !== undefined) patch.voice_id = body.voiceId;
  if (body.speakReplies !== undefined) patch.speak_replies = body.speakReplies;
  if (body.wakeWord !== undefined) patch.wake_word = body.wakeWord;
  if (body.autoApplyWallpaper !== undefined) patch.auto_apply_wallpaper = body.autoApplyWallpaper;
  if (body.notifyOnFailure !== undefined) patch.notify_on_failure = body.notifyOnFailure;
  if (body.timezone !== undefined) patch.timezone = body.timezone;

  const { data, error } = await supabase
    .from('user_preferences')
    .upsert({ user_id: userId, ...patch }, { onConflict: 'user_id' })
    .select(COLUMNS)
    .single();

  if (error) throw new Error(`Failed to update preferences: ${error.message}`);

  res.json({ preferences: data });
});
