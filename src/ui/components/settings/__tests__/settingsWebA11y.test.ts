import { createRequire } from 'node:module';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { BottomThumbDock } from '../BottomThumbDock';
import { CalorieTickRuler } from '../CalorieTickRuler';
import { MacroPresets } from '../MacroPresets';
import { MACRO_PRESETS } from '../settingsMath';
import { BarePill, HardwareSwitch } from '../shared';
import { DataSection } from '../DataSection';
import { PacksSection } from '../PacksSection';
import { TargetsSection } from '../TargetsSection';
import { ChatGPTConnectionCard, resolveModelRadioKeyIndex } from '../../capture/ChatGPTCards';
import { NumericEditor } from '../../doop/InlineKeypad';

const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require('react-dom/server') as {
  renderToStaticMarkup: (element: React.ReactElement) => string;
};

const { capturedRadioPressables } = vi.hoisted(() => ({
  capturedRadioPressables: [] as {
    ref?: ((node: unknown) => void) | undefined;
    onKeyDown?: ((e: { key: string; preventDefault: () => void }) => void) | undefined;
    accessibilityLabel?: string | undefined;
  }[],
}));

vi.mock('react-native', () => {
  const localRequire = createRequire(import.meta.url);
  const rnw = localRequire('react-native-web') as Record<string, unknown>;
  const OriginalPressable = rnw.Pressable as React.ComponentType<Record<string, unknown>>;
  const SpyPressable = React.forwardRef<unknown, Record<string, unknown>>(function SpyPressable(props, ref) {
    if (props.accessibilityRole === 'radio' && typeof props.onKeyDown === 'function') {
      capturedRadioPressables.push({
        ref: typeof ref === 'function' ? ref : undefined,
        onKeyDown: props.onKeyDown as (e: { key: string; preventDefault: () => void }) => void,
        accessibilityLabel: typeof props.accessibilityLabel === 'string' ? props.accessibilityLabel : undefined,
      });
    }
    return React.createElement(OriginalPressable, { ...props, ref });
  });
  return {
    ...rnw,
    Pressable: SpyPressable,
    Platform: { ...(rnw.Platform as Record<string, unknown>), OS: 'web' },
  };
});

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock('react-native-reanimated', () => ({
  useReducedMotion: () => false,
}));

vi.mock('../../../../app/controller', () => ({
  localDate: () => '2026-12-10',
}));

vi.mock('../../doop', () => ({
  MacroProportionBar: () => React.createElement('div', { 'data-testid': 'macro-proportion-bar' }),
  NumericEditor: () => React.createElement('div', { 'data-testid': 'numeric-editor' }),
}));

vi.mock('expo-router', () => ({ Link: ({ children }: React.PropsWithChildren) => children }));

vi.mock('expo-document-picker', () => ({
  getDocumentAsync: async () => ({ canceled: true, assets: [] }),
}));

vi.mock('../../../../app/AppRuntimeContext', () => ({
  useHealthStatus: () => ({ value: null }),
  useAIStatus: () => ({ value: null }),
  useAppRuntime: () => ({
    controller: {
      getDataResetGeneration: () => 0,
      estimateTargetPreview: () => null,
      saveGoal: async () => undefined,
      subscribeDataReset: () => () => undefined,
    },
  }),
  usePacksManager: () => ({
    runtime: {
      notices: [],
      controller: {
        subscribeDataReset: () => () => undefined,
        updatePreferences: async () => undefined,
        setPackEnabled: async () => undefined,
        setPackPriority: async () => undefined,
      },
      remotePacks: {
        defaultCatalogUrl: 'https://github.com/dubeyKartikay/OpenCalorieTracker/releases/download/packs-v1/packs-catalog.v1.json',
        fetchCatalog: async () => { throw new Error('unused'); },
        downloadAndInstallPack: async () => { throw new Error('unused'); },
        uninstallPack: async () => undefined,
      },
      importPackFromFile: async () => undefined,
      importSampleCustomPack: async () => undefined,
      uninstallPack: async () => undefined,
    },
    value: [
      {
        pack_id: 'custom-home-pack',
        file_path: 'bundled:custom',
        enabled: true,
        priority: 100,
        mounted: true,
        foodCount: 12,
        installed_at: '2026-12-10T00:00:00Z',
        meta: {
          pack_id: 'custom-home-pack',
          name: 'Home Kitchen Pack',
          version: '1.0.0',
          kind: 'custom',
          region: null,
          license: 'CC0-1.0',
          attribution_text: 'Local',
          attribution_url: null,
          schema_version: 2,
        },
      },
    ],
    error: null,
    loading: false,
  }),
  useAction: () => ({
    busy: false,
    error: null,
    run: async (fn: () => Promise<void>) => fn(),
  }),
}));

