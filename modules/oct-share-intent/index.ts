import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

export interface SharedImagePayload {
  id: string;
  uri: string;
  imageDataUrl: string;
  width: number;
  height: number;
  text?: string | null;
}

export type SharedImageResult =
  | ({ status: 'image' } & SharedImagePayload)
  | { status: 'error'; id: string; message: string };

export interface SharedImageAvailableEvent {
  id: string;
}

interface NativeShareIntentSubscription {
  remove(): void;
}

interface NativeShareIntentModule {
  isAvailable(): boolean;
  consumePendingSharedImageAsync(): Promise<SharedImageResult | null>;
  addListener(
    eventName: 'onSharedImageAvailable',
    listener: (event: SharedImageAvailableEvent) => void,
  ): NativeShareIntentSubscription;
}

function findNativeShareIntentModule(): NativeShareIntentModule | null {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') return null;
  try {
    return requireOptionalNativeModule<NativeShareIntentModule>('OctShareIntent');
  } catch {
    return null;
  }
}

const nativeShareIntent = findNativeShareIntentModule();

export function isNativeShareIntentLinked(): boolean {
  if (!nativeShareIntent) return false;
  try {
    return nativeShareIntent.isAvailable();
  } catch {
    return false;
  }
}

export async function consumePendingSharedImage(): Promise<SharedImageResult | null> {
  if (!nativeShareIntent) return null;
  return nativeShareIntent.consumePendingSharedImageAsync();
}

export interface ShareIntentListeners {
  onAvailable?: (event: SharedImageAvailableEvent) => void;
}

export function subscribeNativeShareIntent(listeners: ShareIntentListeners): () => void {
  if (!nativeShareIntent) return () => {};
  const subs: NativeShareIntentSubscription[] = [];
  if (listeners.onAvailable) {
    subs.push(nativeShareIntent.addListener('onSharedImageAvailable', listeners.onAvailable));
  }
  return () => {
    for (const sub of subs) {
      try {
        sub.remove();
      } catch {
        // Ignore cleanup errors on unmount.
      }
    }
  };
}
