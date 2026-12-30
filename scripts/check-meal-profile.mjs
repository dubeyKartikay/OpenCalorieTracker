// Pipe one profiling process's logcat stream here, including ReactNativeJS and OctFrame.
import { readFileSync } from 'node:fs';

const samples = new Map();
const failures = [];
for (const line of readFileSync(0, 'utf8').split('\n')) {
  const other = /\[interaction\] (search|progress)-to-commit ([\d.]+) ms/.exec(line);
  if (other && Number(other[2]) >= 100) failures.push(`${other[1]} reached React commit in ${other[2]} ms`);
  const match = /((?:today|history|library)-meal-(?:open|add)) #(\d+) (start|handler-to-commit|release-to-frame|incomplete)(?: ([\d.]+)ms)?/.exec(line);
  if (!match) continue;
  const [, label, id, phase, duration] = match;
  const key = `${label} #${id}`;
  const sample = samples.get(key) ?? {};
  if (phase in sample) failures.push(`${key} duplicate ${phase}`);
  sample[phase] = duration ? Number(duration) : true;
  samples.set(key, sample);
}

if (!samples.size) failures.push('No meal measurements found. Check the build flag and process filter.');
for (const [key, sample] of samples) {
  const commit = sample['handler-to-commit'];
  const frame = sample['release-to-frame'];
  if (!sample.start || sample.incomplete || !Number.isFinite(commit) || !Number.isFinite(frame)) {
    failures.push(`${key} missing start, commit or Android frame`);
    continue;
  }
  console.log(`${key} handler to commit ${commit} ms, release to frame ${frame} ms`);
  if (frame >= 50 || commit >= 50) failures.push(`${key} exceeded the budget`);
}
if (process.argv.includes('--suite')) {
  for (const [label, minimum] of Object.entries({
    'today-meal-open': 2, 'today-meal-add': 2,
    'history-meal-open': 2, 'history-meal-add': 2,
    'library-meal-add': 1,
  })) {
    const count = [...samples.keys()].filter(key => key.startsWith(label + ' #')).length;
    if (count < minimum) failures.push(`${label} expected at least ${minimum} samples, found ${count}`);
  }
}
for (const failure of failures) console.error(failure);
if (failures.length) process.exitCode = 1;
