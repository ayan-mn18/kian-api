/**
 * The overlay, as an SVG document.
 *
 * This module is pure: geometry and markup in, string out. No I/O, no Supabase,
 * no sharp — which means the layout can be reasoned about (and eventually
 * snapshot-tested) without standing anything up. The compositor in
 * wallpaper.render.ts is what turns this into pixels.
 *
 * Everything scales off `s = height / 1080`, so the same card reads identically
 * on a 1080p laptop and a 5K display instead of shrinking into a corner.
 */

export type OverlayTheme =
  | 'minimal'
  | 'apple-glass'
  | 'sticky-notes'
  | 'terminal'
  | 'notion'
  | 'retro-pixel'
  | 'dark'
  | 'light';

export type OverlayPosition =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'center';

export interface RenderTask {
  title: string;
  completed: boolean;
}

export interface OverlayInput {
  width: number;
  height: number;
  theme: OverlayTheme;
  position: OverlayPosition;
  /** Already sliced to maxTasks by the caller. */
  tasks: RenderTask[];
  totalCount: number;
  doneCount: number;
  showProgress: boolean;
  showDate: boolean;
  showQuote: boolean;
  now: Date;
  timeZone: string;
}

export interface OverlayResult {
  svg: string;
  /** Where the card landed, so the compositor can frost the pixels underneath. */
  rect: { x: number; y: number; width: number; height: number };
  /** True when the theme wants a real blurred backdrop rather than flat fill. */
  frosted: boolean;
}

interface ThemeSpec {
  font: string;
  /** Monospace metrics are wider; used for both truncation and checkbox style. */
  mono: boolean;
  panelFill: string;
  panelStroke: string;
  panelStrokeWidth: number;
  radius: number;
  text: string;
  textDim: string;
  /**
   * Colour for the date, counter and quote. Usually the same as textDim, but
   * sticky-notes draws its rows on yellow paper while the header sits directly
   * on the wallpaper — one colour cannot serve both.
   */
  metaText: string;
  textDone: string;
  accent: string;
  boxStroke: string;
  boxFill: string;
  trackFill: string;
  /** Brackets instead of a drawn box — terminal and retro read better that way. */
  bracketBoxes: boolean;
  frosted: boolean;
  /** Dark text on light panels needs a different drop shadow than the reverse. */
  shadow: 'dark' | 'light' | 'none';
  weight: number;
}

const SANS = 'Helvetica Neue, Helvetica, Arial, Liberation Sans, sans-serif';
const MONO = 'SF Mono, Menlo, DejaVu Sans Mono, Liberation Mono, monospace';

