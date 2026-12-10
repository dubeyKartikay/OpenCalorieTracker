import { createRequire } from 'node:module';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { BottomThumbDock } from '../BottomThumbDock';
import { CalorieTickRuler } from '../CalorieTickRuler';
import { BarePill, HardwareSwitch } from '../shared';

const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require('react-dom/server') as {
  renderToStaticMarkup: (element: React.ReactElement) => string;
};

vi.mock('react-native', () => {
  const localRequire = createRequire(import.meta.url);
  const rnw = localRequire('react-native-web') as Record<string, unknown>;
  return {
    ...rnw,
    Platform: { ...(rnw.Platform as Record<string, unknown>), OS: 'web' },
  };
});

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock('../../primitives', () => ({
  energyValue: (kcal: number | null, unit: 'kcal' | 'kJ') =>
    kcal == null ? null : unit === 'kJ' ? kcal * 4.184 : kcal,
  useKeyboardHeight: () => 0,
}));

vi.mock('react-native-svg', () => {
  const mk = (tag: string) => {
    const MockSvg = (props: Record<string, unknown>) => React.createElement(tag, props);
    MockSvg.displayName = `Mock_${tag}`;
    return MockSvg;
  };
  return {
    __esModule: true,
    default: mk('svg'),
    Svg: mk('svg'),
    Circle: mk('circle'),
    Line: mk('line'),
    Path: mk('path'),
    Rect: mk('rect'),
    G: mk('g'),
    Text: mk('text'),
  };
});

vi.mock('../../../haptics', () => ({
  hapticSelection: () => undefined,
  hapticSuccess: () => undefined,
  hapticWarning: () => undefined,
}));

describe('Settings Web ARIA output', () => {
  it('renders HardwareSwitch with role="switch" and explicit aria-checked state', () => {
    const onHtml = renderToStaticMarkup(
      React.createElement(HardwareSwitch, {
        value: true,
        accessibilityLabel: 'Open Food Facts',
        onValueChange: () => undefined,
      }),
    );
    expect(onHtml).toContain('role="switch"');
    expect(onHtml).toContain('aria-checked="true"');

    const offHtml = renderToStaticMarkup(
      React.createElement(HardwareSwitch, {
        value: false,
        accessibilityLabel: 'Open Food Facts',
        onValueChange: () => undefined,
      }),
    );
    expect(offHtml).toContain('role="switch"');
    expect(offHtml).toContain('aria-checked="false"');
  });

  it('renders radio BarePill and BottomThumbDock tabs with explicit checked/selected ARIA states', () => {
    const radioHtml = renderToStaticMarkup(
      React.createElement(BarePill, {
        label: 'Non-gendered',
        selected: true,
        accessibilityRole: 'radio',
        onPress: () => undefined,
      }),
    );
    expect(radioHtml).toContain('role="radio"');
    expect(radioHtml).toContain('aria-checked="true"');

    const dockHtml = renderToStaticMarkup(
      React.createElement(BottomThumbDock, {
        active: 'packs',
        onSelect: () => undefined,
      }),
    );
    expect(dockHtml).toContain('role="tablist"');
    expect(dockHtml).toContain('role="tab"');
    expect(dockHtml).toContain('aria-selected="true"');
    expect(dockHtml).toContain('aria-selected="false"');
  });

  it('renders CalorieTickRuler as a focusable Web slider with ARIA value attributes', () => {
    const html = renderToStaticMarkup(
      React.createElement(CalorieTickRuler, {
        valueKcal: 2265,
        anchorKcal: 2705,
        tdeeKcal: 2705,
        guidedBounds: { minKcal: 1850, maxKcal: 3560 },
        energyUnit: 'kcal',
        weightUnit: 'kg',
        onChangeKcal: () => undefined,
      }),
    );
    expect(html).toContain('role="slider"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-valuemin="1850"');
    expect(html).toContain('aria-valuemax="3560"');
    expect(html).toContain('aria-valuenow="2265"');
    expect(html).toContain('aria-valuetext="2,265 kcal, −0.4 kg/wk"');

    const unsetHtml = renderToStaticMarkup(
      React.createElement(CalorieTickRuler, {
        valueKcal: null,
        anchorKcal: 2705,
        tdeeKcal: 2705,
        energyUnit: 'kcal',
        weightUnit: 'kg',
        onChangeKcal: () => undefined,
      }),
    );
    expect(unsetHtml).toContain('aria-valuetext="Unset, tap to set 2,705 kcal"');

    // Manual override below guided minimum keeps aria-valuenow within [valuemin, valuemax] while announcing actual value
    const overrideHtml = renderToStaticMarkup(
      React.createElement(CalorieTickRuler, {
        valueKcal: 1300,
        anchorKcal: 2000,
        tdeeKcal: 2000,
        guidedBounds: { minKcal: 1500, maxKcal: 2700 },
        energyUnit: 'kcal',
        weightUnit: 'kg',
        onChangeKcal: () => undefined,
      }),
    );
    expect(overrideHtml).toContain('aria-valuemin="1500"');
    expect(overrideHtml).toContain('aria-valuenow="1500"');
    expect(overrideHtml).toContain('Manual override 1,300 kcal (below 1,500 kcal guided minimum)');
  });
});
