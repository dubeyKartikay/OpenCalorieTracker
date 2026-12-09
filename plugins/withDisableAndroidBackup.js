const { withAndroidManifest } = require('@expo/config-plugins');

module.exports = function withDisableAndroidBackup(config) {
  return withAndroidManifest(config, modConfig => {
    const app = modConfig.modResults.manifest.application?.[0];
    if (app) {
      app.$['android:allowBackup'] = 'false';
    }
    return modConfig;
  });
};
