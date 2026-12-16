const { withAppBuildGradle } = require('@expo/config-plugins');

const VERSION_CODE_MARKER = '// oct-release-version-code';
const SIGNING_CONFIG_MARKER = '// oct-release-signing-config';
const SIGNING_BINDING_MARKER = '// oct-release-signing-binding';
const SIGNING_GUARD_MARKER = '// oct-release-signing-guard';

const SIGNING_CONFIG_SNIPPET = `        ${SIGNING_CONFIG_MARKER}
        release {
            def keystorePath = System.getenv('OCT_UPLOAD_KEYSTORE_PATH') ?: findProperty('octUploadKeystorePath')
            def keystorePassword = System.getenv('OCT_UPLOAD_KEYSTORE_PASSWORD') ?: findProperty('octUploadKeystorePassword')
            def uploadKeyAlias = System.getenv('OCT_UPLOAD_KEY_ALIAS') ?: findProperty('octUploadKeyAlias')
            def uploadKeyPassword = System.getenv('OCT_UPLOAD_KEY_PASSWORD') ?: findProperty('octUploadKeyPassword')
            if (keystorePath && keystorePassword && uploadKeyAlias && uploadKeyPassword) {
                storeFile file(keystorePath)
                storePassword keystorePassword.toString()
                keyAlias uploadKeyAlias.toString()
                keyPassword uploadKeyPassword.toString()
            }
        }`;

const SIGNING_BINDING_SNIPPET = `            ${SIGNING_BINDING_MARKER}
            def octKeystorePath = System.getenv('OCT_UPLOAD_KEYSTORE_PATH') ?: findProperty('octUploadKeystorePath')
            def octKeystorePassword = System.getenv('OCT_UPLOAD_KEYSTORE_PASSWORD') ?: findProperty('octUploadKeystorePassword')
            def octKeyAlias = System.getenv('OCT_UPLOAD_KEY_ALIAS') ?: findProperty('octUploadKeyAlias')
            def octKeyPassword = System.getenv('OCT_UPLOAD_KEY_PASSWORD') ?: findProperty('octUploadKeyPassword')
            def octHasUploadSigning = [octKeystorePath, octKeystorePassword, octKeyAlias, octKeyPassword].every {
                it != null && !it.toString().trim().isEmpty()
            }
            def octAllowDebugRelease = (System.getenv('OCT_ALLOW_DEBUG_RELEASE_SIGNING') ?: findProperty('octAllowDebugReleaseSigning') ?: 'false').toString().toBoolean()
            if (octHasUploadSigning) {
                signingConfig signingConfigs.release
            } else if (octAllowDebugRelease) {
                signingConfig signingConfigs.debug
            }`;

const SIGNING_GUARD_SNIPPET = `
${SIGNING_GUARD_MARKER}
gradle.taskGraph.whenReady { taskGraph ->
    def buildingRelease = taskGraph.allTasks.any { task ->
        task.project == project &&
            task.name.endsWith('Release') &&
            (task.name.startsWith('assemble') || task.name.startsWith('bundle') || task.name.startsWith('package'))
    }
    if (buildingRelease) {
        def keystorePath = System.getenv('OCT_UPLOAD_KEYSTORE_PATH') ?: findProperty('octUploadKeystorePath')
        def keystorePassword = System.getenv('OCT_UPLOAD_KEYSTORE_PASSWORD') ?: findProperty('octUploadKeystorePassword')
        def uploadKeyAlias = System.getenv('OCT_UPLOAD_KEY_ALIAS') ?: findProperty('octUploadKeyAlias')
        def uploadKeyPassword = System.getenv('OCT_UPLOAD_KEY_PASSWORD') ?: findProperty('octUploadKeyPassword')
        def hasUploadSigning = [keystorePath, keystorePassword, uploadKeyAlias, uploadKeyPassword].every {
            it != null && !it.toString().trim().isEmpty()
        }
        def allowDebugRelease = (System.getenv('OCT_ALLOW_DEBUG_RELEASE_SIGNING') ?: findProperty('octAllowDebugReleaseSigning') ?: 'false').toString().toBoolean()
        if (!hasUploadSigning && !allowDebugRelease) {
            throw new GradleException(
                'Release signing credentials are required. Set OCT_UPLOAD_KEYSTORE_PATH, OCT_UPLOAD_KEYSTORE_PASSWORD, ' +
                'OCT_UPLOAD_KEY_ALIAS, and OCT_UPLOAD_KEY_PASSWORD (or set OCT_ALLOW_DEBUG_RELEASE_SIGNING=true for a local debug-signed release test).'
            )
        }
        if (hasUploadSigning && !file(keystorePath).exists()) {
            throw new GradleException("Upload keystore file not found at: \${keystorePath}")
        }
    }
}
`;

function replaceOnceOrThrow(source, pattern, replacer, label) {
  let replaced = false;
  const next = source.replace(pattern, (...args) => {
    replaced = true;
    return replacer(...args);
  });
  if (!replaced) {
    throw new Error(`withReleaseSigning: failed to locate ${label} in android/app/build.gradle`);
  }
  return next;
}

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (mod) => {
    let contents = mod.modResults.contents;

    if (!contents.includes(VERSION_CODE_MARKER)) {
      contents = replaceOnceOrThrow(
        contents,
        /(\n\s*)versionCode\s+(\d+)(\r?\n\s*)versionName\s+"([^"]+)"/,
        (_, indent1, defaultCode, indent2, defaultName) =>
          `${indent1}${VERSION_CODE_MARKER}` +
          `${indent1}versionCode ((System.getenv('OCT_ANDROID_VERSION_CODE') ?: findProperty('octVersionCode') ?: '${defaultCode}') as Integer)` +
          `${indent2}versionName (System.getenv('OCT_ANDROID_VERSION_NAME') ?: findProperty('octVersionName') ?: "${defaultName}").toString()`,
        'defaultConfig versionCode/versionName',
      );
    }

    if (!contents.includes(SIGNING_CONFIG_MARKER)) {
      contents = replaceOnceOrThrow(
        contents,
        /(signingConfigs\s*\{\s*debug\s*\{[\s\S]*?\})/,
        (_, debugBlock) => `${debugBlock}\n${SIGNING_CONFIG_SNIPPET}`,
        'signingConfigs.debug block',
      );
    }

    if (!contents.includes(SIGNING_BINDING_MARKER)) {
      contents = replaceOnceOrThrow(
        contents,
        /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)[ \t]*signingConfig\s+signingConfigs\.debug/,
        (_, prefix) => `${prefix}${SIGNING_BINDING_SNIPPET}`,
        'buildTypes.release signingConfig',
      );
    }

    if (!contents.includes(SIGNING_GUARD_MARKER)) {
      contents = `${contents.trimEnd()}\n${SIGNING_GUARD_SNIPPET}`;
    }

    mod.modResults.contents = contents;
    return mod;
  });
};
