import { useMemo, useRef, useState } from 'react';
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
  valueKcal: number;
  tdeeKcal: number | null;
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

/**
 * Interactive full-width SVG unified goal & calorie tick-ruler.
 * Floating pace badge rides above the thumb (red deficit / accent maintain / green surplus)
 * while static 1.5k floor & TDEE reference pins sit cleanly below the track.
 */
export function CalorieTickRuler({
  valueKcal,
  tdeeKcal,
  energyUnit,
  weightUnit,
  disabled = false,
  onChangeKcal,
  onDragStateChange,
}: CalorieTickRulerProps) {
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const { min, max } = useMemo(() => computeRulerRange(valueKcal, tdeeKcal), [valueKcal, tdeeKcal]);
  const gestureRef = useRef({
    startLocalX: PAD_X,
    startPageX: 0,
    hasPageX: false,
    lastEmitted: valueKcal,
  });

  const trackWidth = Math.max(0, width - PAD_X * 2);

  const commitFromX = (x: number) => {
    if (trackWidth <= 0 || disabled) return;
    const ratio = (x - PAD_X) / trackWidth;
    const snapped = ratioToSnappedKcal(ratio, min, max, RULER_STEP_KCAL, tdeeKcal);
    if (snapped !== gestureRef.current.lastEmitted) {
      gestureRef.current.lastEmitted = snapped;
      hapticSelection();
      onChangeKcal(snapped);
    }
  };

  const handleGrant = (event: GestureResponderEvent) => {
    const { locationX, pageX } = event.nativeEvent;
    const localX = Number.isFinite(locationX) ? locationX : PAD_X;
    const hasPageX = Number.isFinite(pageX);
    gestureRef.current = {
      startLocalX: localX,
      startPageX: hasPageX ? pageX : 0,
      hasPageX,
      lastEmitted: valueKcal,
    };
    setDragging(true);
    onDragStateChange?.(true);
    commitFromX(localX);
  };

  const handleMove = (event: GestureResponderEvent) => {
    const { locationX, pageX } = event.nativeEvent;
    const nextX =
      gestureRef.current.hasPageX && Number.isFinite(pageX)
        ? gestureRef.current.startLocalX + (pageX - gestureRef.current.startPageX)
        : Number.isFinite(locationX)
          ? locationX
          : gestureRef.current.startLocalX;
    commitFromX(nextX);
  };

  const handleEnd = () => {
    setDragging(false);
    onDragStateChange?.(false);
  };

  const ratioToX = (ratio: number) => PAD_X + ratio * trackWidth;

  const floorRatio = kcalToRatio(RULER_FLOOR_KCAL, min, max);
  const tdeeRatio = tdeeKcal != null ? kcalToRatio(tdeeKcal, min, max) : null;
  const thumbRatio = kcalToRatio(valueKcal, min, max);
  const band = computeDeltaBand(valueKcal, tdeeKcal, min, max);
  const thumbPace = formatThumbPace(valueKcal, tdeeKcal, weightUnit);

  const hasBadge = thumbPace != null;
  const rulerHeight = hasBadge ? 106 : 74;
  const ticksTop = hasBadge ? 36 : 8;
  const ticksBottom = ticksTop + 15;
  const trackY = ticksBottom + 12;
  const pinLabelY = trackY + 33;

  const floorX = ratioToX(floorRatio);
  const tdeeX = tdeeRatio != null ? ratioToX(tdeeRatio) : null;
  const thumbX = ratioToX(thumbRatio);

  const floorLabel =
    energyUnit === 'kJ'
      ? `${(Math.round((energyValue(RULER_FLOOR_KCAL, 'kJ') ?? 6276) / 100) / 10).toFixed(1)}k floor`
      : '1.5k floor';
  const tdeeDisplay =
    tdeeKcal != null ? Math.round(energyValue(tdeeKcal, energyUnit) ?? tdeeKcal).toLocaleString('en-US') : '';
  const tdeeLabel = tdeeKcal != null ? `TDEE ${tdeeDisplay}` : '';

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
    : valueKcal < RULER_FLOOR_KCAL
      ? 'warning'
      : 'accent';
  const thumbColor = TONE_COLOR[thumbTone];
  const thumbRadius = dragging ? THUMB_R + 1.5 : THUMB_R;

  return (
    <View
      style={[styles.wrap, { height: rulerHeight }, disabled && styles.disabled]}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Daily calorie and goal pace ruler"
      accessibilityValue={{
        min: Math.round(energyValue(min, energyUnit) ?? min),
        max: Math.round(energyValue(max, energyUnit) ?? max),
        now: Math.round(energyValue(valueKcal, energyUnit) ?? valueKcal),
        text: thumbPace
          ? `${Math.round(energyValue(valueKcal, energyUnit) ?? valueKcal).toLocaleString('en-US')} ${energyUnit}, ${thumbPace.text}`
          : `${Math.round(energyValue(valueKcal, energyUnit) ?? valueKcal).toLocaleString('en-US')} ${energyUnit}`,
      }}
      accessibilityActions={[
        { name: 'increment', label: `Increase by ${RULER_STEP_KCAL} kcal` },
        { name: 'decrement', label: `Decrease by ${RULER_STEP_KCAL} kcal` },
      ]}
      onAccessibilityAction={event => {
        if (disabled) return;
        if (event.nativeEvent.actionName === 'increment') {
          const next = Math.min(max, valueKcal + RULER_STEP_KCAL);
          hapticSelection();
          onChangeKcal(next);
        } else if (event.nativeEvent.actionName === 'decrement') {
          const next = Math.max(min, valueKcal - RULER_STEP_KCAL);
          hapticSelection();
          onChangeKcal(next);
        }
      }}
      onLayout={event => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== width) setWidth(nextWidth);
      }}
    >
      {width > 0 ? (
        <Svg width={width} height={rulerHeight} {...(Platform.OS === 'web' ? {} : { accessible: false })}>
          {/* Tick marks */}
          {Array.from({ length: TICK_COUNT }, (_, index) => {
            const x = PAD_X + (index / (TICK_COUNT - 1)) * trackWidth;
            const major = index % 4 === 0;
            return (
              <Line
                key={index}
                x1={x}
                y1={major ? ticksTop : ticksTop + 5}
                x2={x}
                y2={ticksBottom}
                stroke={major ? colors.border : colors.hairline}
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

          {/* Thumb outer halo + ground ring + inner core */}
          <Circle cx={thumbX} cy={trackY} r={thumbRadius + 1.5} fill={thumbColor} />
          <Circle cx={thumbX} cy={trackY} r={thumbRadius} fill={colors.ground} />
          <Circle cx={thumbX} cy={trackY} r={thumbRadius - 3.2} fill={thumbColor} />
        </Svg>
      ) : (
        <View style={{ height: rulerHeight }} />
      )}

      {/* Single box-only touch overlay so locationX is exact on iOS, Android, and Web */}
      <View
        pointerEvents="box-only"
        style={[StyleSheet.absoluteFill, Platform.OS === 'web' && styles.webCursor]}
        onStartShouldSetResponder={() => !disabled}
        onMoveShouldSetResponder={() => !disabled}
        onResponderTerminationRequest={() => false}
        onResponderGrant={handleGrant}
        onResponderMove={handleMove}
        onResponderRelease={handleEnd}
        onResponderTerminate={handleEnd}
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