vi.mock('../../primitives', () => ({
  DottedValue: ({ value, unit }: { value: string; unit?: string }) =>
    React.createElement('span', null, `${value}${unit ? ` ${unit}` : ''}`),
  ErrorMessage: ({ message }: { message: string | null }) =>
    message ? React.createElement('span', null, message) : null,
  energy: (kcal: number | null, unit: 'kcal' | 'kJ') =>
    kcal == null ? '—' : `${Math.round(unit === 'kJ' ? kcal * 4.184 : kcal)} ${unit}`,
  energyValue: (kcal: number | null, unit: 'kcal' | 'kJ') =>
    kcal == null ? null : unit === 'kJ' ? kcal * 4.184 : kcal,
  number: (value: number | null, decimals = 0) =>
    value == null ? '—' : Number(value.toFixed(decimals)).toLocaleString('en-US'),
  toCanonicalKcal: (value: number, unit: 'kcal' | 'kJ') => (unit === 'kJ' ? value / 4.184 : value),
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

  it('keeps None available when the onboarding energy target is cleared', () => {
    const html = renderToStaticMarkup(React.createElement(MacroPresets, {
      selected: MACRO_PRESETS[0], empty: false, hasTarget: false, onSelect: vi.fn(), onClear: vi.fn(),
    }));
    const preset = html.match(/<[^>]+aria-label="Balanced macro preset[^>]+>/)?.[0];
    const clear = html.match(/<[^>]+aria-label="No macro targets"[^>]*>/)?.[0];
    expect(preset).toContain('aria-disabled="true"');
    expect(clear).toContain('aria-checked="false"');
    expect(clear).not.toContain('aria-disabled="true"');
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

  const basePreferences = {
    onboardingCompleted: true,
    ageConfirmed18Plus: true,
    energyUnit: 'kcal' as const,
    weightUnit: 'kg' as const,
    leadMetric: 'calories' as const,
    mealSections: ['Breakfast', 'Lunch', 'Dinner'],
    healthNutritionWriteEnabled: false,
    healthWeightReadEnabled: false,
    allowLiveOffLookup: false,
    allowAIProductSearch: false,
    aiModel: 'gpt-4.1-mini',
    aiModelPinnedByUser: false,
    aiConsentAccepted: false,
    packCatalogUrl: null,
    dismissedBundledPackIds: [],
  };

  it('discloses AI product searches separately from barcode lookup', () => {
    const html = renderToStaticMarkup(React.createElement(DataSection, {
      preferences: { ...basePreferences, allowAIProductSearch: true },
    }));
    expect(html).toContain('Open Food Facts, enabled, AI search on');
    expect(html).toContain('AI can send brand and product names to Open Food Facts');
    expect(html).toContain('Allow AI to search Open Food Facts for unmatched products');
    expect(html).toContain('Look up unknown barcodes on Open Food Facts');
  });

  it('renders TargetsSection with a clear Daily calorie target switch, macro presets, and no redundant Use TDEE button', () => {
    const activeHtml = renderToStaticMarkup(
      React.createElement(TargetsSection, {
        goal: {
          id: '00000000-0000-4000-8000-000000000001',
          effective_from_date: '2026-12-10',
          mode: 'lose',
          target_kcal: 2000,
          protein_g: 200,
          carbs_g: 175,
          fat_g: 56,
          fiber_g: 28,
        },
        preferences: basePreferences,
      }),
    );
    expect(activeHtml).toContain('Daily calorie target');
    expect(activeHtml).toContain('role="switch"');
    expect(activeHtml).toContain('aria-checked="true"');
    expect(activeHtml.match(/<[^>]+aria-label="High protein macro preset[^>]+>/)?.[0])
      .toContain('aria-checked="false"');
    expect(activeHtml).toContain('Balanced macro preset (20% protein, 50% carbs, 30% fat)');
    expect(activeHtml).toContain('High protein macro preset (30% protein, 45% carbs, 25% fat)');
    expect(activeHtml).toContain('Low carb macro preset (25% protein, 20% carbs, 55% fat)');
    expect(activeHtml).toContain('Keto macro preset (20% protein, 5% carbs, 75% fat)');
    expect(activeHtml).toContain('Endurance macro preset (20% protein, 60% carbs, 20% fat)');
    expect(activeHtml).toContain('Estimate maintenance calories');
    expect(activeHtml).not.toContain('>TDEE<');
    expect(activeHtml).not.toContain('Save targets to apply this change.');
    expect(activeHtml).not.toContain('Toggle daily calorie limit off');
    expect(activeHtml).not.toContain('Set target to guided maintenance estimate');

    const observeHtml = renderToStaticMarkup(
      React.createElement(TargetsSection, {
        goal: {
          id: '00000000-0000-4000-8000-000000000002',
          effective_from_date: '2026-12-10',
          mode: 'observe',
          target_kcal: null,
          protein_g: null,
          carbs_g: null,
          fat_g: null,
          fiber_g: null,
        },
        preferences: basePreferences,
      }),
    );
    expect(observeHtml).toContain('Observe mode');
    expect(observeHtml).toContain('Keep logging meals without a daily calorie target.');
    expect(observeHtml).toContain('aria-checked="false"');
  });

  it('renders NumericEditor in autoSave mode without a redundant confirm checkmark', () => {
    const html = renderToStaticMarkup(
      React.createElement(NumericEditor, {
        autoSave: true,
        value: '24',
        unit: 'yrs',
        cancelLabel: 'Close keypad',
        clearLabel: 'Clear',
        onChange: () => undefined,
        onClear: () => undefined,
        onCancel: () => undefined,
      }),
    );
    expect(html).toContain('24');
    expect(html).toContain('Close keypad');
    expect(html).not.toContain('Confirm value');
    expect(html).not.toContain('Apply value');
  });

  it('renders PacksSection with a clear HTTPS-required notice for legacy HTTP sources while keeping installed packs intact', () => {
    const legacyPreferences = { ...basePreferences, packCatalogUrl: 'http://legacy.lan:8787/packs-catalog.v1.json' };

    const legacyHtml = renderToStaticMarkup(
      React.createElement(PacksSection, { preferences: legacyPreferences }),
    );
    expect(legacyHtml).toContain('Home Kitchen Pack');
    expect(legacyHtml).toContain('legacy.lan:8787');
    expect(legacyHtml).toContain('Custom food pack catalogs require HTTPS (https://).');
    expect(legacyHtml).toContain('+ Import file');

    const httpsHtml = renderToStaticMarkup(
      React.createElement(PacksSection, {
        preferences: { ...basePreferences, packCatalogUrl: 'https://packs.example.com/packs-catalog.v1.json' },
      }),
    );
    expect(httpsHtml).toContain('packs.example.com');
    expect(httpsHtml).not.toContain('Custom food pack catalogs require HTTPS');
  });

  it('renders ChatGPTConnectionCard model picker as description cards with roving focus, aria-describedby, Auto reset, and OCT bridge copy', () => {
    const html = renderToStaticMarkup(
      React.createElement(ChatGPTConnectionCard, {
        mode: 'chatgpt_oauth',
        statusLabel: 'Connected',
        consentChecked: true,
        onToggleConsent: () => undefined,
        onConnectChatGPT: () => undefined,
        connectingOAuth: false,
        onSaveApiKey: () => undefined,
        models: [
          {
            id: 'gpt-6.3-astra',
            label: 'GPT-6.3-Astra',
            description: 'Our most capable flagship model for complex reasoning.',
            supportsVision: true,
          },
          {
            id: 'gpt-6.2-sol',
            label: 'GPT-6.2-Sol',
            description: 'Fast, cost-effective everyday model.',
            supportsVision: true,
          },
        ],
        selectedModel: 'gpt-6.2-sol',
        modelPinnedByUser: true,
        modelsState: 'loaded',
        onSelectModel: () => undefined,
        onResetModelToAuto: () => undefined,
        onDisconnect: () => undefined,
      }),
    );
    expect(html).toContain('>OCT<');
    expect(html).not.toContain('>DOOP<');
    expect(html).toContain('Use automatic model selection');
    expect(html).toContain('GPT-6.3-Astra');
    expect(html).toContain('Our most capable flagship model for complex reasoning.');
    expect(html).toContain('GPT-6.2-Sol');
    expect(html).toContain('Fast, cost-effective everyday model.');

    const selectedRadio = html.match(/<[^>]+aria-label="GPT-6\.2-Sol"[^>]+>/)?.[0] ?? '';
    const unselectedRadio = html.match(/<[^>]+aria-label="GPT-6\.3-Astra"[^>]+>/)?.[0] ?? '';
    expect(selectedRadio).toContain('aria-checked="true"');
    expect(selectedRadio).toContain('tabindex="0"');
    expect(selectedRadio).toMatch(/aria-describedby="[^"]+"/);
    expect(unselectedRadio).toContain('aria-checked="false"');
    expect(unselectedRadio).toContain('tabindex="-1"');
    expect(unselectedRadio).toMatch(/aria-describedby="[^"]+"/);

    // Keyboard navigation covers Arrows, Home, End, and Space activation for radio cards
    expect(resolveModelRadioKeyIndex('ArrowDown', 0, 3)).toBe(1);
    expect(resolveModelRadioKeyIndex('ArrowDown', 2, 3)).toBe(0);
    expect(resolveModelRadioKeyIndex('ArrowUp', 0, 3)).toBe(2);
    expect(resolveModelRadioKeyIndex('ArrowLeft', 1, 3)).toBe(0);
    expect(resolveModelRadioKeyIndex('ArrowRight', 1, 3)).toBe(2);
    expect(resolveModelRadioKeyIndex('Home', 2, 3)).toBe(0);
    expect(resolveModelRadioKeyIndex('End', 0, 3)).toBe(2);
    expect(resolveModelRadioKeyIndex(' ', 1, 3)).toBe(1);
    expect(resolveModelRadioKeyIndex('Spacebar', 2, 3)).toBe(2);
    expect(resolveModelRadioKeyIndex('Tab', 1, 3)).toBeNull();

    // Auto reset link remains available even when discovery is empty or errored
    const emptyPinnedHtml = renderToStaticMarkup(
      React.createElement(ChatGPTConnectionCard, {
        mode: 'chatgpt_oauth',
        statusLabel: 'Connected',
        consentChecked: true,
        onToggleConsent: () => undefined,
        onConnectChatGPT: () => undefined,
        connectingOAuth: false,
        onSaveApiKey: () => undefined,
        models: [],
        selectedModel: 'gpt-6.3-astra',
        modelPinnedByUser: true,
        modelsState: 'empty',
        onSelectModel: () => undefined,
        onResetModelToAuto: () => undefined,
        onDisconnect: () => undefined,
      }),
    );
    expect(emptyPinnedHtml).toContain('Use automatic model selection');

    // Exercise actual rendered radio onKeyDown wiring, Space pinning on checked Auto model, and focus movement
    capturedRadioPressables.length = 0;
    const selectedModels: string[] = [];
    const focusSpies = [vi.fn(), vi.fn(), vi.fn()];
    renderToStaticMarkup(
      React.createElement(ChatGPTConnectionCard, {
        mode: 'chatgpt_oauth',
        statusLabel: 'Connected',
        consentChecked: true,
        onToggleConsent: () => undefined,
        onConnectChatGPT: () => undefined,
        connectingOAuth: false,
        onSaveApiKey: () => undefined,
        models: [
          { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', description: 'Flagship', supportsVision: true },
          { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', description: 'Everyday', supportsVision: true },
          { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', description: 'Previous flagship', supportsVision: true },
        ],
        selectedModel: 'gpt-6.2-sol',
        modelPinnedByUser: false,
        modelsState: 'loaded',
        onSelectModel: id => selectedModels.push(id),
        onDisconnect: () => undefined,
      }),
    );
    expect(capturedRadioPressables).toHaveLength(3);
    capturedRadioPressables[0]!.ref?.({ focus: focusSpies[0] });
    capturedRadioPressables[1]!.ref?.({ focus: focusSpies[1] });
    capturedRadioPressables[2]!.ref?.({ focus: focusSpies[2] });
    const preventDefault = vi.fn();
    // Space on already-selected Auto model still calls onSelectModel to pin it
    capturedRadioPressables[1]!.onKeyDown?.({ key: ' ', preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(selectedModels).toEqual(['gpt-6.2-sol']);
    expect(focusSpies[1]).toHaveBeenCalledTimes(1);
    // ArrowUp moves selection and focus to index 0
    capturedRadioPressables[1]!.onKeyDown?.({ key: 'ArrowUp', preventDefault });
    expect(selectedModels).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra']);
    expect(focusSpies[0]).toHaveBeenCalledTimes(1);
    // End moves selection and focus to last card (index 2)
    capturedRadioPressables[0]!.onKeyDown?.({ key: 'End', preventDefault });
    expect(selectedModels).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.2-astra']);
    expect(focusSpies[2]).toHaveBeenCalledTimes(1);
  });
});
