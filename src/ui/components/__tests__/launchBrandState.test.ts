import { describe, expect, it } from 'vitest';
import {
  advanceLaunchFrame,
  getLaunchBrandHeight,
  getLaunchBrandSpace,
  getLaunchFrame,
  getLaunchLayout,
  getLaunchPlacement,
  isLaunchSettled,
  LAUNCH_BRAND_LOCK_MS,
  LAUNCH_BRAND_MORPH_DURATION_MS,
  phase,
  sampleGlyph,
} from '../launchBrandState';

describe('launch playback', () => {
  it('plays once after decode and ignores late poster callbacks', () => {
    const ready = advanceLaunchFrame('poster', 'loaded');
    expect(ready).toBe('animation');
    expect(advanceLaunchFrame(ready, 'timeout')).toBe('animation');
    const finished = advanceLaunchFrame(ready, 'finished');
    expect(finished).toBe('mark');
    expect(advanceLaunchFrame(finished, 'loaded')).toBe('mark');
  });

  it('keeps first launch gated when storage is ready before the artwork or during the reading hold', () => {
    const poster = getLaunchFrame('onboarding', 'poster', false);
    expect(isLaunchSettled(poster)).toBe(false);
    const playing = getLaunchFrame('onboarding', advanceLaunchFrame(poster, 'loaded'), false);
    expect(playing).toBe('animation');
    expect(isLaunchSettled(playing)).toBe(false);
    expect(getLaunchPlacement('onboarding', false)).toBe('glide');
    expect(isLaunchSettled(advanceLaunchFrame(playing, 'finished'))).toBe(true);
  });

  it('does not replay a settled intro or block on artwork failures', () => {
    for (const frame of ['mark', 'icon', 'text'] as const) {
      expect(isLaunchSettled(getLaunchFrame('onboarding', frame, false))).toBe(true);
    }
    expect(isLaunchSettled(getLaunchFrame('onboarding', 'animation', true))).toBe(true);
  });

  it('stops motion on errors and keeps the logo still on retry', () => {
    expect(getLaunchFrame('error', 'animation', false)).toBe('mark');
    expect(getLaunchPlacement('error', false)).toBe('header');
    expect(getLaunchFrame('retry', 'animation', false)).toBe('mark');
    expect(getLaunchPlacement('retry', false)).toBe('center');
  });

  it('respects reduced motion during launch and handoff', () => {
    expect(getLaunchFrame('launch', 'poster', true)).toBe('mark');
    expect(getLaunchFrame('launch', 'animation', true)).toBe('mark');
    expect(getLaunchPlacement('onboarding', true)).toBe('header');
  });

  it('falls back on stalled or broken artwork without letting stale callbacks undo recovery', () => {
    const fallback = advanceLaunchFrame('poster', 'timeout');
    expect(fallback).toBe('icon');
    expect(advanceLaunchFrame(fallback, 'loaded')).toBe('icon');
    expect(advanceLaunchFrame('animation', 'artFailed')).toBe('icon');
    expect(advanceLaunchFrame(fallback, 'finished')).toBe('icon');
    const text = advanceLaunchFrame(fallback, 'iconFailed');
    expect(text).toBe('text');
    expect(advanceLaunchFrame(text, 'artFailed')).toBe('text');
    expect(getLaunchFrame('onboarding', text, true)).toBe('text');
  });
});

describe('getLaunchBrandHeight', () => {
  it('keeps the welcome controls clear of the logo on short and tall screens', () => {
    for (const height of [320, 390, 568, 844, 1200]) {
      expect(getLaunchBrandSpace(height)).toBeGreaterThanOrEqual(getLaunchBrandHeight(height));
      expect(height - getLaunchBrandSpace(height)).toBeGreaterThan(220);
    }
  });
  it('scales proportionally on shorter viewports and caps at 164pt on tall viewports', () => {
    expect(getLaunchBrandHeight(400)).toBeCloseTo(104);
    expect(getLaunchBrandHeight(844)).toBe(164);
    expect(getLaunchBrandHeight(0)).toBe(0);
    expect(getLaunchBrandHeight(-100)).toBe(0);
    expect(getLaunchBrandHeight(Number.NaN)).toBe(0);
  });
});

