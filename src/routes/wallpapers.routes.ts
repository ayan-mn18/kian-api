import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { ApiError } from '../lib/errors.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { recordEvent } from '../services/log.service.js';
import { flushRender, scheduleRender } from '../services/render.queue.js';
import { RENDER_COLUMNS, type RenderRow } from '../services/wallpaper.render.js';
import { BUCKETS, removeObjects, signUrl, signUrls, uploadObject } from '../services/storage.service.js';

export const wallpapersRouter = Router();
wallpapersRouter.use(requireAuth);

// One string literal, not a concatenation: supabase-js parses this at the type
// level to infer the row shape, and a joined expression widens to `string`,
// which collapses every result to GenericStringError.
const COLUMNS =
  'id, label, kind, preview, storage_path, width, height, dominant_hex, is_active, mime_type, bytes, original_name, created_at';

/** Uploads are held in memory: they go straight to Storage and never touch disk. */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});

const ACCEPTED = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/avif']);

/** Uploads are capped here; the renderer caps again at its own output size. */
const MAX_EDGE = 4096;

const applicationSchema = z.object({
  wallpaperId: z.string().uuid().optional(),
  deviceId: z.string().uuid().optional(),
  theme: z.string().min(1).max(40),
  overlayRevision: z.string().min(1).max(64),
  status: z.enum(['applied', 'failed', 'skipped']).default('applied'),
  error: z.string().max(1000).optional(),
});

const rendersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(24),
});

/** Thumbnails live beside the original, distinguished only by extension. */
function thumbPathFor(storagePath: string): string {
  return storagePath.replace(/\.[^.]+$/, '.thumb.webp');
}

async function decorate(rows: Record<string, unknown>[]) {
  const paths = rows
    .map((r) => r.storage_path as string | null)
    .filter((p): p is string => Boolean(p))
    .map(thumbPathFor);

  const signed = await signUrls(BUCKETS.uploads, paths);

  return rows.map((r) => ({
    ...r,
    url: r.storage_path ? (signed.get(thumbPathFor(r.storage_path as string)) ?? null) : null,
  }));
}

/**
 * GET /v1/wallpapers — the library.
 *
 * A brand-new account gets the bundled presets seeded on first read, so the
 * wallpaper page is never an empty grid with nothing to activate.
 */
wallpapersRouter.get('/', async (req, res) => {
  const { id: userId } = currentUser(req);

  const { error: seedError } = await supabase.rpc('kian_seed_wallpapers', { p_user_id: userId });
  if (seedError) throw new Error(`Failed to seed wallpapers: ${seedError.message}`);

  const { data, error } = await supabase
    .from('wallpapers')
    .select(COLUMNS)
    .eq('user_id', userId)
    .order('created_at', { ascending: true });

  if (error) throw new Error(`Failed to list wallpapers: ${error.message}`);

  res.json({ wallpapers: await decorate(data ?? []) });
});

/**
 * POST /v1/wallpapers/upload — multipart, one image.
 *
 * The declared Content-Type is treated as a hint, not a fact: sharp has to
 * agree it's a real image of a known format before anything is stored, so a
 * .png header on a text file gets rejected here rather than exploding later in
 * the render pipeline.
 */
