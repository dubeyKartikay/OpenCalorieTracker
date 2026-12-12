export const LAUNCH_BRAND_START_DELAY_MS = 320;
export const LAUNCH_BRAND_LOCK_MS = 1210;
export const LAUNCH_BRAND_SWAP_MS = LAUNCH_BRAND_LOCK_MS + 60;
export const LAUNCH_BRAND_MORPH_DURATION_MS = LAUNCH_BRAND_LOCK_MS + 290;
export const LAUNCH_BRAND_MAX_WIDTH = 336;
export type LaunchGlyphId = 'O' | 'C' | 'T';
export type LaunchMode = 'launch' | 'onboarding' | 'error' | 'retry';
export type LaunchFrame = 'poster' | 'animation' | 'mark' | 'icon' | 'text';
type LaunchEvent = 'loaded' | 'timeout' | 'finished' | 'artFailed' | 'iconFailed';

// The image loader and the UI clock can finish in either order. A late
// callback must never replay the intro or replace a working fallback.
export function advanceLaunchFrame(frame: LaunchFrame, event: LaunchEvent): LaunchFrame {
  if (frame === 'text') return frame;
  if (frame === 'icon') return event === 'iconFailed' ? 'text' : frame;
  if (event === 'artFailed') return 'icon';
  if (frame === 'poster' && event === 'timeout') return 'icon';
  if (frame === 'poster' && event === 'loaded') return 'animation';
  if (frame === 'animation' && event === 'finished') return 'mark';
  return frame;
}

export function getLaunchFrame(mode: LaunchMode, frame: LaunchFrame, reducedMotion: boolean): LaunchFrame {
  if (frame !== 'poster' && frame !== 'animation') return frame;
  if (reducedMotion || mode === 'error' || mode === 'retry') return 'mark';
  return frame;
}

export function isLaunchSettled(frame: LaunchFrame) {
  return frame !== 'poster' && frame !== 'animation';
}

export function getLaunchPlacement(mode: LaunchMode, reducedMotion: boolean) {
  if (mode === 'launch' || mode === 'retry') return 'center';
  if (mode === 'onboarding' && !reducedMotion) return 'glide';
  return 'header';
}

// The top row is the complete opening artwork. The second row contains just
// the three Manrope SemiBold word endings at exactly the same baseline.
export const WORDMARK_WIDTH = 1032;
const WORDMARK_ROW_HEIGHT = 120;
const opening = {
  O: { center: 35.5, height: 78, angle: 11, suffixLeft: 69, suffixWidth: 182 },
  C: { center: 312.5, height: 78, angle: -6, suffixLeft: 345, suffixWidth: 271 },
  T: { center: 689.5, height: 77, angle: 0, suffixLeft: 727, suffixWidth: 303 },
};

// Bounding boxes of the restored glyph sprites on the 1024px adaptive icon.
const emblem = {
  O: { x: -86, y: 72, width: 348, height: 432 },
  C: { x: 86, y: 72, width: 348, height: 432 },
  T: { x: 0, y: -162, width: 284, height: 252 },
};

export function getLaunchBrandHeight(windowHeight: number): number {
  if (!Number.isFinite(windowHeight) || windowHeight <= 0) return 0;
  return Math.min(windowHeight * 0.26, 164);
}

/** Reserve room for the wordmark and controls below the logo on short screens. */
export function getLaunchBrandSpace(windowHeight: number): number {
  if (!Number.isFinite(windowHeight)) return 0;
  return getLaunchBrandHeight(windowHeight) + Math.max(0, (windowHeight - 390) * 0.4);
}

