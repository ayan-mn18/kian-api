import crypto from 'node:crypto';
import sharp from 'sharp';
import type { OverlayOptions } from 'sharp';
import { supabase } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';
import { BUCKETS, downloadObject, removeObjects, uploadObject } from './storage.service.js';
import { cssGradientToSvg, solidSvg } from './gradient.js';
import { buildOverlay } from './overlay.layout.js';
import { ensureToday } from './day.service.js';
import type { OverlayPosition, OverlayTheme, RenderTask } from './overlay.layout.js';

/**
 * The render engine: base wallpaper + today's list → one finished image.
 *
 * This runs on the server rather than in a client on purpose. A task added by
 * voice from a phone has to produce a wallpaper even when no Mac is awake to
 * draw one, so the artifact is built here and devices only ever collect it.
 */

export type RenderTrigger =
  | 'task.created'
  | 'task.completed'
  | 'task.reopened'
  | 'task.updated'
  | 'task.deleted'
  | 'settings.changed'
  | 'wallpaper.changed'
  | 'manual';

export interface RenderRequest {
  userId: string;
  trigger: RenderTrigger;
  /** Human-readable cause, e.g. the title of the task that changed. */
  label?: string | null;
  source?: string;
  deviceId?: string | null;
}

export interface RenderRow {
  id: string;
  wallpaper_id: string | null;
  storage_path: string;
  width: number;
  height: number;
  bytes: number | null;
  theme: string;
  position: string;
  task_count: number;
  done_count: number;
  revision: string;
  trigger_event: string;
  trigger_label: string | null;
  source: string;
  created_at: string;
}

// Kept as a single literal so supabase-js can infer the row type from it.
export const RENDER_COLUMNS =
  'id, wallpaper_id, storage_path, width, height, bytes, theme, position, task_count, done_count, revision, trigger_event, trigger_label, source, created_at';

/** How many composites to keep per user before the oldest start rolling off. */
const HISTORY_LIMIT = 24;

/**
 * Long edge cap. Above this the PNGs get large enough to be slow to store and
 * slow to hand back over a signed URL, and no display gains from the extra
 * pixels once the image is scaled to fit anyway.
 */
const MAX_EDGE = 3840;

const DEFAULT_SIZE = { width: 2560, height: 1440 };

/** One render per user at a time; concurrent triggers await the same promise. */
const inFlight = new Map<string, Promise<RenderRow | null>>();

interface BaseImage {
  buffer: Buffer;
  width: number;
  height: number;
  /** Synthetic gradients stay PNG; photographs would bloat as lossless. */
  synthetic: boolean;
}

/** Fit within MAX_EDGE, preserving aspect and keeping both sides even. */
function targetSize(width: number, height: number) {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  return {
    width: Math.max(2, Math.round((width * scale) / 2) * 2),
    height: Math.max(2, Math.round((height * scale) / 2) * 2),
  };
}

async function loadBase(wallpaper: {
  storage_path: string | null;
  preview: string | null;
  dominant_hex: string | null;
  width: number | null;
  height: number | null;
}): Promise<BaseImage> {
  // An upload: real bytes in Storage.
  if (wallpaper.storage_path) {
    const raw = await downloadObject(BUCKETS.uploads, wallpaper.storage_path);
    const meta = await sharp(raw).metadata();
    const size = targetSize(meta.width ?? DEFAULT_SIZE.width, meta.height ?? DEFAULT_SIZE.height);

    const buffer = await sharp(raw)
      .rotate() // honour EXIF orientation before we lose the metadata
      .resize(size.width, size.height, { fit: 'cover' })
      .toBuffer();

    return { buffer, ...size, synthetic: false };
  }

  // A preset: no bytes, just the CSS the web app paints.
  const size = targetSize(
    wallpaper.width ?? DEFAULT_SIZE.width,
    wallpaper.height ?? DEFAULT_SIZE.height,
  );

  const svg =
    (wallpaper.preview ? cssGradientToSvg(wallpaper.preview, size.width, size.height) : null) ??
    solidSvg(wallpaper.dominant_hex ?? '#0a0616', size.width, size.height);

  const buffer = await sharp(Buffer.from(svg)).png().toBuffer();
  return { buffer, ...size, synthetic: true };
}

function revisionOf(input: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16);
}

async function pruneHistory(userId: string): Promise<void> {
  const { data, error } = await supabase
    .from('wallpaper_renders')
    .select('id, storage_path')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .range(HISTORY_LIMIT, HISTORY_LIMIT + 200);

  if (error || !data || data.length === 0) return;

  await removeObjects(
    BUCKETS.renders,
    data.map((r) => r.storage_path),
  );
  await supabase
    .from('wallpaper_renders')
    .delete()
    .in(
      'id',
      data.map((r) => r.id),
    );
}

