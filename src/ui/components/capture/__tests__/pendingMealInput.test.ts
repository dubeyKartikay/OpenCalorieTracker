import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applySharedImageResult,
  consumePendingMealInput,
  consumePendingMealNotice,
  setPendingMealInput,
  setPendingMealNotice,
  subscribePendingMealInput,
} from '../pendingMealInput';

const samplePhoto = {
  uri: 'file:///cache/oct_shared_1.jpg',
  imageDataUrl: 'data:image/jpeg;base64,aGVsbG8=',
  width: 800,
  height: 600,
};

afterEach(() => {
  consumePendingMealInput('today');
  consumePendingMealInput('history');
  consumePendingMealNotice();
});

describe('pendingMealInput handoff', () => {
  it('delivers OS-shared photos with optional meal and note and notifies live subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = subscribePendingMealInput(listener);

    setPendingMealInput({
      photo: samplePhoto,
      note: 'Had this for breakfast',
      returnTab: 'today',
      source: 'share',
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(consumePendingMealInput('history')).toBeNull();
    expect(consumePendingMealInput('today')).toEqual({
      photo: samplePhoto,
      note: 'Had this for breakfast',
      returnTab: 'today',
      source: 'share',
    });
    expect(consumePendingMealInput('today')).toBeNull();

    unsubscribe();
    setPendingMealInput({ photo: samplePhoto, returnTab: 'today', source: 'share' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('queues and clears one-shot share error notices', () => {
    const listener = vi.fn();
    const unsubscribe = subscribePendingMealInput(listener);

    setPendingMealNotice('This shared photo could not be loaded.');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(consumePendingMealNotice()).toBe('This shared photo could not be loaded.');
    expect(consumePendingMealNotice()).toBeNull();

    setPendingMealNotice('Old error');
    setPendingMealInput({ photo: samplePhoto, returnTab: 'today', source: 'share' });
    expect(consumePendingMealNotice()).toBeNull();

    unsubscribe();
  });

  it('coordinates cold-start, warm-start, onboarding deferral, dedupe, and buffered errors', () => {
    const handled = new Set<string>();

    // Incomplete onboarding: queue photo without hijacking navigation away from /onboarding.
    const deferred = applySharedImageResult(
      { status: 'image', id: 'share_1', ...samplePhoto, text: 'Lunch photo' },
      handled,
      { onboardingCompleted: false, pathname: '/onboarding' },
    );
    expect(deferred).toEqual({ handled: true, shouldNavigateToToday: false });
    expect(consumePendingMealInput('today')).toEqual({
      photo: samplePhoto,
      note: 'Lunch photo',
      returnTab: 'today',
      source: 'share',
    });

    // Duplicate ID is ignored.
    const duplicate = applySharedImageResult(
      { status: 'image', id: 'share_1', ...samplePhoto },
      handled,
      { onboardingCompleted: true, pathname: '/settings' },
    );
    expect(duplicate).toEqual({ handled: false, shouldNavigateToToday: false });
    expect(consumePendingMealInput('today')).toBeNull();

    // Warm start from another screen navigates to Today.
    const fromSettings = applySharedImageResult(
      { status: 'image', id: 'share_2', ...samplePhoto },
      handled,
      { onboardingCompleted: true, pathname: '/settings' },
    );
    expect(fromSettings).toEqual({ handled: true, shouldNavigateToToday: true });
    expect(consumePendingMealInput('today')).toMatchObject({ photo: samplePhoto, source: 'share' });

    // Warm start while already on Today skips navigation.
    const alreadyOnToday = applySharedImageResult(
      { status: 'image', id: 'share_3', ...samplePhoto },
      handled,
      { onboardingCompleted: true, pathname: '/' },
    );
    expect(alreadyOnToday).toEqual({ handled: true, shouldNavigateToToday: false });
    expect(consumePendingMealInput('today')).toMatchObject({ photo: samplePhoto, source: 'share' });

    // Cold-start buffered decode error surfaces as a notice.
    const coldError = applySharedImageResult(
      { status: 'error', id: 'share_4', message: 'This shared photo could not be loaded.' },
      handled,
      { onboardingCompleted: true, pathname: '/history' },
    );
    expect(coldError).toEqual({ handled: true, shouldNavigateToToday: true });
    expect(consumePendingMealNotice()).toBe('This shared photo could not be loaded.');
  });
});
