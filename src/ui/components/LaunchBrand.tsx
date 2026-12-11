import { useCallback, useEffect, useMemo, useReducer, useState } from 'react';
import { AccessibilityInfo, Image, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Animated, {
  cancelAnimation, Easing, interpolate, useAnimatedStyle, useReducedMotion,
  useSharedValue, withDelay, withTiming, type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Defs, Ellipse, RadialGradient, Stop } from 'react-native-svg';
import { colors, fontFace, SCREEN_GUTTER } from '../tokens';
import {
  advanceLaunchFrame, getLaunchBrandHeight, getLaunchFrame, getLaunchLayout, getLaunchPlacement,
  LAUNCH_BRAND_LOCK_MS, LAUNCH_BRAND_MAX_WIDTH, LAUNCH_BRAND_MORPH_DURATION_MS,
  LAUNCH_BRAND_START_DELAY_MS, LAUNCH_BRAND_SWAP_MS, phase, sampleGlyph, WORDMARK_WIDTH,
  type GlyphLayout, type LaunchLayout, type LaunchMode,
} from './launchBrandState';

const ARTWORK = require('../../../assets/brand/launch-artwork.png');
const MARK = require('../../../assets/adaptive-icon.png');
const POSTER_TIMEOUT_MS = 1200;
const atlasHeight = 608;
const cells = {
  O: { x: 2, y: 244, width: 232, height: 288 },
  C: { x: 238, y: 244, width: 232, height: 288 },
  T: { x: 474, y: 244, width: 189, height: 168 },
  lowerO: { x: 2, y: 388, width: 232, height: 144 },
  mark: { x: 672, y: 244, width: 320, height: 360 },
};
const letters = ['O', 'C', 'T'] as const;
// The upper tip of the turning C passes over the O, the lower tip under it.
const paintOrder = ['T', 'O', 'C', 'lowerO'] as const;
type Sprite = (typeof paintOrder)[number];

function AtlasCell({ cell, scaleX, scaleY = scaleX, onError }: {
  cell: typeof cells.mark; scaleX: number; scaleY?: number; onError?: () => void;
}) {
  return (
    <View style={{ overflow: 'hidden', width: cell.width * scaleX, height: cell.height * scaleY }}>
      <Image source={ARTWORK} accessible={false} fadeDuration={0} resizeMode="stretch" onError={onError} style={{
        position: 'absolute', left: -cell.x * scaleX, top: -cell.y * scaleY,
        width: WORDMARK_WIDTH * scaleX, height: atlasHeight * scaleY,
      }} />
    </View>
  );
}

function useSkipLaunchMotion() {
  const initial = useReducedMotion();
  const [skip, setSkip] = useState(initial);
  useEffect(() => {
    // Once suppressed, this launch must never replay. AccessibilityInfo
    // follows the system setting on native and prefers-reduced-motion on web.
    if (skip) return;
    let active = true;
    const suppress = (enabled: boolean) => {
      if (active && enabled) setSkip(true);
    };
    const listener = AccessibilityInfo.addEventListener('reduceMotionChanged', suppress);
    void AccessibilityInfo.isReduceMotionEnabled().then(suppress).catch(() => {});
    return () => {
      active = false;
      listener?.remove();
    };
  }, [skip]);
  return skip;
}

type GlyphProps = {
  glyph: GlyphLayout;
  clock: SharedValue<number>;
  onError: () => void;
};

function WordEnding({ glyph, layout, clock, onError }: GlyphProps & { layout: LaunchLayout }) {
  const { suffixLeft, suffixWidth } = glyph;
  const center = suffixLeft + suffixWidth / 2 - layout.wordWidth / 2;
  const frame = useAnimatedStyle(() => {
    const fade = phase(clock.value, glyph.delay, 177 + glyph.delay);
    return {
      opacity: 1 - fade,
      transform: [
        { translateX: center },
        { translateY: layout.rowHeight * 0.31 * fade },
        { scale: 1 - 0.06 * fade },
      ],
    };
  });
  return (
    <Animated.View style={[styles.clip, { width: suffixWidth, height: layout.rowHeight }, frame]}>
      <Image source={ARTWORK} accessible={false} fadeDuration={0} resizeMode="stretch" onError={onError} style={{
        position: 'absolute', left: -suffixLeft, top: -layout.rowHeight,
        width: layout.wordWidth, height: atlasHeight * layout.wordWidth / WORDMARK_WIDTH,
      }} />
    </Animated.View>
  );
}

function MovingGlyph({ sprite, glyph, clock, onError }: GlyphProps & { sprite: Sprite }) {
  const full = cells[glyph.id];
  const style = useAnimatedStyle(() => {
    const pose = sampleGlyph(glyph, clock.value);
    return {
      transform: [
        { perspective: 680 }, { translateX: pose.x }, { translateY: pose.y },
        { rotateZ: pose.rotateZ + 'deg' }, { rotateY: pose.rotateY + 'deg' }, { scale: pose.scale },
      ],
    };
  });
  return (
    <Animated.View renderToHardwareTextureAndroid style={[styles.layer, {
      width: glyph.width, height: glyph.height, justifyContent: sprite === 'lowerO' ? 'flex-end' : 'flex-start',
    }, style]}>
      <AtlasCell cell={cells[sprite]} scaleX={glyph.width / full.width} scaleY={glyph.height / full.height}
        onError={onError} />
    </Animated.View>
  );
}

function PoolOfLight({ size, clock, still }: { size: number; clock: SharedValue<number>; still: boolean }) {
  const lighting = useAnimatedStyle(() => ({
    opacity: still ? 1 : phase(clock.value, 165, 935),
  }));
  return (
    <Animated.View style={[styles.layer, lighting]}>
      <Svg width={size * 1.72} height={size} viewBox="0 0 300 174">
        <Defs>
          <RadialGradient id="launch-rose"><Stop stopColor={colors.danger} stopOpacity={0.075} />
            <Stop offset="1" stopColor={colors.danger} stopOpacity={0} /></RadialGradient>
          <RadialGradient id="launch-blue"><Stop stopColor={colors.ink} stopOpacity={0.085} />
            <Stop offset="1" stopColor={colors.ink} stopOpacity={0} /></RadialGradient>
          <RadialGradient id="launch-shadow"><Stop stopColor="#090a12" stopOpacity={0.56} />
            <Stop offset="1" stopColor="#090a12" stopOpacity={0} /></RadialGradient>
        </Defs>
        <Ellipse cx="129" cy="86" rx="113" ry="76" fill="url(#launch-rose)" />
        <Ellipse cx="172" cy="79" rx="106" ry="75" fill="url(#launch-blue)" />
        <Ellipse cx="150" cy="141" rx="42" ry="4" fill="url(#launch-shadow)" />
      </Svg>
    </Animated.View>
  );
}

// Highlight positions follow the raised edges of the finished 320 × 360 mark.
const reflections = {
  joint: { start: 1100, end: 1270, x: [144, 150, 154, 158, 160, 165], y: [165, 159, 153, 147, 140, 133] },
  O: { start: 1170, end: 1420, x: [43, 59, 86, 119, 147, 160], y: [227, 269, 298, 306, 286, 253] },
  C: { start: LAUNCH_BRAND_LOCK_MS, end: LAUNCH_BRAND_MORPH_DURATION_MS, x: [141, 153, 174, 201, 231, 257], y: [230, 181, 151, 134, 131, 145] },
};

function BevelReflection({ letter, size, clock }: {
  letter: keyof typeof reflections; size: number; clock: SharedValue<number>;
}) {
  const track = reflections[letter];
  const style = useAnimatedStyle(() => {
    const progress = phase(clock.value, track.start, track.end);
    const steps = [0, 0.2, 0.4, 0.6, 0.8, 1];
    const brightness = Math.sin(Math.PI * progress);
    return {
      opacity: brightness,
      transform: [
        { translateX: (interpolate(progress, steps, track.x) - 160) * size / 640 },
        { translateY: (interpolate(progress, steps, track.y) - 180) * size / 640 },
        { scale: 0.5 + brightness * 0.5 },
      ],
    };
  });
  const id = 'launch-glint-' + letter;
  return (
    <Animated.View renderToHardwareTextureAndroid style={[styles.layer, style]}>
      <Svg width={size * 0.18} height={size * 0.18} viewBox="0 0 100 100">
        <Defs>
          <RadialGradient id={id}>
            <Stop stopColor="white" />
            <Stop offset={0.07} stopColor="white" stopOpacity={0.82} />
            <Stop offset={0.28} stopColor="white" stopOpacity={0.20} />
            <Stop offset={1} stopColor="white" stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Ellipse cx="50" cy="50" rx="47" ry="47" fill={'url(#' + id + ')'} />
        <Ellipse cx="50" cy="50" rx="42" ry="4" fill={'url(#' + id + ')'} />
      </Svg>
    </Animated.View>
  );
}

function useLaunchPlayback(mode: LaunchMode) {
  const loading = mode === 'launch' || mode === 'retry';
  const skip = useSkipLaunchMotion();
  const [artwork, dispatch] = useReducer(advanceLaunchFrame, mode === 'launch' ? 'poster' : 'mark');
  const frame = getLaunchFrame(mode, artwork, skip);
  const clock = useSharedValue(0);
  const placement = useSharedValue(loading ? 1 : 0);
  const finish = useCallback(() => dispatch('finished'), []);

  // A missing image callback must not leave an empty splash. This timer
  // affects artwork only and is discarded as soon as startup hands off.
  useEffect(() => {
    if (frame !== 'poster') return;
    const timeout = setTimeout(() => dispatch('timeout'), POSTER_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [frame]);

  // Run the reading hold on the UI thread. Startup can occupy the JS thread
  // for most of the time the splash is visible.
  useEffect(() => {
    if (frame !== 'animation') return;
    clock.set(withDelay(LAUNCH_BRAND_START_DELAY_MS, withTiming(
      LAUNCH_BRAND_MORPH_DURATION_MS,
      { duration: LAUNCH_BRAND_MORPH_DURATION_MS, easing: Easing.linear },
      completed => { if (completed) scheduleOnRN(finish); },
    )));
    return () => cancelAnimation(clock);
  }, [clock, finish, frame]);

  useEffect(() => {
    // Read the clock on the UI thread so a handoff during the reading
    // hold cancels playback before the first animated frame.
    scheduleOnUI(() => {
      'worklet';
      const target = getLaunchPlacement(mode, skip, clock.get());
      if (target === 'glide') {
        if (placement.get() === 1) {
          placement.set(withTiming(0, { duration: 280, easing: Easing.out(Easing.cubic) }));
        }
        return;
      }
      placement.set(target === 'center' ? 1 : 0);
      if (target === 'header' && frame === 'animation') {
        clock.set(LAUNCH_BRAND_MORPH_DURATION_MS);
        scheduleOnRN(finish);
      }
    });
  }, [clock, finish, frame, mode, placement, skip]);

  return { clock, placement, loading, frame, dispatch };
}

export function LaunchBrand({ mode }: { mode: LaunchMode }) {
  const { top, bottom } = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { clock, placement, loading, frame, dispatch } = useLaunchPlayback(mode);
  const onArtError = useCallback(() => dispatch('artFailed'), [dispatch]);
  const animating = frame === 'animation';
  const still = !animating && frame !== 'poster';
  const stageHeight = getLaunchBrandHeight(height);
  const stageWidth = Math.min(LAUNCH_BRAND_MAX_WIDTH, Math.max(0, width - 2 * SCREEN_GUTTER));
  const layout = useMemo(() => getLaunchLayout(stageWidth, stageHeight), [stageWidth, stageHeight]);

  const travel = Math.max(0, (height - top - bottom) * 0.47 - stageHeight / 2);
  const position = useAnimatedStyle(() => ({ transform: [{ translateY: placement.value * travel }] }));
  const lock = useAnimatedStyle(() => ({
    opacity: still ? 1 : phase(clock.value, LAUNCH_BRAND_LOCK_MS, LAUNCH_BRAND_SWAP_MS),
  }));
  const assembledLayers = useAnimatedStyle(() => ({
    opacity: clock.value > 0 && clock.value < LAUNCH_BRAND_SWAP_MS ? 1 : 0,
  }));
  const openingFrame = useAnimatedStyle(() => ({ opacity: clock.value > 0 ? 0 : 1 }));
  const status = useAnimatedStyle(() => {
    const reveal = still ? 1 : phase(clock.value, LAUNCH_BRAND_LOCK_MS, LAUNCH_BRAND_MORPH_DURATION_MS);
    return { opacity: reveal, transform: [{ translateY: (1 - reveal) * 5 }] };
  });

  return (
    <Animated.View pointerEvents="none" style={[styles.overlay, { top, height: stageHeight }, position]}>
      <View accessible accessibilityRole="image" accessibilityLabel="Open Calorie Tracker" style={styles.stage}>
        <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.stage}>
          {loading && frame !== 'poster' && <PoolOfLight size={layout.imageSize} clock={clock} still={still} />}
          {animating && (
            <Animated.View style={[styles.stage, styles.layer, assembledLayers]}>
              {letters.map(id => (
                <WordEnding key={id} glyph={layout.glyphs[id]} layout={layout} clock={clock} onError={onArtError} />
              ))}
              {paintOrder.map(sprite => (
                <MovingGlyph key={sprite} sprite={sprite} glyph={layout.glyphs[sprite === 'lowerO' ? 'O' : sprite]}
                  clock={clock} onError={onArtError} />
              ))}
            </Animated.View>
          )}
          {(animating || frame === 'mark') && (
            <Animated.View style={[styles.layer, lock]}>
              <AtlasCell cell={cells.mark} scaleX={layout.imageSize / 640} onError={onArtError} />
            </Animated.View>
          )}
          {animating && (
            <>
              <BevelReflection letter="joint" size={layout.imageSize} clock={clock} />
              <BevelReflection letter="O" size={layout.imageSize} clock={clock} />
              <BevelReflection letter="C" size={layout.imageSize} clock={clock} />
            </>
          )}
          {!still && (
            <Animated.View style={[styles.clip, { width: layout.wordWidth, height: layout.rowHeight }, openingFrame]}>
              <Image source={ARTWORK} accessible={false} fadeDuration={0} resizeMode="stretch"
                onLoad={() => dispatch('loaded')} onError={onArtError}
                style={{ width: layout.wordWidth, height: atlasHeight * layout.wordWidth / WORDMARK_WIDTH }} />
            </Animated.View>
          )}
          {frame === 'icon' && (
            <Image source={MARK} accessible={false} fadeDuration={0} onError={() => dispatch('iconFailed')}
              style={{ width: layout.imageSize, height: layout.imageSize }} />
          )}
          {frame === 'text' && <Text style={styles.fallback}>Open Calorie Tracker</Text>}
        </View>
      </View>
      {loading && (
        <Animated.Text accessibilityLiveRegion="polite" style={[styles.status, status]}>
          Opening your local diary…
        </Animated.Text>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  overlay: { position: 'absolute', left: 0, right: 0, zIndex: 10, alignItems: 'center', justifyContent: 'center' },
  stage: { width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center' },
  layer: { position: 'absolute' },
  clip: { position: 'absolute', overflow: 'hidden' },
  fallback: { ...fontFace('semibold'), color: colors.ink, fontSize: 24 },
  status: {
    position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, color: colors.muted,
    ...fontFace('medium'), fontSize: 13, letterSpacing: 0.18, textAlign: 'center',
  },
});
