import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const repository = 'dubeyKartikay/OpenCalorieTracker';
const defaultTarget = 'pixel-7a';

async function getLatestAndroidRelease() {
  let pageUrl = `https://api.github.com/repos/${repository}/releases?per_page=100`;
  let latest;

  while (pageUrl) {
    const response = await fetch(pageUrl, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub could not list releases (HTTP ${response.status}).`);

    for (const release of await response.json()) {
      if (release.draft || !release.published_at || release.published_at <= (latest?.published_at ?? '')) {
        continue;
      }
      const apks = release.assets.filter((asset) => asset.state === 'uploaded' && asset.name.endsWith('.apk'));
      if (apks.length) latest = { ...release, apks };
    }
    pageUrl = response.headers.get('link')?.match(/<([^>]+)>; rel="next"/)?.[1];
  }

  if (!latest) throw new Error('GitHub has no published releases with an Android APK.');
  const apk = latest.apks.find((asset) => asset.name === `OpenCalorieTracker-${latest.tag_name}.apk`)
    ?? (latest.apks.length === 1 ? latest.apks[0] : undefined);
  if (!apk) throw new Error(`${latest.tag_name} has multiple APKs and no universal release APK.`);
  return { tag: latest.tag_name, apk };
}

async function sendRelease(target) {
  const { tag, apk } = await getLatestAndroidRelease();
  if (!/^[a-z\d][a-z\d._-]*\.apk$/i.test(apk.name)) throw new Error('GitHub returned an invalid APK filename.');
  const expectedDigest = apk.digest?.match(/^sha256:([a-f\d]{64})$/i)?.[1].toLowerCase();
  if (!expectedDigest) throw new Error(`GitHub did not provide a SHA-256 digest for ${apk.name}.`);

  const tempDir = await mkdtemp(join(tmpdir(), 'oct-taildrop-'));
  const apkPath = join(tempDir, apk.name);

  try {
    console.log(`Downloading ${apk.name} from ${tag}...`);
    const response = await fetch(apk.browser_download_url, { signal: AbortSignal.timeout(600_000) });
    if (!response.ok || !response.body) throw new Error(`APK download failed (HTTP ${response.status}).`);
    await pipeline(response.body, createWriteStream(apkPath));

    const hash = createHash('sha256');
    for await (const chunk of createReadStream(apkPath)) hash.update(chunk);
    if (hash.digest('hex') !== expectedDigest) throw new Error(`SHA-256 verification failed for ${apk.name}.`);

    console.log(`Verified SHA-256. Sending ${apk.name} to ${target} via Taildrop...`);
    const result = spawnSync('tailscale', ['file', 'cp', apkPath, `${target}:`], { stdio: 'inherit' });
    if (result.error?.code === 'ENOENT') throw new Error('The Tailscale CLI is missing from PATH.');
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Taildrop to ${target} failed. Check that the device is online and available in Taildrop.`);
    console.log(`Sent ${apk.name} to ${target}.`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

const target = process.argv[2] ?? defaultTarget;
try {
  if (process.argv.length > 3 || !/^[a-z\d][a-z\d.-]*$/i.test(target)) {
    throw new Error('Usage: node scripts/taildrop-latest-apk.mjs [tailscale-device-name]');
  }
  await sendRelease(target);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
