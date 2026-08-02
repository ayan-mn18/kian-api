import { logger } from '../lib/logger.js';
import { renderWallpaper, type RenderRequest } from './wallpaper.render.js';

/**
 * Debounced, fire-and-forget render scheduling.
 *
 * Two things this buys over calling renderWallpaper() inline:
 *
 * 1. The write that triggered it doesn't wait. Compositing a 4K image takes
 *    a few hundred milliseconds, and no one adding a task should feel that.
 * 2. Typing three tasks in quick succession produces one wallpaper showing all
 *    three, instead of three wallpapers each a keystroke out of date. The last
 *    trigger wins, so the history entry reads as the change the user actually
 *    finished making.
 *
 * State is per-process. That's correct for a single instance and would need to
 * move to a shared queue before running more than one — noted here rather than
 * pre-solved, since nothing is horizontally scaled yet.
 */

const DEBOUNCE_MS = 900;

interface Pending {
  timer: NodeJS.Timeout;
  request: RenderRequest;
}

const pending = new Map<string, Pending>();

/** Queue a render for this user, replacing any request not yet started. */
export function scheduleRender(request: RenderRequest): void {
  const existing = pending.get(request.userId);
  if (existing) clearTimeout(existing.timer);

  const timer = setTimeout(() => {
    pending.delete(request.userId);
    void renderWallpaper(request).catch((err) =>
      logger.error(
        { userId: request.userId, trigger: request.trigger, err },
        'background wallpaper render failed',
      ),
    );
  }, DEBOUNCE_MS);

  // A queued render must never hold the process open during shutdown.
  timer.unref();

  pending.set(request.userId, { timer, request });
}

/**
 * Run any queued render for this user immediately.
 *
 * Used by the explicit "render now" endpoint so the caller gets the finished
 * row back rather than racing the debounce timer.
 */
export async function flushRender(request: RenderRequest) {
  const existing = pending.get(request.userId);
  if (existing) {
    clearTimeout(existing.timer);
    pending.delete(request.userId);
  }
  return renderWallpaper(request);
}
