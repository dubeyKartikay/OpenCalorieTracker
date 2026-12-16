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
                def rawKeystoreFile = new File(keystorePath.toString())
                storeFile rawKeystoreFile.isAbsolute() ? rawKeystoreFile : new File(projectRoot, keystorePath.toString())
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
        if (hasUploadSigning) {
            def rawKeystoreFile = new File(keystorePath.toString())
            def resolvedKeystoreFile = rawKeystoreFile.isAbsolute() ? rawKeystoreFile : new File(projectRoot, keystorePath.toString())
            if (!resolvedKeystoreFile.exists()) {
                throw new GradleException("Upload keystore file not found at: \${resolvedKeystoreFile.absolutePath}")
            }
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

function escapeGroovyDoubleQuoted(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$');
}

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (mod) => {
    let contents = mod.modResults.contents;

    const configuredVersionCode = Number(mod.android?.versionCode ?? 1);
    if (!Number.isInteger(configuredVersionCode) || configuredVersionCode < 1 || configuredVersionCode > 2100000000) {
      throw new Error(`withReleaseSigning: invalid expo.android.versionCode (${mod.android?.versionCode})`);
    }
    const configuredVersionName = escapeGroovyDoubleQuoted(mod.version ?? '0.0.0');

    // Always regenerate the managed versionCode/versionName block on every prebuild pass so
    // repeated Expo prebuild runs cannot reset versionCode back to a static literal.
    contents = contents.replace(/\r?\n[ \t]*\/\/ oct-release-version-code(?=\r?\n)/g, '');
    contents = contents.replace(/\r?\n[ \t]*def octResolvedVersionCode =[^\r\n]*/g, '');
    contents = contents.replace(/\r?\n[ \t]*if \(octResolvedVersionCode < 1 \|\| octResolvedVersionCode > 2100000000\) \{ throw new GradleException\([^\r\n]+\) \}/g, '');
    contents = replaceOnceOrThrow(
      contents,
      /(\r?\n[ \t]*)versionCode[ \t]+[^\r\n]+(\r?\n[ \t]*)versionName[ \t]+[^\r\n]+/,
      (_, indent1, indent2) =>
        `${indent1}${VERSION_CODE_MARKER}` +
        `${indent1}def octResolvedVersionCode = ((System.getenv('OCT_ANDROID_VERSION_CODE') ?: findProperty('octVersionCode') ?: '${configuredVersionCode}').toString().trim() as Long)` +
        `${indent1}if (octResolvedVersionCode < 1 || octResolvedVersionCode > 2100000000) { throw new GradleException("Invalid Android versionCode: \${octResolvedVersionCode} (must be 1..2100000000)") }` +
        `${indent1}versionCode (octResolvedVersionCode as Integer)` +
        `${indent2}versionName (System.getenv('OCT_ANDROID_VERSION_NAME') ?: findProperty('octVersionName') ?: "${configuredVersionName}").toString()`,
      'defaultConfig versionCode/versionName',
    );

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