const THEMES: Record<OverlayTheme, ThemeSpec> = {
  minimal: {
    font: SANS,
    mono: false,
    panelFill: 'none',
    panelStroke: 'none',
    panelStrokeWidth: 0,
    radius: 0,
    text: '#ffffff',
    textDim: 'rgba(255,255,255,0.6)',
    metaText: 'rgba(255,255,255,0.6)',
    textDone: 'rgba(255,255,255,0.38)',
    accent: '#ffffff',
    boxStroke: 'rgba(255,255,255,0.55)',
    boxFill: 'none',
    trackFill: 'rgba(255,255,255,0.2)',
    bracketBoxes: false,
    frosted: false,
    shadow: 'dark',
    weight: 400,
  },
  'apple-glass': {
    font: SANS,
    mono: false,
    panelFill: 'rgba(255,255,255,0.16)',
    panelStroke: 'rgba(255,255,255,0.32)',
    panelStrokeWidth: 1.2,
    radius: 26,
    text: '#ffffff',
    textDim: 'rgba(255,255,255,0.68)',
    metaText: 'rgba(255,255,255,0.68)',
    textDone: 'rgba(255,255,255,0.42)',
    accent: '#ffffff',
    boxStroke: 'rgba(255,255,255,0.6)',
    boxFill: 'rgba(255,255,255,0.12)',
    trackFill: 'rgba(255,255,255,0.22)',
    bracketBoxes: false,
    frosted: true,
    shadow: 'dark',
    weight: 400,
  },
  'sticky-notes': {
    font: SANS,
    mono: false,
    panelFill: 'none',
    panelStroke: 'none',
    panelStrokeWidth: 0,
    radius: 4,
    text: '#2b2417',
    textDim: 'rgba(43,36,23,0.6)',
    metaText: 'rgba(255,255,255,0.78)',
    textDone: 'rgba(43,36,23,0.4)',
    accent: '#c2410c',
    boxStroke: 'rgba(43,36,23,0.45)',
    boxFill: 'none',
    trackFill: 'rgba(43,36,23,0.15)',
    bracketBoxes: false,
    frosted: false,
    shadow: 'dark',
    weight: 400,
  },
  terminal: {
    font: MONO,
    mono: true,
    panelFill: 'rgba(0,0,0,0.78)',
    panelStroke: 'rgba(52,211,153,0.32)',
    panelStrokeWidth: 1,
    radius: 6,
    text: '#34d399',
    textDim: 'rgba(52,211,153,0.62)',
    metaText: 'rgba(52,211,153,0.62)',
    textDone: 'rgba(52,211,153,0.35)',
    accent: '#34d399',
    boxStroke: '#34d399',
    boxFill: 'none',
    trackFill: 'rgba(52,211,153,0.18)',
    bracketBoxes: true,
    frosted: false,
    shadow: 'none',
    weight: 400,
  },
  notion: {
    font: SANS,
    mono: false,
    panelFill: 'rgba(255,255,255,0.96)',
    panelStroke: 'rgba(0,0,0,0.08)',
    panelStrokeWidth: 1,
    radius: 10,
    text: '#37352f',
    textDim: 'rgba(55,53,47,0.55)',
    metaText: 'rgba(55,53,47,0.55)',
    textDone: 'rgba(55,53,47,0.35)',
    accent: '#37352f',
    boxStroke: 'rgba(55,53,47,0.35)',
    boxFill: 'none',
    trackFill: 'rgba(55,53,47,0.12)',
    bracketBoxes: false,
    frosted: false,
    shadow: 'light',
    weight: 400,
  },
  'retro-pixel': {
    font: MONO,
    mono: true,
    panelFill: '#12071f',
    panelStroke: '#e879f9',
    panelStrokeWidth: 3,
    radius: 0,
    text: '#f3e8ff',
    textDim: '#c9a4ff',
    metaText: '#c9a4ff',
    textDone: 'rgba(243,232,255,0.4)',
    accent: '#e879f9',
    boxStroke: '#e879f9',
    boxFill: 'none',
    trackFill: 'rgba(232,121,249,0.25)',
    bracketBoxes: true,
    frosted: false,
    shadow: 'none',
    weight: 700,
  },
  dark: {
    font: SANS,
    mono: false,
    panelFill: 'rgba(10,6,22,0.82)',
    panelStroke: 'rgba(168,85,247,0.3)',
    panelStrokeWidth: 1,
    radius: 18,
    text: '#f3e8ff',
    textDim: 'rgba(182,168,212,0.85)',
    metaText: 'rgba(182,168,212,0.85)',
    textDone: 'rgba(182,168,212,0.45)',
    accent: '#e879f9',
    boxStroke: 'rgba(201,164,255,0.5)',
    boxFill: 'none',
    trackFill: 'rgba(255,255,255,0.12)',
    bracketBoxes: false,
    frosted: false,
    shadow: 'dark',
    weight: 400,
  },
  light: {
    font: SANS,
    mono: false,
    panelFill: 'rgba(252,250,255,0.93)',
    panelStroke: 'rgba(109,40,217,0.18)',
    panelStrokeWidth: 1,
    radius: 18,
    text: '#1c1030',
    textDim: 'rgba(28,16,48,0.58)',
    metaText: 'rgba(28,16,48,0.58)',
    textDone: 'rgba(28,16,48,0.36)',
    accent: '#8b3ff0',
    boxStroke: 'rgba(28,16,48,0.32)',
    boxFill: 'none',
    trackFill: 'rgba(28,16,48,0.12)',
    bracketBoxes: false,
    frosted: false,
    shadow: 'light',
    weight: 400,
  },
};

