const { withSettingsGradle } = require('@expo/config-plugins');

const MARKER = '// oct-frame-probe-autolinking';
const SNIPPET = `${MARKER}
if (System.getenv('EXPO_PUBLIC_PROFILE_INTERACTIONS') == '1') {
  expoAutolinking.searchPaths = (expoAutolinking.searchPaths ?: []) + [new File(rootDir, '../tools/perf-modules').canonicalPath]
}
`;

function injectFrameProbeAutolinking(contents) {
  if (contents.includes(MARKER)) return contents;
  const anchor = 'expoAutolinking.useExpoModules()';
  const index = contents.indexOf(anchor);
  if (index === -1) {
    throw new Error('withFrameProbe: failed to locate expoAutolinking.useExpoModules() in android/settings.gradle');
  }
  return contents.slice(0, index) + SNIPPET + contents.slice(index);
}

function withFrameProbe(config) {
  return withSettingsGradle(config, modConfig => {
    if (modConfig.modResults.language !== 'groovy') {
      throw new Error(`withFrameProbe: unsupported settings.gradle language "${modConfig.modResults.language}"`);
    }
    modConfig.modResults.contents = injectFrameProbeAutolinking(modConfig.modResults.contents);
    return modConfig;
  });
}

withFrameProbe.injectFrameProbeAutolinking = injectFrameProbeAutolinking;
module.exports = withFrameProbe;
