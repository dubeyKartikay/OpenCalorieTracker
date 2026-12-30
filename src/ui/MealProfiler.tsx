import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react';
import { Platform, type ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import { generateId } from '../domain';
import { hasMealResult, type MealEntries, type MealSample } from './mealTiming';

const enabled = process.env.EXPO_PUBLIC_PROFILE_INTERACTIONS === '1';
const Probe = enabled && Platform.OS === 'android' && requireOptionalNativeModule('OctFrameProbe')
  ? requireNativeViewManager<ViewProps & { sample: string }>('OctFrameProbe') : null;
let nextId = 0;

type Props = PropsWithChildren<{ screen: MealSample['screen']; open: boolean; entries: MealEntries }>;
const Timing = createContext<((up: number, count?: number) => string[]) | null>(null);
export const useMealTiming = () => useContext(Timing);

export function MealProfiler(props: Props) {
  return enabled ? <Profile {...props} /> : props.children;
}

function Profile({ screen, open, entries, children }: Props) {
  const [sample, setSample] = useState<MealSample | null>(null);
  const begin = useMemo(() => (up: number, count?: number) => {
    const start = performance.now();
    const label = count === undefined ? 'meal-open' : 'meal-add';
    // Supply the same keys that confirmToMeals would otherwise generate.
    // Only the serial number, static label and timing leave JS.
    const keys = Array.from({ length: count ?? 0 }, () => generateId());
    const id = ++nextId;
    console.log(`[interaction] ${screen}-${label} #${id} start`);
    setSample({ id, screen, label, start, up, keys });
    return keys;
  }, [screen]);
  const finished = useRef(0);
  const ready = sample && hasMealResult(sample, open, entries) ? sample : null;
  useLayoutEffect(() => {
    if (!sample || finished.current === sample.id) return;
    const prefix = `[interaction] ${screen}-${sample.label} #${sample.id}`;
    if (ready) {
      finished.current = sample.id;
      const elapsed = performance.now() - sample.start;
      console.log(`${prefix} handler-to-commit ${elapsed.toFixed(1)}ms`);
      return;
    }
    const timeout = setTimeout(() => console.warn(`${prefix} incomplete`), 2000);
    return () => clearTimeout(timeout);
  }, [sample, ready, screen]);
  return <Timing.Provider value={begin}>
    {children}
    {Probe && <Probe pointerEvents="none" accessible={false} style={{ position: 'absolute', width: 1, height: 1 }}
      sample={ready ? `${screen}-${ready.label}:${ready.id}:${Math.trunc(ready.up)}` : ''} />}
  </Timing.Provider>;
}
