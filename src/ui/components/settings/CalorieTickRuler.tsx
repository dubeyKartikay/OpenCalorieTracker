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
  kcalToRatio,
  ratioToSnappedKcal,
  RULER_FLOOR_KCAL,
  RULER_STEP_KCAL,
} from './settingsMath';

export interface CalorieTickRulerProps {
  valueKcal: number;
  tdeeKcal: number | null;
  energyUnit: 'kcal' | 'kJ';
  disabled?: boolean | undefined;
  onChangeKcal: (nextKcal: number) => void;
  onDragStateChange?: ((dragging: boolean) => void) | undefined;
}

const TICK_COUNT = 29;
const RULER_HEIGHT = 70;
const PAD_X = 12;
const LABEL_Y = 12;
const TICKS_TOP = 20;
const TICKS_BOTTOM = 38;
const TRACK_Y = 52;
const THUMB_R = 10;

const BAND_COLORS = {
  warning: 'rgba(224,175,104,0.62)',
  deficit: 'rgba(122,162,247,0.62)',
  surplus: 'rgba(158,206,106,0.62)',
} as const;

function clampLabelX(x: number, width: number, halfWidth: number): number {
  return Math.min(width - halfWidth, Math.max(halfWidth, x));
}

/** Interactive full-width SVG calorie tick-ruler with live 1.5k floor & TDEE pins. */
export function CalorieTickRuler({
  valueKcal,
  tdeeKcal,
  energyUnit,
  disabled = false,
  onChangeKcal,
  onDragStateChange,
}: CalorieTickRulerProps) {
  const [width, setWidth] = useState(0);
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
    const snapped = ratioToSnappedKcal(ratio, min, max, RULER_STEP_KCAL);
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
    onDragStateChange?.(false);
  };

  const ratioToX = (ratio: number) => PAD_X + ratio * trackWidth;

  const floorRatio = kcalToRatio(RULER_FLOOR_KCAL, min, max);
  const tdeeRatio = tdeeKcal != null ? kcalToRatio(tdeeKcal, min, max) : null;
  const thumbRatio = kcalToRatio(valueKcal, min, max);
  const band = computeDeltaBand(valueKcal, tdeeKcal, min, max);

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

  const floorLabelX = clampLabelX(floorX, width || 320, 28);
  const rawTdeeLabelX = tdeeX != null ? clampLabelX(tdeeX, width || 320, 38) : null;
  const tdeeLabelX =
    rawTdeeLabelX != null && Math.abs(rawTdeeLabelX - floorLabelX) < 66
      ? clampLabelX(floorLabelX + 68, width || 320, 38)
      : rawTdeeLabelX;

  const belowFloor = valueKcal < RULER_FLOOR_KCAL;
  const thumbColor = belowFloor ? colors.warning : colors.accent;

  return (
    <View
      style={[styles.wrap, disabled && styles.disabled]}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Daily calorie target ruler"
      accessibilityValue={{
        min: Math.round(energyValue(min, energyUnit) ?? min),
        max: Math.round(energyValue(max, energyUnit) ?? max),
        now: Math.round(energyValue(valueKcal, energyUnit) ?? valueKcal),
        text: `${Math.round(energyValue(valueKcal, energyUnit) ?? valueKcal).toLocaleString('en-US')} ${energyUnit}`,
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
        <Svg width={width} height={RULER_HEIGHT} {...(Platform.OS === 'web' ? {} : { accessible: false })}>
          {/* Tick marks */}
          {Array.from({ length: TICK_COUNT }, (_, index) => {
            const x = PAD_X + (index / (TICK_COUNT - 1)) * trackWidth;
            const major = index % 4 === 0;
            return (
              <Line
                key={index}
                x1={x}
                y1={major ? TICKS_TOP : TICKS_TOP + 8}
                x2={x}
                y2={TICKS_BOTTOM}
                stroke={major ? colors.border : colors.hairline}
                strokeWidth={major ? 1.25 : 1}
              />
            );
          })}

          {/* 1.5k floor vertical pin */}
          <Line
            x1={floorX}
            y1={TICKS_TOP - 2}
            x2={floorX}
            y2={TRACK_Y + 6}
            stroke={colors.warning}
            strokeWidth={2}
            strokeLinecap="round"
          />
          <SvgText
            x={floorLabelX}
            y={LABEL_Y}
            fill={colors.warning}
            fontSize={9.5}
            fontWeight="800"
            fontFamily={fontFamily.extrabold}
            textAnchor="middle"
          >
            {floorLabel}
          </SvgText>

          {/* Live TDEE vertical pin */}
          {tdeeX != null && tdeeLabelX != null ? (
            <>
              <Line
                x1={tdeeX}
                y1={TICKS_TOP - 2}
                x2={tdeeX}
                y2={TRACK_Y + 6}
                stroke={colors.muted}
                strokeWidth={2}
                strokeLinecap="round"
              />
              <SvgText
                x={tdeeLabelX}
                y={LABEL_Y}
                fill={colors.muted}
                fontSize={9.5}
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
            y={TRACK_Y - 2}
            width={trackWidth}
            height={4}
            rx={2}
            fill={colors.track}
          />

          {/* Live colored delta band between thumb and TDEE */}
          {band && band.widthRatio > 0 ? (
            <Rect
              x={ratioToX(band.leftRatio)}
              y={TRACK_Y - 2}
              width={Math.max(2, band.widthRatio * trackWidth)}
              height={4}
              rx={2}
              fill={BAND_COLORS[band.tone]}
            />
          ) : null}

          {/* Thumb outer halo + ground ring + inner core */}
          <Circle cx={thumbX} cy={TRACK_Y} r={THUMB_R + 1.5} fill={thumbColor} />
          <Circle cx={thumbX} cy={TRACK_Y} r={THUMB_R} fill={colors.ground} />
          <Circle cx={thumbX} cy={TRACK_Y} r={THUMB_R - 3} fill={thumbColor} />
        </Svg>
      ) : (
        <View style={{ height: RULER_HEIGHT }} />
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
    height: RULER_HEIGHT,
    marginTop: 6,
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
