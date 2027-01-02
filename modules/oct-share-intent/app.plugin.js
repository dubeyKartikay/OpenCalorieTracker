const { AndroidConfig, createRunOncePlugin, withAndroidManifest } = require('@expo/config-plugins');

const SEND_ACTION = 'android.intent.action.SEND';
const SEND_MULTIPLE_ACTION = 'android.intent.action.SEND_MULTIPLE';
const DEFAULT_CATEGORY = 'android.intent.category.DEFAULT';
const IMAGE_MIME = 'image/*';

function hasImageShareFilter(activity, action) {
  const filters = activity['intent-filter'] ?? [];
  return filters.some(filter =>
    filter.action?.some(item => item.$?.['android:name'] === action) &&
    filter.category?.some(item => item.$?.['android:name'] === DEFAULT_CATEGORY) &&
    filter.data?.some(item => item.$?.['android:mimeType'] === IMAGE_MIME),
  );
}

function ensureImageShareFilter(activity, action) {
  const filters = activity['intent-filter'] ??= [];
  if (!hasImageShareFilter(activity, action)) {
    filters.push({
      action: [{ $: { 'android:name': action } }],
      category: [{ $: { 'android:name': DEFAULT_CATEGORY } }],
      data: [{ $: { 'android:mimeType': IMAGE_MIME } }],
    });
  }
}

function withOctShareIntent(config) {
  return withAndroidManifest(config, mod => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
    mainActivity.$['android:exported'] = 'true';
    ensureImageShareFilter(mainActivity, SEND_ACTION);
    ensureImageShareFilter(mainActivity, SEND_MULTIPLE_ACTION);
    return mod;
  });
}

module.exports = createRunOncePlugin(withOctShareIntent, 'oct-share-intent', '0.1.0');
