import { afterEach, describe, expect, it, vi } from 'vitest';
import {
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
});