/** Rotated through by day so a wallpaper that sits for a week isn't identical. */
const QUOTES = [
  'Make it visible, then it’s real.',
  'The list is the plan.',
  'Small steps, still steps.',
  'Finish one thing first.',
  'Attention is the whole game.',
  'Done beats perfect.',
  'Start where you are.',
];

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Rough text measurement.
 *
 * librsvg does the real shaping at rasterize time and there's no way to ask it
 * for an advance width beforehand, so titles are truncated on an average
 * per-character ratio. Erring narrow is deliberate: a title clipped one
 * character early looks intentional, one that overflows the card does not.
 */
function truncate(value: string, maxWidth: number, fontSize: number, mono: boolean): string {
  const perChar = fontSize * (mono ? 0.6 : 0.52);
  const maxChars = Math.floor(maxWidth / perChar);
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatDate(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      timeZone,
    }).format(now);
  } catch {
    // An unknown IANA zone shouldn't take the whole render down with it.
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      timeZone: 'UTC',
    }).format(now);
  }
}

function dayIndex(now: Date, timeZone: string): number {
  try {
    const iso = new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
    return Math.abs(Date.parse(iso) / 86_400_000) | 0;
  } catch {
    return Math.abs(now.getTime() / 86_400_000) | 0;
  }
}

/** Card origin for the requested corner, inset by a margin that scales with the display. */
function place(
  position: OverlayPosition,
  canvas: { width: number; height: number },
  card: { width: number; height: number },
  margin: number,
): { x: number; y: number } {
  const right = canvas.width - card.width - margin;
  const bottom = canvas.height - card.height - margin;

  switch (position) {
    case 'top-left':
      return { x: margin, y: margin };
    case 'top-right':
      return { x: right, y: margin };
    case 'bottom-left':
      return { x: margin, y: bottom };
    case 'bottom-right':
      return { x: right, y: bottom };
    case 'center':
      return {
        x: Math.round((canvas.width - card.width) / 2),
        y: Math.round((canvas.height - card.height) / 2),
      };
  }
}

