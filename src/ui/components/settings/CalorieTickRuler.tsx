import { useEffect, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import type { GestureResponderEvent } from 'react-native';
import Svg, { Circle, Line, Rect, Text as SvgText } from 'react-native-svg';
import { hapticSelection } from '../../haptics';
import { colors, fontFamily } from '../../tokens';
import { energyValue } from '../primitives';
import {
  computeDeltaBand,
  computeRulerRange,
  formatThumbPace,
  kcalToRatio,
  ratioToSnappedKcal,
  RULER_FLOOR_KCAL,
  RULER_STEP_KCAL,
} from './settingsMath';

export interface CalorieTickRulerProps {
  /** Current committed/draft calorie target, or `null` when cleared/unset. */
  valueKcal: number | null;
  /** Visual resting anchor when `valueKcal` is `null` (e.g. TDEE or 2,000 kcal). */
  anchorKcal: number;
  tdeeKcal: number | null;
  /** Optional policy clamp enforced during guided slider interaction (floor + 1%/wk cap). */
  guidedBounds?: { minKcal: number; maxKcal: number } | null | undefined;
  energyUnit: 'kcal' | 'kJ';
  weightUnit: 'kg' | 'lb';
  disabled?: boolean | undefined;
  onChangeKcal: (nextKcal: number) => void;
  onDragStateChange?: ((dragging: boolean) => void) | undefined;
}

const TICK_COUNT = 33;
const PAD_X = 16;
const BADGE_Y = 14;
const BADGE_W = 88;
const BADGE_H = 24;
const THUMB_R = 12;
const DRAG_THRESHOLD_PX = 6;
const VERTICAL_ABORT_PX = 8;

const BAND_COLORS = {
  warning: 'rgba(224,175,104,0.62)',
  deficit: 'rgba(247,118,142,0.62)',
  surplus: 'rgba(158,206,106,0.62)',
} as const;

const PILL_BG = {
  warning: 'rgba(224,175,104,0.16)',
  danger: 'rgba(247,118,142,0.16)',
  accent: 'rgba(122,162,247,0.16)',
  success: 'rgba(158,206,106,0.16)',
} as const;

const TONE_COLOR = {
  warning: colors.warning,
  danger: colors.danger,
  accent: colors.accent,
  success: colors.success,
} as const;

function clampLabelX(x: number, width: number, halfWidth: number): number {
  return Math.min(width - halfWidth, Math.max(halfWidth, x));
}

interface FrozenGesture {
  startLocalX: number;
  startPageX: number;
  startPageY: number;
  hasPageCoords: boolean;
  isHorizontalDrag: boolean;
  abortedVertical: boolean;
  min: number;
  max: number;
  tdeeKcal: number | null;
  guidedBounds: { minKcal: number; maxKcal: number } | null;
  lastEmitted: number | null;
}

/**
 * Interactive full-width SVG unified goal & calorie tick-ruler.
 * Floating pace badge rides above the thumb (red deficit / accent maintain / green surplus)
 * while static 1.5k floor & TDEE reference pins sit cleanly below the track.
 */
export function CalorieTickRuler({
  valueKcal,
  anchorKcal,
  tdeeKcal,
  guidedBounds = null,
  energyUnit,
  weightUnit,
  disabled = false,
  onChangeKcal,
  onDragStateChange,
}: CalorieTickRulerProps) {
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [frozenRange, setFrozenRange] = useState<{ min: number; max: number } | null>(null);
  // Keep range stable across keyboard Home/End/Arrow interactions so repeated End presses do not expand max.
  const [keyboardRangeLock, setKeyboardRangeLock] = useState<{
    min: number;
    max: number;
    emittedKcal: number;
    contextKey: string;
  } | null>(null);

  const onDragStateChangeRef = useRef(onDragStateChange);
  useEffect(() => {
    onDragStateChangeRef.current = onDragStateChange;
  }, [onDragStateChange]);

  // Always release any parent scroll lock if this component unmounts mid-gesture.
  useEffect(
    () => () => {
      onDragStateChangeRef.current?.(false);
    },
    [],
  );

  const contextKey = `${tdeeKcal ?? ''}|${guidedBounds?.minKcal ?? ''}|${guidedBounds?.maxKcal ?? ''}`;
  const liveRange = useMemo(
    () => computeRulerRange(valueKcal ?? anchorKcal, tdeeKcal, guidedBounds),
    [anchorKcal, guidedBounds, tdeeKcal, valueKcal],
  );

  const keyboardLockedRange =
    keyboardRangeLock &&
    keyboardRangeLock.contextKey === contextKey &&
    keyboardRangeLock.emittedKcal === valueKcal
      ? { min: keyboardRangeLock.min, max: keyboardRangeLock.max }
      : null;

  const activeMin = frozenRange ? frozenRange.min : keyboardLockedRange ? keyboardLockedRange.min : liveRange.min;
  const activeMax = frozenRange ? frozenRange.max : keyboardLockedRange ? keyboardLockedRange.max : liveRange.max;
  const trackWidth = Math.max(0, width - PAD_X * 2);

  // Freeze ruler range & snap parameters for the duration of an active drag so the scale never jumps under the finger.
  const gestureRef = useRef<FrozenGesture>({
    startLocalX: PAD_X,
    startPageX: 0,
    startPageY: 0,
    hasPageCoords: false,
    isHorizontalDrag: false,
    abortedVertical: false,
    min: activeMin,
    max: activeMax,
    tdeeKcal,
    guidedBounds,
    lastEmitted: valueKcal,
  });

  const commitFromX = (x: number) => {
    if (trackWidth <= 0 || disabled) return;
    const g = gestureRef.current;
    const ratio = (x - PAD_X) / trackWidth;
    const snapped = ratioToSnappedKcal(ratio, g.min, g.max, RULER_STEP_KCAL, g.tdeeKcal, g.guidedBounds);
    if (snapped !== g.lastEmitted) {
      g.lastEmitted = snapped;
      setKeyboardRangeLock(null);
      hapticSelection();
      onChangeKcal(snapped);
    }
  };

  const handleGrant = (event: GestureResponderEvent) => {
    const { locationX, pageX, pageY } = event.nativeEvent;
    const localX = Number.isFinite(locationX) ? locationX : PAD_X;
    const hasPageCoords = Number.isFinite(pageX) && Number.isFinite(pageY);
    gestureRef.current = {
      startLocalX: localX,
      startPageX: hasPageCoords ? pageX : 0,
      startPageY: hasPageCoords ? pageY : 0,
      hasPageCoords,
      isHorizontalDrag: false,
      abortedVertical: false,
      min: activeMin,
      max: activeMax,
      tdeeKcal,
      guidedBounds,
      lastEmitted: valueKcal,
    };
  };

  const handleMove = (event: GestureResponderEvent) => {
    const g = gestureRef.current;
    if (g.abortedVertical || disabled) return;
    const { locationX, pageX, pageY } = event.nativeEvent;
    const dx = g.hasPageCoords && Number.isFinite(pageX) ? Math.abs(pageX - g.startPageX) : 0;
    const dy = g.hasPageCoords && Number.isFinite(pageY) ? Math.abs(pageY - g.startPageY) : 0;

    if (!g.isHorizontalDrag) {
      if (dy > VERTICAL_ABORT_PX && dy > dx) {
        g.abortedVertical = true;
        setDragging(false);
        setFrozenRange(null);
        onDragStateChange?.(false);
        return;
      }
      if (dx >= DRAG_THRESHOLD_PX && dx >= dy) {
        g.isHorizontalDrag = true;
        setDragging(true);
        setFrozenRange({ min: g.min, max: g.max });
        onDragStateChange?.(true);
      } else {
        return;
      }
    }

    const nextX =
      g.hasPageCoords && Number.isFinite(pageX)
        ? g.startLocalX + (pageX - g.startPageX)
        : Number.isFinite(locationX)
          ? locationX
          : g.startLocalX;
    commitFromX(nextX);
  };

  const handleRelease = () => {
    const g = gestureRef.current;
    if (!g.isHorizontalDrag && !g.abortedVertical) {
      // Clean tap without vertical scroll: commit the tapped position (including anchor when target was unset).
      commitFromX(g.startLocalX);
    }
    g.isHorizontalDrag = false;
    setDragging(false);
    setFrozenRange(null);
    onDragStateChange?.(false);
  };

  const handleTerminate = () => {
    gestureRef.current.isHorizontalDrag = false;
    setDragging(false);
    setFrozenRange(null);
    onDragStateChange?.(false);
  };

  const commitKeyboardTarget = (nextKcal: number) => {
    setKeyboardRangeLock({
      min: activeMin,
      max: activeMax,
      emittedKcal: nextKcal,
      contextKey,
    });
    hapticSelection();
    onChangeKcal(nextKcal);
  };

  const stepValue = (deltaKcal: number) => {
    if (disabled) return;
    const base = valueKcal ?? anchorKcal;
    const minAllowed = guidedBounds ? Math.max(activeMin, guidedBounds.minKcal) : activeMin;
    const maxAllowed = guidedBounds ? Math.min(activeMax, guidedBounds.maxKcal) : activeMax;
    const next = Math.min(maxAllowed, Math.max(minAllowed, base + deltaKcal));
    commitKeyboardTarget(next);
  };

  const ratioToX = (ratio: number) => PAD_X + ratio * trackWidth;

  const displayedKcal = valueKcal ?? anchorKcal;
  const isUnset = valueKcal == null;
  const floorRatio = kcalToRatio(RULER_FLOOR_KCAL, activeMin, activeMax);
  const tdeeRatio = tdeeKcal != null ? kcalToRatio(tdeeKcal, activeMin, activeMax) : null;
  const thumbRatio = kcalToRatio(displayedKcal, activeMin, activeMax);
  const band = isUnset ? null : computeDeltaBand(valueKcal, tdeeKcal, activeMin, activeMax);
  const thumbPace = isUnset ? null : formatThumbPace(valueKcal, tdeeKcal, weightUnit);

  const hasBadge = thumbPace != null;
  const rulerHeight = hasBadge ? 106 : 74;
  const ticksTop = hasBadge ? 36 : 8;
  const ticksBottom = ticksTop + 15;
  const trackY = ticksBottom + 12;
  const pinLabelY = trackY + 33;

  const floorX = ratioToX(floorRatio);
  const tdeeX = tdeeRatio != null ? ratioToX(tdeeRatio) : null;
  const thumbX = ratioToX(thumbRatio);

  const guidedMinX = guidedBounds ? ratioToX(kcalToRatio(guidedBounds.minKcal, activeMin, activeMax)) : null;
  const guidedMaxX = guidedBounds ? ratioToX(kcalToRatio(guidedBounds.maxKcal, activeMin, activeMax)) : null;

  const floorLabel =
    energyUnit === 'kJ'
      ? `${(Math.round((energyValue(RULER_FLOOR_KCAL, 'kJ') ?? 6276) / 100) / 10).toFixed(1)}k floor`
      : '1.5k floor';
  const tdeeDisplay =
    tdeeKcal != null ? Math.round(energyValue(tdeeKcal, energyUnit) ?? tdeeKcal).toLocaleString('en-US') : '';
  const tdeeLabel = tdeeKcal != null ? `Maint ${tdeeDisplay}` : '';

  const effectiveWidth = width || 320;
  const floorLabelX = clampLabelX(floorX, effectiveWidth, 28);
  const rawTdeeLabelX = tdeeX != null ? clampLabelX(tdeeX, effectiveWidth, 40) : null;
  const tdeeLabelX =
    rawTdeeLabelX != null && Math.abs(rawTdeeLabelX - floorLabelX) < 70
      ? clampLabelX(floorLabelX + 72, effectiveWidth, 40)
      : rawTdeeLabelX;

  const badgeX = clampLabelX(thumbX, effectiveWidth, BADGE_W / 2 + 2);
  const stemTopX = Math.min(badgeX + BADGE_W / 2 - 10, Math.max(badgeX - BADGE_W / 2 + 10, thumbX));

  const thumbTone = thumbPace
    ? thumbPace.tone
    : !isUnset && valueKcal < RULER_FLOOR_KCAL
      ? 'warning'
      : 'accent';
  const thumbColor = isUnset ? colors.muted : TONE_COLOR[thumbTone];
  const thumbRadius = dragging ? THUMB_R + 1.5 : THUMB_R;

  const sliderMinKcal = guidedBounds ? Math.max(activeMin, guidedBounds.minKcal) : activeMin;
  const sliderMaxKcal = guidedBounds ? Math.min(activeMax, guidedBounds.maxKcal) : activeMax;
  const displayMin = Math.round(energyValue(sliderMinKcal, energyUnit) ?? sliderMinKcal);
  const displayMax = Math.round(energyValue(sliderMaxKcal, energyUnit) ?? sliderMaxKcal);
  const actualDisplayNow = Math.round(energyValue(displayedKcal, energyUnit) ?? displayedKcal);
  // ARIA requires valuemin <= valuenow <= valuemax; clamp numeric valuenow while announcing manual overrides in valuetext.
  const ariaValueNow = Math.min(displayMax, Math.max(displayMin, actualDisplayNow));
  const manualBelowGuided = !isUnset && guidedBounds != null && valueKcal < guidedBounds.minKcal;
  const manualAboveGuided = !isUnset && guidedBounds != null && valueKcal > guidedBounds.maxKcal;
  const valueText = isUnset
    ? `Unset, tap to set ${actualDisplayNow.toLocaleString('en-US')} ${energyUnit}`
    : manualBelowGuided
      ? `Manual override ${actualDisplayNow.toLocaleString('en-US')} ${energyUnit} (below ${displayMin.toLocaleString('en-US')} ${energyUnit} guided minimum)`
      : manualAboveGuided
        ? `Manual override ${actualDisplayNow.toLocaleString('en-US')} ${energyUnit} (above ${displayMax.toLocaleString('en-US')} ${energyUnit} guided maximum)`
        : thumbPace
          ? `${actualDisplayNow.toLocaleString('en-US')} ${energyUnit}, ${thumbPace.text}`
          : `${actualDisplayNow.toLocaleString('en-US')} ${energyUnit}`;

  const webSliderProps =
    Platform.OS === 'web'
      ? {
          role: 'slider',
          tabIndex: disabled ? -1 : 0,
          'aria-label': 'Daily calorie and goal pace ruler',
          'aria-valuemin': displayMin,
          'aria-valuemax': displayMax,
          'aria-valuenow': ariaValueNow,
          'aria-valuetext': valueText,
          'aria-disabled': disabled,
          onKeyDown: (event: { key: string; preventDefault: () => void }) => {
            if (disabled) return;
            if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
              event.preventDefault();
              stepValue(RULER_STEP_KCAL);
            } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
              event.preventDefault();
              stepValue(-RULER_STEP_KCAL);
            } else if (event.key === 'Home') {
              event.preventDefault();
              commitKeyboardTarget(sliderMinKcal);
            } else if (event.key === 'End') {
              event.preventDefault();
              commitKeyboardTarget(sliderMaxKcal);
            }
          },
        }
      : {};

  return (
    <View
      style={[styles.wrap, { height: rulerHeight }, disabled && styles.disabled]}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Daily calorie and goal pace ruler"
      accessibilityValue={{
        min: displayMin,
        max: displayMax,
        now: ariaValueNow,
        text: valueText,
      }}
      accessibilityActions={[
        { name: 'increment', label: `Increase by ${RULER_STEP_KCAL} kcal` },
        { name: 'decrement', label: `Decrease by ${RULER_STEP_KCAL} kcal` },
      ]}
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === 'increment') {
          stepValue(RULER_STEP_KCAL);
        } else if (event.nativeEvent.actionName === 'decrement') {
          stepValue(-RULER_STEP_KCAL);
        }
      }}
      onLayout={event => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== width) setWidth(nextWidth);
      }}
      {...(webSliderProps as object)}
    >
      {width > 0 ? (
        <Svg width={width} height={rulerHeight} {...(Platform.OS === 'web' ? {} : { accessible: false })}>
          {/* Tick marks */}
          {Array.from({ length: TICK_COUNT }, (_, index) => {
            const x = PAD_X + (index / (TICK_COUNT - 1)) * trackWidth;
            const major = index % 4 === 0;
            const outsideGuided =
              guidedMinX != null && guidedMaxX != null && (x < guidedMinX - 1 || x > guidedMaxX + 1);
            return (
              <Line
                key={index}
                x1={x}
                y1={major ? ticksTop : ticksTop + 5}
                x2={x}
                y2={ticksBottom}
                stroke={major ? colors.border : colors.hairline}
                opacity={outsideGuided ? 0.35 : 1}
                strokeWidth={major ? 1.25 : 1}
              />
            );
          })}

          {/* 1.5k floor vertical pin (label below track) */}
          <Line
            x1={floorX}
            y1={ticksTop}
            x2={floorX}
            y2={trackY + 18}
            stroke={colors.warning}
            strokeWidth={2}
            strokeLinecap="round"
          />
          <SvgText
            x={floorLabelX}
            y={pinLabelY}
            fill={colors.warning}
            fontSize={11}
            fontWeight="800"
            fontFamily={fontFamily.extrabold}
            textAnchor="middle"
          >
            {floorLabel}
          </SvgText>

          {/* Live TDEE vertical pin (label below track) */}
          {tdeeX != null && tdeeLabelX != null ? (
            <>
              <Line
                x1={tdeeX}
                y1={ticksTop}
                x2={tdeeX}
                y2={trackY + 18}
                stroke={colors.muted}
                strokeWidth={2}
                strokeLinecap="round"
              />
              <SvgText
                x={tdeeLabelX}
                y={pinLabelY}
                fill={colors.muted}
                fontSize={11}
                fontWeight="800"
                fontFamily={fontFamily.extrabold}
                textAnchor="middle"
              >
                {tdeeLabel}
              </SvgText>
            </>
          ) : null}

          {/* Background track */}
          <Rect
            x={PAD_X}
            y={trackY - 2.5}
            width={trackWidth}
            height={5}
            rx={2.5}
            fill={colors.track}
          />

          {/* Live colored delta band between thumb and TDEE */}
          {band && band.widthRatio > 0 ? (
            <Rect
              x={ratioToX(band.leftRatio)}
              y={trackY - 2.5}
              width={Math.max(2, band.widthRatio * trackWidth)}
              height={5}
              rx={2.5}
              fill={BAND_COLORS[band.tone]}
            />
          ) : null}

          {/* Floating pace badge directly over the slider dot */}
          {thumbPace ? (
            <>
              <Line
                x1={stemTopX}
                y1={BADGE_Y + BADGE_H / 2}
                x2={thumbX}
                y2={trackY - thumbRadius - 3}
                stroke={thumbColor}
                strokeWidth={1.5}
                strokeDasharray="2 2"
                opacity={0.65}
              />
              <Rect
                x={badgeX - BADGE_W / 2}
                y={BADGE_Y - BADGE_H / 2}
                width={BADGE_W}
                height={BADGE_H}
                rx={12}
                fill={colors.ground}
                stroke={thumbColor}
                strokeWidth={1.5}
              />
              <Rect
                x={badgeX - BADGE_W / 2}
                y={BADGE_Y - BADGE_H / 2}
                width={BADGE_W}
                height={BADGE_H}
                rx={12}
                fill={PILL_BG[thumbPace.tone]}
              />
              <SvgText
                x={badgeX}
                y={BADGE_Y + 4.2}
                fill={thumbColor}
                fontSize={12}
                fontWeight="800"
                fontFamily={fontFamily.extrabold}
                textAnchor="middle"
              >
                {thumbPace.text}
              </SvgText>
            </>
          ) : null}

          {/* Thumb: hollow muted ring when unset, solid colored hardware core when set */}
          <Circle cx={thumbX} cy={trackY} r={thumbRadius + 1.5} fill={thumbColor} opacity={isUnset ? 0.55 : 1} />
          <Circle cx={thumbX} cy={trackY} r={thumbRadius} fill={colors.ground} />
          {!isUnset ? <Circle cx={thumbX} cy={trackY} r={thumbRadius - 3.2} fill={thumbColor} /> : null}
        </Svg>
      ) : (
        <View style={{ height: rulerHeight }} />
      )}

      {/* Single box-only touch overlay with horizontal-drag vs vertical-scroll disambiguation */}
      <View
        pointerEvents="box-only"
        style={[StyleSheet.absoluteFill, Platform.OS === 'web' && styles.webCursor]}
        onStartShouldSetResponder={() => !disabled}
        onMoveShouldSetResponder={() => !disabled && !gestureRef.current.abortedVertical}
        onResponderTerminationRequest={() => !gestureRef.current.isHorizontalDrag}
        onResponderGrant={handleGrant}
        onResponderMove={handleMove}
        onResponderRelease={handleRelease}
        onResponderTerminate={handleTerminate}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    width: '100%',
    marginTop: 8,
    position: 'relative',
  },
  disabled: {
    opacity: 0.45,
  },
  webCursor: {
    // @ts-expect-error react-native-web supports cursor style
    cursor: 'ew-resize',
    userSelect: 'none',
  },
});
