import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import { router, usePathname } from 'expo-router';
import {
  consumePendingSharedImage,
  isNativeShareIntentLinked,
  subscribeNativeShareIntent,
} from '../../../../modules/oct-share-intent';
import { usePreferences } from '../../../app/AppRuntimeContext';
import { setPendingMealInput, setPendingMealNotice } from './pendingMealInput';

/**
 * Listens for OS image share intents (cold start and warm start) and hands them
 * directly into the Today Add Meal composer with the photo pre-attached.
 */
export function SharedPhotoIntakeBridge() {
  const preferences = usePreferences();
  const pathname = usePathname();
  const onboardingCompleted = Boolean(preferences.value?.onboardingCompleted);
  const onboardingCompletedRef = useRef(onboardingCompleted);
  const pathnameRef = useRef(pathname);
  const handledIdsRef = useRef<Set<string>>(new Set());
  const drainingRef = useRef(false);
  const drainAgainRef = useRef(false);

  useEffect(() => {
    onboardingCompletedRef.current = onboardingCompleted;
    pathnameRef.current = pathname;
  }, [onboardingCompleted, pathname]);

  useEffect(() => {
    if (Platform.OS !== 'android' && Platform.OS !== 'ios') return;
    if (!isNativeShareIntentLinked()) return;

    const navigateToTodayIfReady = () => {
      if (!onboardingCompletedRef.current) return;
      const currentPath = pathnameRef.current;
      if (currentPath === '/' || currentPath === '/index') return;
      try {
        if (router.canDismiss()) {
          router.dismissAll();
        }
        router.replace('/(tabs)');
      } catch {
        router.navigate('/(tabs)');
      }
    };

    const drainSharedImage = async () => {
      if (drainingRef.current) {
        drainAgainRef.current = true;
        return;
      }
      drainingRef.current = true;
      try {
        while (true) {
          drainAgainRef.current = false;
          const payload = await consumePendingSharedImage();
          if (payload && payload.imageDataUrl && !handledIdsRef.current.has(payload.id)) {
            handledIdsRef.current.add(payload.id);
            if (handledIdsRef.current.size > 32) {
              const oldest = handledIdsRef.current.values().next().value;
              if (oldest) handledIdsRef.current.delete(oldest);
            }
            setPendingMealInput({
              photo: {
                uri: payload.uri,
                imageDataUrl: payload.imageDataUrl,
                width: payload.width,
                height: payload.height,
              },
              ...(payload.text ? { note: payload.text } : {}),
              returnTab: 'today',
              source: 'share',
            });
            navigateToTodayIfReady();
          }
          if (!drainAgainRef.current) break;
        }
      } catch {
        setPendingMealNotice('This shared photo could not be loaded.');
      } finally {
        drainingRef.current = false;
      }
    };

    void drainSharedImage();

    const unsubscribeNative = subscribeNativeShareIntent({
      onAvailable: () => {
        void drainSharedImage();
      },
      onError: event => {
        setPendingMealNotice(event.message || 'This shared photo could not be loaded.');
        navigateToTodayIfReady();
      },
    });

    const appStateSub = AppState.addEventListener('change', state => {
      if (state === 'active') {
        void drainSharedImage();
      }
    });

    return () => {
      unsubscribeNative();
      appStateSub.remove();
    };
  }, []);

  return null;
}