wallpapersRouter.post('/upload', upload.single('file'), async (req, res) => {
  const { id: userId } = currentUser(req);
  const file = req.file;

  if (!file) throw ApiError.badRequest('Attach an image as `file`');
  if (!ACCEPTED.has(file.mimetype)) {
    throw ApiError.badRequest('Upload a PNG, JPEG, WebP or AVIF image');
  }

  let meta;
  try {
    meta = await sharp(file.buffer).metadata();
  } catch {
    throw ApiError.badRequest("That file isn't a readable image");
  }

  if (!meta.width || !meta.height) throw ApiError.badRequest("That file isn't a readable image");
  if (meta.width < 400 || meta.height < 400) {
    throw ApiError.badRequest('That image is too small to use as a wallpaper');
  }

  const id = crypto.randomUUID();
  const extension = meta.format === 'png' ? 'png' : 'jpg';

  // Normalised on the way in: EXIF rotation applied, oversized images brought
  // down to something a render can composite quickly.
  const normalised = await sharp(file.buffer)
    .rotate()
    .resize(MAX_EDGE, MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
    .toFormat(extension === 'png' ? 'png' : 'jpeg', { quality: 95 })
    .toBuffer();

  const stored = await sharp(normalised).metadata();

  const [thumbnail, dominant] = await Promise.all([
    sharp(normalised).resize(560, 350, { fit: 'cover' }).webp({ quality: 78 }).toBuffer(),
    sharp(normalised).resize(1, 1, { fit: 'cover' }).raw().toBuffer(),
  ]);

  const hex = `#${[dominant[0], dominant[1], dominant[2]]
    .map((c) => (c ?? 0).toString(16).padStart(2, '0'))
    .join('')}`;

  const storagePath = `${userId}/${id}.${extension}`;

  await uploadObject(
    BUCKETS.uploads,
    storagePath,
    normalised,
    extension === 'png' ? 'image/png' : 'image/jpeg',
  );
  await uploadObject(BUCKETS.uploads, thumbPathFor(storagePath), thumbnail, 'image/webp');

  const label = (file.originalname || 'Upload').replace(/\.[^.]+$/, '').slice(0, 60) || 'Upload';

  const { data, error } = await supabase
    .from('wallpapers')
    .insert({
      id,
      user_id: userId,
      label,
      kind: 'upload',
      storage_path: storagePath,
      preview: null,
      width: stored.width ?? null,
      height: stored.height ?? null,
      dominant_hex: hex,
      mime_type: extension === 'png' ? 'image/png' : 'image/jpeg',
      bytes: normalised.byteLength,
      original_name: file.originalname?.slice(0, 200) ?? null,
    })
    .select(COLUMNS)
    .single();

  if (error) {
    // Don't leave bytes in the bucket that no row will ever point at.
    await removeObjects(BUCKETS.uploads, [storagePath, thumbPathFor(storagePath)]);
    throw new Error(`Failed to save wallpaper: ${error.message}`);
  }

  await recordEvent({
    userId,
    event: 'wallpaper.uploaded',
    requestId: req.requestId,
    context: { wallpaperId: data.id, bytes: normalised.byteLength },
  });

  const [decorated] = await decorate([data]);
  res.status(201).json({ wallpaper: decorated });
});

/**
 * PUT /v1/wallpapers/:id/activate
 *
 * wallpapers_one_active_idx is a partial unique index, so the old active row
 * MUST be cleared before the new one is set — doing it the other way round
 * trips the constraint.
 */
wallpapersRouter.put('/:id/activate', async (req, res) => {
  const { id: userId } = currentUser(req);

  const { data: target, error: findError } = await supabase
    .from('wallpapers')
    .select('id')
    .eq('id', req.params.id)
    .eq('user_id', userId)
    .maybeSingle();

  if (findError) throw new Error(`Failed to load wallpaper: ${findError.message}`);
  if (!target) throw ApiError.notFound('Wallpaper not found');

  const { error: clearError } = await supabase
    .from('wallpapers')
    .update({ is_active: false })
    .eq('user_id', userId)
    .eq('is_active', true);

  if (clearError) throw new Error(`Failed to clear active wallpaper: ${clearError.message}`);

  const { data, error } = await supabase
    .from('wallpapers')
    .update({ is_active: true })
    .eq('id', req.params.id)
    .eq('user_id', userId)
    .select(COLUMNS)
    .single();

  if (error) throw new Error(`Failed to activate wallpaper: ${error.message}`);

  await recordEvent({
    userId,
    event: 'wallpaper.activated',
    requestId: req.requestId,
    context: { wallpaperId: data.id },
  });

  scheduleRender({ userId, trigger: 'wallpaper.changed', label: data.label, source: 'web' });

  const [decorated] = await decorate([data]);
  res.json({ wallpaper: decorated });
});

wallpapersRouter.delete('/:id', async (req, res) => {
  const { id: userId } = currentUser(req);

  const { data: target, error: findError } = await supabase
    .from('wallpapers')
    .select('id, is_active, storage_path')
    .eq('id', req.params.id)
    .eq('user_id', userId)
    .maybeSingle();

  if (findError) throw new Error(`Failed to load wallpaper: ${findError.message}`);
  if (!target) throw ApiError.notFound('Wallpaper not found');
  if (target.is_active) {
    throw ApiError.conflict('Activate another wallpaper before deleting this one');
  }

  const { error } = await supabase
    .from('wallpapers')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', userId);

  if (error) throw new Error(`Failed to delete wallpaper: ${error.message}`);

  // Row first, bytes second: an orphaned object is recoverable waste, a row
  // pointing at a deleted object is a broken image in the UI.
  if (target.storage_path) {
    await removeObjects(BUCKETS.uploads, [
      target.storage_path,
      thumbPathFor(target.storage_path),
    ]);
  }

  res.status(204).send();
});

/* -------------------------------------------------------------- renders */

async function signRenders(rows: RenderRow[]) {
  const signed = await signUrls(
    BUCKETS.renders,
    rows.map((r) => r.storage_path),
  );
  return rows.map((r) => ({ ...r, url: signed.get(r.storage_path) ?? null }));
}

/** GET /v1/wallpapers/renders — the composited history, newest first. */
wallpapersRouter.get('/renders', validateQuery(rendersQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const q = res.locals.query as z.infer<typeof rendersQuerySchema>;

  const { data, error } = await supabase
    .from('wallpaper_renders')
    .select(RENDER_COLUMNS)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(q.limit);

  if (error) throw new Error(`Failed to list renders: ${error.message}`);

  res.json({ renders: await signRenders((data ?? []) as RenderRow[]) });
});

/**
 * GET /v1/wallpapers/renders/latest — the wallpaper as it stands right now.
 *
 * Returns 204 rather than 404 when nothing has been rendered yet: an account
 * with no renders is a normal state, not a missing resource.
 */
wallpapersRouter.get('/renders/latest', async (req, res) => {
  const { id: userId } = currentUser(req);

  const { data, error } = await supabase
    .from('wallpaper_renders')
    .select(RENDER_COLUMNS)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`Failed to load render: ${error.message}`);
  if (!data) return res.status(204).send();

  const row = data as RenderRow;
  res.json({ render: { ...row, url: await signUrl(BUCKETS.renders, row.storage_path) } });
});

