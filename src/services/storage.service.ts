import { supabase } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';

/**
 * Supabase Storage — the only place wallpaper bytes live.
 *
 * Both buckets are private. Nothing is served from a public URL: reads go out
 * as short-lived signed URLs minted per request, so a leaked image link expires
 * on its own and a guessed storage path is worthless without a signature.
 *
 * Paths are always prefixed with the owner's user id. That's a convenience for
 * cleanup rather than a security boundary — authorization is enforced in the
 * route layer, because the service-role key ignores RLS entirely.
 */
export const BUCKETS = {
  /** Base images the user uploaded, plus their thumbnails. */
  uploads: 'kian-wallpapers',
  /** Composited PNGs produced by the render engine. */
  renders: 'kian-renders',
} as const;

/** Signed URLs last an hour — long enough for a page session, short enough to matter. */
export const SIGNED_URL_TTL = 60 * 60;

let ensured: Promise<void> | null = null;

/**
 * Create both buckets if they don't exist yet.
 *
 * Runs once per process and is safe to call from anywhere; the promise is
 * cached so a burst of concurrent uploads doesn't race to create the same
 * bucket. A bucket that already exists comes back as an error we ignore, which
 * is cheaper than listing buckets first.
 */
export function ensureBuckets(): Promise<void> {
  ensured ??= (async () => {
    for (const name of Object.values(BUCKETS)) {
      const { error } = await supabase.storage.createBucket(name, {
        public: false,
        fileSizeLimit: 25 * 1024 * 1024,
        allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/avif'],
      });

      // "already exists" is the expected steady state, not a failure.
      if (error && !/already exists/i.test(error.message)) {
        logger.error({ bucket: name, err: error.message }, 'failed to create storage bucket');
        throw new Error(`Storage bucket ${name} unavailable: ${error.message}`);
      }
    }
  })();

  return ensured;
}

export async function uploadObject(
  bucket: string,
  path: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  await ensureBuckets();

  const { error } = await supabase.storage
    .from(bucket)
    .upload(path, body, { contentType, upsert: true });

  if (error) throw new Error(`Failed to store ${path}: ${error.message}`);
}

export async function downloadObject(bucket: string, path: string): Promise<Buffer> {
  const { data, error } = await supabase.storage.from(bucket).download(path);
  if (error || !data) throw new Error(`Failed to read ${path}: ${error?.message}`);
  return Buffer.from(await data.arrayBuffer());
}

/** Best-effort delete. A missing object is already the desired end state. */
export async function removeObjects(bucket: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const { error } = await supabase.storage.from(bucket).remove(paths);
  if (error) logger.warn({ bucket, paths, err: error.message }, 'failed to remove objects');
}

export async function signUrl(bucket: string, path: string): Promise<string | null> {
  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(path, SIGNED_URL_TTL);

  if (error) {
    logger.warn({ bucket, path, err: error.message }, 'failed to sign url');
    return null;
  }
  return data?.signedUrl ?? null;
}

/**
 * Sign many paths at once.
 *
 * createSignedUrls returns results in request order but drops the leading
 * bucket segment from `path`, so the caller's original path is what gets keyed
 * — matching on the returned path would miss every time.
 */
export async function signUrls(
  bucket: string,
  paths: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (paths.length === 0) return out;

  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrls(paths, SIGNED_URL_TTL);

  if (error || !data) {
    logger.warn({ bucket, err: error?.message }, 'failed to sign urls');
    return out;
  }

  data.forEach((entry, i) => {
    const path = paths[i];
    if (path && entry.signedUrl) out.set(path, entry.signedUrl);
  });

  return out;
}
