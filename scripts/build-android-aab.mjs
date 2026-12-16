import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const repoRoot = process.cwd();
const isWindows = process.platform === 'win32';

function runStep(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: isWindows,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

runStep('npx', ['--no-install', 'expo', 'prebuild', '--platform', 'android', '--no-install'], repoRoot);
const gradleWrapper = isWindows ? 'gradlew.bat' : './gradlew';
runStep(gradleWrapper, ['--no-daemon', 'app:bundleRelease'], join(repoRoot, 'android'));