export function getLaunchLayout(width: number, height: number) {
  const imageSize = Math.max(0, Math.min(width, height * 1.32));
  const wordScale = Math.max(0, Math.min(0.286, width / WORDMARK_WIDTH, height / 360));
  function glyph(id: LaunchGlyphId, compactX: number, delay: number) {
    const first = opening[id];
    const last = emblem[id];
    const boxHeight = last.height * imageSize / 1024;
    return {
      id,
      imageSize,
      width: last.width * imageSize / 1024,
      height: boxHeight,
      startX: (first.center - WORDMARK_WIDTH / 2) * wordScale,
      startScale: boxHeight > 0 ? first.height * wordScale / boxHeight : 0,
      startAngle: first.angle,
      compactX: compactX * imageSize,
      compactScale: id === 'T' ? 0.67 : 0.40,
      targetX: last.x * imageSize / 1024,
      targetY: last.y * imageSize / 1024,
      lift: imageSize * 0.025,
      delay,
      suffixLeft: first.suffixLeft * wordScale,
      suffixWidth: first.suffixWidth * wordScale,
    };
  }
  return {
    imageSize,
    wordWidth: WORDMARK_WIDTH * wordScale,
    rowHeight: WORDMARK_ROW_HEIGHT * wordScale,
    glyphs: {
      O: glyph('O', -0.173, 0),
      C: glyph('C', -0.013, 14),
      T: glyph('T', 0.165, 0),
    },
  };
}

export type LaunchLayout = ReturnType<typeof getLaunchLayout>;
export type GlyphLayout = LaunchLayout['glyphs'][LaunchGlyphId];

// A bounded cubic with zero velocity at both ends. All layers read the same
// millisecond clock, including both passes of the O.
export function phase(time: number, start: number, end: number) {
  'worklet';
  const t = Math.min(1, Math.max(0, (time - start) / (end - start)));
  return t * t * (3 - 2 * t);
}

export function sampleGlyph(g: GlyphLayout, time: number) {
  'worklet';
  const gather = phase(time, 85 + g.delay, 420 + g.delay);
  const compactX = g.startX + (g.compactX - g.startX) * gather;
  const compactScale = g.startScale + (g.compactScale - g.startScale) * gather;
  const lift = g.lift * Math.sin(Math.PI * gather);
  if (g.id === 'T') {
    // Clear the turning C first, then lower the stem into the joint.
    const rise = phase(time, 480, 740);
    const seat = phase(time, 790, LAUNCH_BRAND_LOCK_MS);
    return {
      x: compactX * (1 - phase(time, 530, 998)),
      y: g.targetY * (1.32 * rise - 0.32 * seat) - lift,
      scale: compactScale + (1 - compactScale) * phase(time, 540, 1130),
      rotateZ: -9 * Math.sin(Math.PI * phase(time, 480, 1020)),
      rotateY: 0,
    };
  }

  // Ease through the half-turn slowly. While the gap faces left the two
  // ends of the C straddle the right stroke of the O. Only then roll home.
  const approach = phase(time, 492, 779);
  const insert = phase(time, 710, 944);
  const roll = phase(time, 874, 1190);
  const settle = phase(time, 1030, LAUNCH_BRAND_LOCK_MS);
  const grow = phase(time, 514, 1190);
  const scale = compactScale + (1 - compactScale) * grow;
  const isC = g.id === 'C';
  const side = isC ? 1 : -1;
  const center = compactX - side * g.imageSize * 0.08;
  // Keep room for the long axis of the C at 90 degrees. During the
  // second half turn, keep its outer edge inside the opening of the O.
  const spread = g.imageSize * (0.20 - 0.1275 * insert) * (0.4 + 0.6 * grow);
  return {
    x: center * (1 - phase(time, 490, 885)) + side * spread * (1 - settle) + g.targetX * settle,
    y: g.targetY * phase(time, 510, 941) - lift,
    scale: isC ? scale * (1 - 0.065 * Math.sin(Math.PI * roll)) : scale,
    rotateZ: isC
      ? g.startAngle * (1 - approach) + 172 * approach + 16 * insert + 172 * roll
      : g.startAngle * (1 - approach),
    rotateY: isC ? 0 : -24 * Math.sin(Math.PI * phase(time, 550, 991)),
  };
}
