/**
 * A narrow CSS-gradient → SVG translator.
 *
 * Preset wallpapers have no bytes in Storage; they're a CSS `background` string
 * that the web app paints directly. The renderer needs the same picture as real
 * pixels, and the alternative — shipping three large images and keeping them in
 * sync with the CSS — is worse than translating the handful of gradient forms
 * kian_seed_wallpapers actually emits.
 *
 * Deliberately not a general CSS parser. It understands `linear-gradient(Ndeg,
 * …)` and `radial-gradient(ellipse at X% Y%, …)` with hex or `transparent`
 * stops, and returns null on anything else so the caller can fall back to a
 * flat fill rather than render something wrong.
 */

interface Stop {
  color: string;
  /** 0–1 along the gradient line. */
  offset: number;
  opacity: number;
}

/** Split on commas that aren't inside parentheses. */
function splitTopLevel(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(value.slice(start).trim());
  return out.filter(Boolean);
}

function parseStops(parts: string[]): Stop[] | null {
  const stops: Stop[] = [];

  parts.forEach((part, i) => {
    const m = /^(#[0-9a-fA-F]{3,8}|transparent|rgba?\([^)]*\))\s*(?:([\d.]+)%)?$/.exec(part.trim());
    if (!m) return;

    const raw = m[1] ?? '';
    const pct = m[2] !== undefined ? Number(m[2]) / 100 : i / Math.max(1, parts.length - 1);

    stops.push({
      // SVG has no `transparent` keyword; it's black at zero alpha, and the
      // colour matters because stop interpolation runs through it.
      color: raw === 'transparent' ? '#000000' : raw,
      offset: Math.min(1, Math.max(0, pct)),
      opacity: raw === 'transparent' ? 0 : 1,
    });
  });

  return stops.length >= 2 ? stops : null;
}

function stopMarkup(stops: Stop[]): string {
  return stops
    .map(
      (s) =>
        `<stop offset="${(s.offset * 100).toFixed(2)}%" stop-color="${s.color}" ` +
        `stop-opacity="${s.opacity}"/>`,
    )
    .join('');
}

function linearLayer(args: string, id: string, w: number, h: number) {
  const parts = splitTopLevel(args);
  const angleMatch = /^(-?[\d.]+)deg$/.exec(parts[0]?.trim() ?? '');
  if (!angleMatch) return null;

  const stops = parseStops(parts.slice(1));
  if (!stops) return null;

  // CSS angles run clockwise from "to top"; SVG wants two points in user space.
  const rad = (Number(angleMatch[1]) * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = -Math.cos(rad);
  const length = Math.abs(w * dx) + Math.abs(h * dy);

  const x1 = w / 2 - (dx * length) / 2;
  const y1 = h / 2 - (dy * length) / 2;
  const x2 = w / 2 + (dx * length) / 2;
  const y2 = h / 2 + (dy * length) / 2;

  return {
    def:
      `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" ` +
      `x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}">` +
      stopMarkup(stops) +
      `</linearGradient>`,
    rect: `<rect width="${w}" height="${h}" fill="url(#${id})"/>`,
  };
}

function radialLayer(args: string, id: string, w: number, h: number) {
  const parts = splitTopLevel(args);
  const posMatch = /^(?:ellipse|circle)?\s*at\s+([\d.]+)%\s+([\d.]+)%$/.exec(parts[0]?.trim() ?? '');
  if (!posMatch) return null;

  const stops = parseStops(parts.slice(1));
  if (!stops) return null;

  const cx = (Number(posMatch[1]) / 100) * w;
  const cy = (Number(posMatch[2]) / 100) * h;

  // CSS defaults to farthest-corner sizing. The exact ellipse isn't worth
  // chasing for a soft decorative blob, so this uses the farthest-corner
  // distance as a single radius and lets the stop offsets do the shaping.
  const r = Math.max(
    Math.hypot(cx, cy),
    Math.hypot(w - cx, cy),
    Math.hypot(cx, h - cy),
    Math.hypot(w - cx, h - cy),
  );

  return {
    def:
      `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" ` +
      `cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}">` +
      stopMarkup(stops) +
      `</radialGradient>`,
    rect: `<rect width="${w}" height="${h}" fill="url(#${id})"/>`,
  };
}

/**
 * Translate a CSS `background` value into a standalone SVG document.
 *
 * Returns null if any layer is unrecognised — a partially translated gradient
 * would look like a rendering bug, so the caller falls back to a flat colour
 * instead.
 */
export function cssGradientToSvg(css: string, width: number, height: number): string | null {
  const layers = splitTopLevel(css);
  if (layers.length === 0) return null;

  const defs: string[] = [];
  const rects: string[] = [];

  // CSS paints the first-listed layer on top; SVG paints in document order.
  layers.reverse().forEach((layer, i) => {
    const m = /^(linear-gradient|radial-gradient)\((.*)\)$/s.exec(layer.trim());
    if (!m?.[2]) return;

    const built =
      m[1] === 'linear-gradient'
        ? linearLayer(m[2], `g${i}`, width, height)
        : radialLayer(m[2], `g${i}`, width, height);

    if (built) {
      defs.push(built.def);
      rects.push(built.rect);
    }
  });

  if (rects.length !== layers.length) return null;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<defs>${defs.join('')}</defs>${rects.join('')}</svg>`
  );
}

/** A single flat colour, used when a gradient can't be translated. */
export function solidSvg(hex: string, width: number, height: number): string {
  const safe = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#0a0616';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<rect width="${width}" height="${height}" fill="${safe}"/></svg>`
  );
}