export function buildOverlay(input: OverlayInput): OverlayResult {
  const spec = THEMES[input.theme] ?? THEMES.minimal;
  const sticky = input.theme === 'sticky-notes';

  // Design scale. Every dimension below is authored against a 1080p canvas.
  const s = input.height / 1080;
  const px = (n: number) => Math.round(n * s);

  const padX = px(26);
  const padY = px(22);
  const rowH = sticky ? px(46) : px(31);
  const rowGap = sticky ? px(9) : 0;
  const titleSize = px(16);
  const metaSize = px(11.5);
  const quoteSize = px(12);
  const boxSize = px(15);
  const barH = px(4);
  const margin = px(58);

  // Card width tracks display height so the proportions hold on ultrawides,
  // then gets clamped so it can never eat a narrow (or portrait) wallpaper.
  const cardW = Math.round(
    Math.min(Math.max(px(470), input.width * 0.2), input.width * 0.42),
  );
  const innerW = cardW - padX * 2;

  const hasHeader = input.showDate || input.showProgress;
  const rows = input.tasks.length > 0 ? input.tasks.length : 1;

  // Sticky notes are rotated, so their corners reach past the row box. Extra
  // clearance above and below keeps them off the header and the quote.
  const tilted = sticky ? px(10) : 0;
  const afterProgress = px(16) + tilted;
  const beforeQuote = px(14) + tilted;

  let cardH = padY * 2;
  if (hasHeader) cardH += px(15) + px(14);
  if (input.showProgress) cardH += barH + afterProgress;
  cardH += rows * rowH + Math.max(0, rows - 1) * rowGap;
  if (input.showQuote) cardH += beforeQuote + quoteSize + px(6);

  const { x, y } = place(input.position, input, { width: cardW, height: cardH }, margin);

  const parts: string[] = [];
  const defs: string[] = [];

  // A drop shadow is what keeps light text legible over a pale wallpaper (and
  // vice versa). Minimal leans on it entirely, having no panel to sit on.
  if (spec.shadow !== 'none') {
    const dark = spec.shadow === 'dark';
    defs.push(
      `<filter id="kianShadow" x="-30%" y="-30%" width="160%" height="160%">` +
        `<feDropShadow dx="0" dy="${px(1.5)}" stdDeviation="${px(dark ? 3 : 2)}" ` +
        `flood-color="${dark ? '#000000' : '#1c1030'}" flood-opacity="${dark ? 0.55 : 0.22}"/>` +
        `</filter>`,
    );
  }

  const shadowAttr = spec.shadow !== 'none' ? ' filter="url(#kianShadow)"' : '';

  // ------------------------------------------------------------------ panel
  if (spec.panelFill !== 'none' || spec.panelStroke !== 'none') {
    parts.push(
      `<rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="${px(spec.radius)}" ` +
        `fill="${spec.panelFill}" stroke="${spec.panelStroke}" ` +
        `stroke-width="${spec.panelStrokeWidth * s}"${spec.frosted ? '' : shadowAttr}/>`,
    );
  }

  let cursorY = y + padY;

  // ----------------------------------------------------------------- header
  if (hasHeader) {
    const baseline = cursorY + px(12);

    if (input.showDate) {
      parts.push(
        `<text x="${x + padX}" y="${baseline}" font-family="${spec.font}" ` +
          `font-size="${metaSize}" font-weight="${spec.weight === 700 ? 700 : 500}" ` +
          `letter-spacing="${px(1.1)}" fill="${spec.metaText}"${shadowAttr}>` +
          escapeXml(formatDate(input.now, input.timeZone).toUpperCase()) +
          `</text>`,
      );
    }

    if (input.showProgress) {
      parts.push(
        `<text x="${x + cardW - padX}" y="${baseline}" text-anchor="end" ` +
          `font-family="${spec.font}" font-size="${metaSize}" fill="${spec.metaText}"${shadowAttr}>` +
          `${input.doneCount}/${input.totalCount}</text>`,
      );
    }

    cursorY += px(15) + px(14);
  }

  // --------------------------------------------------------------- progress
  if (input.showProgress) {
    const pct = input.totalCount > 0 ? input.doneCount / input.totalCount : 0;
    const filled = Math.round(innerW * pct);
    const r = spec.radius === 0 ? 0 : barH / 2;

    parts.push(
      `<rect x="${x + padX}" y="${cursorY}" width="${innerW}" height="${barH}" rx="${r}" ` +
        `fill="${spec.trackFill}"/>`,
    );
    if (filled > 0) {
      parts.push(
        `<rect x="${x + padX}" y="${cursorY}" width="${filled}" height="${barH}" rx="${r}" ` +
          `fill="${spec.accent}"/>`,
      );
    }

    cursorY += barH + afterProgress;
  }

  // ------------------------------------------------------------------ tasks
  if (input.tasks.length === 0) {
    parts.push(
      `<text x="${x + padX}" y="${cursorY + titleSize}" font-family="${spec.font}" ` +
        `font-size="${titleSize}" fill="${spec.textDone}"${shadowAttr}>` +
        `Nothing on today</text>`,
    );
  }

  input.tasks.forEach((task, i) => {
    const rowY = cursorY + i * (rowH + rowGap);
    const textY = rowY + rowH / 2 + titleSize * 0.35;

    // Sticky notes get their own tilted card per task rather than a shared panel.
    if (sticky) {
      const tilt = (i % 2 === 0 ? -1 : 1) * (1.1 + (i % 3) * 0.5);
      const noteFill = task.completed ? '#e8dcb0' : '#f6e58d';
      parts.push(
        `<g transform="rotate(${tilt} ${x + cardW / 2} ${rowY + rowH / 2})">` +
          `<rect x="${x + padX * 0.5}" y="${rowY}" width="${cardW - padX}" height="${rowH}" ` +
          `rx="${px(3)}" fill="${noteFill}" ` +
          `stroke="rgba(43,36,23,0.14)" stroke-width="${s}"/>` +
          `<text x="${x + padX * 1.2}" y="${textY}" font-family="${spec.font}" ` +
          `font-size="${titleSize}" fill="${task.completed ? spec.textDone : spec.text}" ` +
          `${task.completed ? `text-decoration="line-through"` : ''}>` +
          escapeXml(truncate(task.title, cardW - padX * 2.6, titleSize, spec.mono)) +
          `</text></g>`,
      );
      return;
    }

    const boxX = x + padX;
    const boxY = rowY + (rowH - boxSize) / 2;
    const labelX = boxX + boxSize + px(11);

    if (spec.bracketBoxes) {
      // "[x]" / "[ ]" — drawn as text so it shares the monospace grid.
      parts.push(
        `<text x="${boxX}" y="${textY}" font-family="${spec.font}" font-size="${titleSize}" ` +
          `font-weight="${spec.weight}" fill="${task.completed ? spec.accent : spec.textDim}">` +
          (task.completed ? '[x]' : '[ ]') +
          `</text>`,
      );
    } else {
      parts.push(
        `<rect x="${boxX}" y="${boxY}" width="${boxSize}" height="${boxSize}" ` +
          `rx="${spec.radius === 0 ? 0 : px(4)}" ` +
          `fill="${task.completed ? spec.accent : spec.boxFill}" ` +
          `stroke="${task.completed ? spec.accent : spec.boxStroke}" ` +
          `stroke-width="${1.4 * s}"${shadowAttr}/>`,
      );
      if (task.completed) {
        const tick =
          `M ${boxX + boxSize * 0.24} ${boxY + boxSize * 0.53} ` +
          `L ${boxX + boxSize * 0.43} ${boxY + boxSize * 0.72} ` +
          `L ${boxX + boxSize * 0.78} ${boxY + boxSize * 0.29}`;
        // Punch the tick out of the filled box in the panel colour behind it.
        const tickColor =
          input.theme === 'notion' || input.theme === 'light' ? '#ffffff' : '#0a0616';
        parts.push(
          `<path d="${tick}" fill="none" stroke="${tickColor}" stroke-width="${2.1 * s}" ` +
            `stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    }

    const bracketOffset = spec.bracketBoxes ? titleSize * 2.2 : 0;
    const textX = spec.bracketBoxes ? boxX + bracketOffset : labelX;
    const available = cardW - padX * 2 - (spec.bracketBoxes ? bracketOffset : boxSize + px(11));
    const title = truncate(task.title, available, titleSize, spec.mono);

    parts.push(
      `<text x="${textX}" y="${textY}" font-family="${spec.font}" font-size="${titleSize}" ` +
        `font-weight="${spec.weight}" fill="${task.completed ? spec.textDone : spec.text}"` +
        `${task.completed ? ` text-decoration="line-through"` : ''}${shadowAttr}>` +
        escapeXml(title) +
        `</text>`,
    );
  });

  cursorY += rows * rowH + Math.max(0, rows - 1) * rowGap;

  // ------------------------------------------------------------------ quote
  if (input.showQuote) {
    const lineY = cursorY + px(9) + tilted;
    parts.push(
      `<line x1="${x + padX}" y1="${lineY}" x2="${x + cardW - padX}" y2="${lineY}" ` +
        `stroke="${spec.trackFill}" stroke-width="${s}"/>`,
    );
    const quote = QUOTES[dayIndex(input.now, input.timeZone) % QUOTES.length] ?? QUOTES[0]!;
    parts.push(
      `<text x="${x + padX}" y="${lineY + px(6) + quoteSize}" font-family="${spec.font}" ` +
        `font-size="${quoteSize}" font-style="italic" fill="${spec.metaText}"${shadowAttr}>` +
        escapeXml(truncate(quote, innerW, quoteSize, spec.mono)) +
        `</text>`,
    );
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${input.width}" height="${input.height}" ` +
    `viewBox="0 0 ${input.width} ${input.height}">` +
    (defs.length > 0 ? `<defs>${defs.join('')}</defs>` : '') +
    parts.join('') +
    `</svg>`;

  return {
    svg,
    rect: { x, y, width: cardW, height: cardH },
    frosted: spec.frosted,
  };
}
