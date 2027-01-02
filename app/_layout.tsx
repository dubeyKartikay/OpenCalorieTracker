import { useEffect } from 'react';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useFonts } from 'expo-font';
import { Manrope_500Medium, Manrope_600SemiBold, Manrope_700Bold, Manrope_800ExtraBold } from '@expo-google-fonts/manrope';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppRuntimeProvider } from '../src/app/AppRuntimeContext';
import { SharedPhotoIntakeBridge } from '../src/ui/components/capture';
import { colors } from '../src/ui/tokens';

export default function RootLayout() {
  useEffect(() => {
    if (process.env.EXPO_PUBLIC_PROFILE_INTERACTIONS !== '1'
      || typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes?.includes('event')) return;
    // Opt-in release diagnostics. Never log input values or diary content.
    const observer = new PerformanceObserver(list => {
      for (const event of list.getEntries()) {
        if (event.name === 'touchstart' || event.name === 'touchend' || event.name === 'click' || event.name === 'pointerup' || event.duration >= 100) {
          console.log(`[input-event] ${event.name} ${event.duration.toFixed(1)} ms`);
        }
      }
    });
    const options = { type: 'event', durationThreshold: 0 };
    observer.observe(options);
    return () => observer.disconnect();
  }, []);
  // Keep startup responsive while the real font loads, including on slow web connections.
  useFonts({ Manrope: Manrope_500Medium, Manrope_500Medium, Manrope_600SemiBold, Manrope_700Bold, Manrope_800ExtraBold });
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.ground }}><SafeAreaProvider>
      <StatusBar style="light" /><AppRuntimeProvider>
        <SharedPhotoIntakeBridge />
        <Stack screenOptions={{ headerShown: false, animation: 'none', contentStyle: { backgroundColor: colors.ground } }}>
          <Stack.Screen name="(tabs)" /><Stack.Screen name="settings" />
          <Stack.Screen name="barcode" /><Stack.Screen name="chatgpt" />
          <Stack.Screen name="onboarding" /><Stack.Screen name="food" /><Stack.Screen name="meals/new" />
          <Stack.Screen name="meals/[id]" /><Stack.Screen name="meals/batch/[batchId]" />
        </Stack>
      </AppRuntimeProvider>
    </SafeAreaProvider></GestureHandlerRootView>
  );
}