/**
 * POST /v1/wallpapers/render — composite now and wait for it.
 *
 * The only synchronous entry point. Everything else queues through the debounce
 * so writes stay fast; this exists for "re-render" in the UI, where the user is
 * explicitly waiting to see the result.
 */
wallpapersRouter.post('/render', async (req, res) => {
  const { id: userId } = currentUser(req);

  const render = await flushRender({ userId, trigger: 'manual', source: 'web' });
  if (!render) throw ApiError.conflict('Activate a wallpaper before rendering');

  res.json({ render: { ...render, url: await signUrl(BUCKETS.renders, render.storage_path) } });
});

/**
 * POST /v1/wallpapers/applications — a client reporting that a composited
 * wallpaper actually landed (or didn't). This is what fills the second half of
 * the history timeline.
 */
wallpapersRouter.post('/applications', validateBody(applicationSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof applicationSchema>;

  const { data, error } = await supabase
    .from('wallpaper_applications')
    .insert({
      user_id: userId,
      wallpaper_id: body.wallpaperId ?? null,
      device_id: body.deviceId ?? null,
      theme: body.theme,
      overlay_revision: body.overlayRevision,
      status: body.status,
      error: body.error ?? null,
    })
    .select('id, wallpaper_id, device_id, theme, overlay_revision, status, error, applied_at')
    .single();

  if (error) throw new Error(`Failed to record wallpaper application: ${error.message}`);

  await recordEvent({
    userId,
    level: body.status === 'failed' ? 'warn' : 'info',
    event: `wallpaper.${body.status}`,
    requestId: req.requestId,
    context: { deviceId: body.deviceId, revision: body.overlayRevision },
  });

  res.status(201).json({ application: data });
});
