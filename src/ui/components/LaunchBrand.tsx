import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Image,
  Platform,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
} from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, fontFace, SCREEN_GUTTER } from '../tokens';
import {
  createLaunchBrandTimerCoordinator,
  getLaunchBrandHeight,
  LAUNCH_BRAND_MAX_WIDTH,
  resolveLaunchBrandState,
  type LaunchBrandTimerCoordinator,
} from './launchBrandState';

const INTRO_ASSET = require('../../../assets/onboarding-intro.gif') as ImageSourcePropType;
const MARK_ASSET = require('../../../assets/onboarding-mark.png') as ImageSourcePropType;

export interface LaunchBrandProps {
  visible: boolean;
}

function getWebReducedMotion(): boolean | null {
  if (Platform.OS !== 'web' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function useLiveReducedMotion(): boolean {
  const initial = Boolean(useReducedMotion());
  const [liveOverride, setLiveOverride] = useState<boolean | null>(getWebReducedMotion);

  useEffect(() => {
    if (Platform.OS === 'web') {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
      const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      const onChange = (event: MediaQueryListEvent) => setLiveOverride(event.matches);
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', onChange);
        return () => mediaQuery.removeEventListener('change', onChange);
      }
      mediaQuery.addListener?.(onChange);
      return () => mediaQuery.removeListener?.(onChange);
    }

    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then(enabled => {
        if (active) setLiveOverride(enabled);
      })
      .catch(() => {});
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setLiveOverride);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  return liveOverride ?? initial;
}

export function LaunchBrand({ visible }: LaunchBrandProps) {
  const { top } = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const reducedMotion = useLiveReducedMotion();
  const [introLoaded, setIntroLoaded] = useState(false);
  const [introFailed, setIntroFailed] = useState(false);
  const [playbackDone, setPlaybackDone] = useState(false);
  const [introUnmounted, setIntroUnmounted] = useState(false);
  const [markLoaded, setMarkLoaded] = useState(false);
  const [markFailed, setMarkFailed] = useState(false);
  const timerRef = useRef<LaunchBrandTimerCoordinator | null>(null);

  const getTimerCoordinator = useCallback(() => {
    if (!timerRef.current) {
      timerRef.current = createLaunchBrandTimerCoordinator();
    }
    return timerRef.current;
  }, []);

  const {
    shouldRender,
    showIntro,
    introVisible,
    showMark,
    markVisible,
    showTextFallback,
    settleTimerMode,
  } = resolveLaunchBrandState({
    visible,
    introLoaded,
    introFailed,
    playbackDone,
    introUnmounted,
    markLoaded,
    markFailed,
    reducedMotion,
  });

  if (!showIntro && !introUnmounted && (playbackDone || introFailed || reducedMotion)) {
    setIntroUnmounted(true);
  }
  if (!showMark && markLoaded) {
    setMarkLoaded(false);
  }

  useEffect(() => {
    const coordinator = getTimerCoordinator();
    coordinator.sync(settleTimerMode, () => setPlaybackDone(true));
  }, [getTimerCoordinator, settleTimerMode]);

  useEffect(() => {
    return () => {
      timerRef.current?.dispose();
    };
  }, []);

  const handleIntroLoad = useCallback(() => {
    getTimerCoordinator().markIntroLoaded();
    setIntroLoaded(true);
  }, [getTimerCoordinator]);
  const handleIntroError = useCallback(() => setIntroFailed(true), []);
  const handleMarkLoad = useCallback(() => setMarkLoaded(true), []);
  const handleMarkError = useCallback(() => setMarkFailed(true), []);

  if (!shouldRender) return null;

  const imageHeight = getLaunchBrandHeight(height);
  return (
    <View
      pointerEvents="none"
      accessible={visible}
      accessibilityRole="image"
      accessibilityLabel="OpenCalorieTracker"
      aria-hidden={!visible}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
      style={[
        styles.overlay,
        { paddingTop: top, height: top + imageHeight },
        !visible && styles.hidden,
      ]}
    >
      <View
        aria-hidden={true}
        accessibilityElementsHidden={true}
        importantForAccessibility="no-hide-descendants"
        style={[styles.stage, { height: imageHeight }]}
      >
        {showTextFallback && (
          <Text style={styles.fallbackText}>
            Open
            <Text style={styles.fallbackC}>C</Text>
            alorie
            <Text style={styles.fallbackT}>T</Text>
            racker
          </Text>
        )}
        {showMark && (
          <Image
            accessible={false}
            aria-hidden={true}
            source={MARK_ASSET}
            fadeDuration={0}
            resizeMode="contain"
            onLoad={handleMarkLoad}
            onError={handleMarkError}
            style={[styles.layerImage, !markVisible && styles.invisibleLayer]}
          />
        )}
        {showIntro && (
          <Image
            accessible={false}
            aria-hidden={true}
            source={INTRO_ASSET}
            fadeDuration={0}
            resizeMode="contain"
            onLoad={handleIntroLoad}
            onError={handleIntroError}
            style={[styles.layerImage, !introVisible && styles.invisibleLayer]}
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 10,
    backgroundColor: colors.ground,
    alignItems: 'center',
    paddingHorizontal: SCREEN_GUTTER,
  },
  stage: {
    width: '100%',
    maxWidth: LAUNCH_BRAND_MAX_WIDTH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  layerImage: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    width: '100%',
    height: '100%',
  },
  invisibleLayer: {
    opacity: 0,
  },
  hidden: {
    opacity: 0,
  },
  fallbackText: {
    ...fontFace('bold'),
    fontSize: 22,
    letterSpacing: -0.4,
    color: colors.ink,
  },
  fallbackC: {
    color: colors.danger,
  },
  fallbackT: {
    color: colors.success,
  },
});