async function composite(request: RenderRequest): Promise<RenderRow | null> {
  const { userId } = request;

  // Guarantees a library exists for accounts that have never opened the page.
  await supabase.rpc('kian_seed_wallpapers', { p_user_id: userId });

  // Ahead of the reads, not alongside them: the wallpaper has to show the same
  // list the app does, and a render triggered just after midnight is often the
  // first thing to notice the day changed.
  const { day, timezone: timeZone } = await ensureToday(userId);

  const [wallpaperResult, settingsResult, tasksResult, latestResult] =
    await Promise.all([
      supabase
        .from('wallpapers')
        .select('id, label, kind, preview, storage_path, dominant_hex, width, height')
        .eq('user_id', userId)
        .eq('is_active', true)
        .maybeSingle(),
      supabase
        .from('overlay_settings')
        .select('theme, position, show_progress, show_date, show_quote, max_tasks')
        .eq('user_id', userId)
        .maybeSingle(),
      supabase
        .from('tasks')
        .select('title, completed, position, created_at')
        .eq('user_id', userId)
        .eq('list_day', day)
        .order('position', { ascending: true })
        .order('created_at', { ascending: true }),
      supabase
        .from('wallpaper_renders')
        .select(RENDER_COLUMNS)
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

  const wallpaper = wallpaperResult.data;
  if (!wallpaper) {
    logger.warn({ userId }, 'render skipped: no active wallpaper');
    return null;
  }

  const settings = settingsResult.data ?? {
    theme: 'minimal',
    position: 'top-right',
    show_progress: true,
    show_date: true,
    show_quote: false,
    max_tasks: 7,
  };

  const allTasks = tasksResult.data ?? [];
  const visible: RenderTask[] = allTasks
    .slice(0, settings.max_tasks ?? 7)
    .map((t) => ({ title: t.title, completed: t.completed }));

  const base = await loadBase(wallpaper);

  // The day is part of the revision so the date header alone is enough to make
  // a new render: at midnight the list may be byte-identical but the image on
  // the desktop is now showing yesterday's date.
  const revision = revisionOf({
    wallpaper: wallpaper.id,
    settings,
    tasks: visible,
    day,
    size: [base.width, base.height],
  });

  // Nothing that affects the image has changed, so re-storing it would only add
  // a duplicate to the history strip.
  const latest = latestResult.data as RenderRow | null;
  if (latest && latest.revision === revision) return latest;

  const overlay = buildOverlay({
    width: base.width,
    height: base.height,
    theme: (settings.theme ?? 'minimal') as OverlayTheme,
    position: (settings.position ?? 'top-right') as OverlayPosition,
    tasks: visible,
    totalCount: allTasks.length,
    doneCount: allTasks.filter((t) => t.completed).length,
    showProgress: settings.show_progress ?? true,
    showDate: settings.show_date ?? true,
    showQuote: settings.show_quote ?? false,
    now: new Date(),
    timeZone,
  });

  const layers: OverlayOptions[] = [];

  // Apple Glass frosts the wallpaper itself rather than faking it with a flat
  // wash: the card's footprint is cut out, blurred, and put back underneath.
  if (overlay.frosted) {
    const left = Math.max(0, Math.min(overlay.rect.x, base.width - 1));
    const top = Math.max(0, Math.min(overlay.rect.y, base.height - 1));
    const width = Math.min(overlay.rect.width, base.width - left);
    const height = Math.min(overlay.rect.height, base.height - top);

    if (width > 0 && height > 0) {
      const frost = await sharp(base.buffer)
        .extract({ left, top, width, height })
        .blur(Math.max(4, Math.round(base.height / 60)))
        .toBuffer();
      layers.push({ input: frost, left, top });
    }
  }

  layers.push({ input: Buffer.from(overlay.svg), top: 0, left: 0 });

  const pipeline = sharp(base.buffer).composite(layers);
  const output = base.synthetic
    ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
    : await pipeline.jpeg({ quality: 92, mozjpeg: true }).toBuffer();

  const extension = base.synthetic ? 'png' : 'jpg';
  const contentType = base.synthetic ? 'image/png' : 'image/jpeg';
  const storagePath = `${userId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${extension}`;

  await uploadObject(BUCKETS.renders, storagePath, output, contentType);

  const { data, error } = await supabase
    .from('wallpaper_renders')
    .insert({
      user_id: userId,
      wallpaper_id: wallpaper.id,
      storage_path: storagePath,
      width: base.width,
      height: base.height,
      bytes: output.byteLength,
      theme: settings.theme ?? 'minimal',
      position: settings.position ?? 'top-right',
      task_count: allTasks.length,
      done_count: allTasks.filter((t) => t.completed).length,
      revision,
      trigger_event: request.trigger,
      trigger_label: request.label ?? null,
      source: request.source ?? 'api',
      device_id: request.deviceId ?? null,
    })
    .select(RENDER_COLUMNS)
    .single();

  if (error) {
    // The bytes are already stored; without a row nothing will ever find them.
    await removeObjects(BUCKETS.renders, [storagePath]);
    throw new Error(`Failed to record render: ${error.message}`);
  }

  void pruneHistory(userId).catch((err) =>
    logger.warn({ userId, err }, 'failed to prune render history'),
  );

  logger.info(
    { userId, trigger: request.trigger, bytes: output.byteLength, revision },
    'wallpaper rendered',
  );

  return data as RenderRow;
}

/** Render now, coalescing with any render already running for this user. */
export function renderWallpaper(request: RenderRequest): Promise<RenderRow | null> {
  const existing = inFlight.get(request.userId);
  if (existing) return existing;

  const promise = composite(request).finally(() => inFlight.delete(request.userId));
  inFlight.set(request.userId, promise);
  return promise;
}