describe('launch animation timing', () => {
  it('holds each pose before and after its part of the animation', () => {
    expect(phase(0, 100, 300)).toBe(0);
    expect(phase(200, 100, 300)).toBe(0.5);
    expect(phase(400, 100, 300)).toBe(1);
  });
});

describe('launch artwork', () => {
  it.each([[336, 164], [225, 104], [240, 60], [0, 0]])('fits the opening and lands on the icon at %i × %i', (width, height) => {
    const { glyphs, wordWidth } = getLaunchLayout(width, height);
    expect(wordWidth).toBeLessThanOrEqual(width);
    for (const glyph of Object.values(glyphs)) {
      const start = sampleGlyph(glyph, 0);
      expect(start.x).toBeCloseTo(glyph.startX);
      expect(start.y).toBeCloseTo(0);
      expect(start.scale).toBeCloseTo(glyph.startScale);
      const end = sampleGlyph(glyph, LAUNCH_BRAND_MORPH_DURATION_MS);
      expect(end.x).toBeCloseTo(glyph.targetX);
      expect(end.y).toBeCloseTo(glyph.targetY);
      expect(end.scale).toBe(1);
      expect(end.rotateY).toBeCloseTo(0);
      expect(end.rotateZ).toBeCloseTo(glyph.id === 'C' ? 360 : 0);
    }
  });

  it('turns the C clockwise once and holds the finished pose for the lighting pass', () => {
    const { glyphs: { C } } = getLaunchLayout(336, 164);
    let previous = sampleGlyph(C, 480).rotateZ;
    for (let ms = 480; ms < LAUNCH_BRAND_LOCK_MS; ms += 5) {
      const angle = sampleGlyph(C, ms).rotateZ;
      expect(angle).toBeGreaterThanOrEqual(previous);
      previous = angle;
    }
    const locked = sampleGlyph(C, LAUNCH_BRAND_LOCK_MS);
    expect(locked.rotateZ).toBe(360);
    expect(locked).toEqual(sampleGlyph(C, LAUNCH_BRAND_MORPH_DURATION_MS));
  });

  it('aims the gap at the O throughout entry, before the second half-turn', () => {
    const { glyphs: { O, C } } = getLaunchLayout(336, 164);
    let entering = false;
    let threaded = false;
    for (let ms = 480; ms <= LAUNCH_BRAND_LOCK_MS; ms += 5) {
      const o = sampleGlyph(O, ms);
      const c = sampleGlyph(C, ms);
      // The rotated oval is widest when its long axis points sideways.
      const angle = c.rotateZ * Math.PI / 180;
      const radius = Math.hypot(C.width * Math.cos(angle), C.height * Math.sin(angle)) * c.scale / 2;
      const leftTip = c.x - radius;
      const oWidth = O.width * o.scale;
      if (leftTip > o.x + oWidth / 2) continue;
      // The inside edge of the right stroke is 56px from the center
      // of the 232px sprite. Leave a little clearance before rolling.
      if (leftTip < o.x + oWidth * 0.2) {
        threaded = true;
        break;
      }
      entering = true;
      expect(c.y).toBeCloseTo(o.y);
      expect(Math.abs(c.rotateZ - 180)).toBeLessThan(15);
    }
    expect(entering).toBe(true);
    expect(threaded).toBe(true);
  });

  it('keeps all three initials readable on the same baseline before they weave together', () => {
    const { glyphs } = getLaunchLayout(336, 164);
    const poses = [glyphs.O, glyphs.C, glyphs.T].map(g => {
      const pose = sampleGlyph(g, 480);
      expect(pose.y).toBeCloseTo(0);
      return { left: pose.x - g.width * pose.scale / 2, right: pose.x + g.width * pose.scale / 2 };
    });
    expect(poses[0]!.right).toBeLessThan(poses[1]!.left);
    expect(poses[1]!.right).toBeLessThan(poses[2]!.left);
  });
});
