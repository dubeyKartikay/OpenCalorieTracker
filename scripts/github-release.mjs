import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const GITHUB_API_BASE = 'https://api.github.com';
const BANNER_START = '<!-- oct-release-banner:start -->';
const BANNER_END = '<!-- oct-release-banner:end -->';

function getToken() {
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  if (!token) throw new Error('Missing GH_TOKEN or GITHUB_TOKEN environment variable.');
  return token;
}

export function upsertReleaseBanner(existingBody, bannerMarkdown) {
  const wrapped = `${BANNER_START}\n${bannerMarkdown.trim()}\n${BANNER_END}`;
  const body = String(existingBody ?? '');
  const pattern = new RegExp(
    `${BANNER_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${BANNER_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
  );
  if (pattern.test(body)) {
    return body.replace(pattern, wrapped);
  }
  const trimmed = body.trim();
  return trimmed ? `${wrapped}\n\n${trimmed}` : wrapped;
}

async function githubRequest(url, { method = 'GET', body, contentType, accept = 'application/vnd.github+json', allow404 = false } = {}) {
  const headers = {
    Authorization: `Bearer ${getToken()}`,
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'OpenCalorieTracker-Release-CI',
  };
  let payload;
  if (body !== undefined) {
    if (contentType) {
      headers['Content-Type'] = contentType;
      payload = body;
    } else {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
  }

  const response = await fetch(url, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(120_000),
  });

  if (allow404 && response.status === 404) {
    return null;
  }

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GitHub API ${method} ${url} failed (HTTP ${response.status}): ${text.slice(0, 400)}`);
  }
  return text ? JSON.parse(text) : {};
}

export async function resolveRemoteTagCommit(repo, tag) {
  const ref = await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`, {
    allow404: true,
  });
  if (!ref) return null;

  let obj = ref.object;
  let hops = 0;
  while (obj?.type === 'tag' && hops < 5) {
    hops += 1;
    const tagObj = await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/git/tags/${encodeURIComponent(obj.sha)}`);
    obj = tagObj?.object;
  }
  if (!obj?.sha || obj.type !== 'commit') {
    throw new Error(`Remote tag "${tag}" did not peel to a commit object.`);
  }
  return obj.sha;
}

export async function findReleaseByTag(repo, tag) {
  const published = await githubRequest(
    `${GITHUB_API_BASE}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
    { allow404: true },
  );
  if (published) return published;

  // Draft releases are not returned by /releases/tags/{tag}; scan /releases fail-closed.
  for (let page = 1; page <= 10; page += 1) {
    const releases = await githubRequest(
      `${GITHUB_API_BASE}/repos/${repo}/releases?per_page=100&page=${page}`,
    );
    if (!Array.isArray(releases) || releases.length === 0) break;
    const match = releases.find((r) => r.tag_name === tag);
    if (match) return match;
    if (releases.length < 100) break;
  }
  return null;
}

async function computeFileSha256(filePath) {
  const bytes = await readFile(filePath);
  return {
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex').toLowerCase(),
  };
}

function assetMatchesSha256(asset, expectedSha256) {
  const digest = String(asset?.digest ?? '').match(/^sha256:([a-f0-9]{64})$/i)?.[1]?.toLowerCase();
  return digest === expectedSha256.toLowerCase();
}

async function verifyTagAndReleaseBinding({ repo, tag, commitSha, apkName }) {
  const remoteTagSha = await resolveRemoteTagCommit(repo, tag);
  if (remoteTagSha && remoteTagSha !== commitSha) {
    throw new Error(`Remote tag "${tag}" already points to ${remoteTagSha}, expected ${commitSha}.`);
  }

  const release = await findReleaseByTag(repo, tag);
  if (!release) {
    return { status: 'absent', remoteTagSha, release: null };
  }

  if (!remoteTagSha && release.target_commitish !== commitSha) {
    throw new Error(
      `Existing draft release "${tag}" has target_commitish="${release.target_commitish}", expected exact commit ${commitSha}.`,
    );
  }

  if (!release.draft) {
    const names = new Set((release.assets ?? []).filter((a) => a.state === 'uploaded').map((a) => a.name));
    if (names.has(apkName) && names.has(`${apkName}.sha256`)) {
      return { status: 'published_complete', remoteTagSha, release };
    }
    throw new Error(
      `Release "${tag}" is already published but missing expected assets (${apkName}, ${apkName}.sha256); refusing to mutate a published release.`,
    );
  }

  return { status: 'draft', remoteTagSha, release };
}

async function syncDraftAssets({ repo, release, filePaths }) {
  if (!release.draft) {
    throw new Error(`Refusing to modify assets on non-draft release id=${release.id} (${release.tag_name}).`);
  }

  const uploadBase = String(release.upload_url ?? '').replace(/\{[^}]*\}$/, '');
  if (!uploadBase) throw new Error(`Release id=${release.id} missing upload_url.`);

  for (const filePath of filePaths) {
    const name = basename(filePath);
    const { bytes, sha256 } = await computeFileSha256(filePath);
    const existing = (release.assets ?? []).find((a) => a.name === name);

    if (existing) {
      if (existing.state === 'uploaded' && assetMatchesSha256(existing, sha256)) {
        console.error(`Reusing existing identical draft asset ${name} (sha256=${sha256}).`);
        continue;
      }
      // Re-verify release is still draft immediately before deleting a stale draft asset.
      const freshRelease = await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/releases/${release.id}`);
      if (!freshRelease.draft) {
        throw new Error(`Release "${release.tag_name}" became published concurrently; refusing to delete asset ${name}.`);
      }
      console.error(`Deleting stale draft asset ${name} (id=${existing.id}) before re-upload...`);
      await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/releases/assets/${existing.id}`, {
        method: 'DELETE',
      });
    }

    const freshRelease = await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/releases/${release.id}`);
    if (!freshRelease.draft) {
      throw new Error(`Release "${release.tag_name}" became published concurrently; refusing to upload asset ${name}.`);
    }

    const contentType = name.endsWith('.apk') ? 'application/vnd.android.package-archive' : 'text/plain; charset=utf-8';
    console.error(`Uploading ${name} (${bytes.length} bytes) to draft release id=${release.id}...`);
    await githubRequest(`${uploadBase}?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      body: bytes,
      contentType,
    });
  }
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
    flags[key] = value;
    i += 1;
  }
  return { command, flags };
}

function requireFlag(flags, name) {
  const value = flags[name]?.trim();
  if (!value) throw new Error(`Missing required flag --${name}`);
  return value;
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));

  if (command === 'preflight') {
    const repo = requireFlag(flags, 'repo');
    const tag = requireFlag(flags, 'tag');
    const commitSha = requireFlag(flags, 'sha');
    const apkName = requireFlag(flags, 'apk-name');

    const result = await verifyTagAndReleaseBinding({ repo, tag, commitSha, apkName });
    process.stdout.write(
      `${JSON.stringify({
        status: result.status,
        alreadyPublished: result.status === 'published_complete',
        remoteTagSha: result.remoteTagSha,
        releaseId: result.release?.id ?? null,
      })}\n`,
    );
    return;
  }

  if (command === 'publish') {
    const repo = requireFlag(flags, 'repo');
    const tag = requireFlag(flags, 'tag');
    const commitSha = requireFlag(flags, 'sha');
    const apkPath = requireFlag(flags, 'apk');
    const sha256Path = requireFlag(flags, 'sha256');
    const banner = requireFlag(flags, 'banner');
    const prerelease = flags.prerelease === 'true';
    const publishPublic = flags['publish-public'] === 'true';
    const makeLatest = flags['make-latest'] === 'true' ? 'true' : 'false';
    const generateNotes = flags['generate-notes'] === 'true';

    const apkName = basename(apkPath);
    const state = await verifyTagAndReleaseBinding({ repo, tag, commitSha, apkName });
    if (state.status === 'published_complete') {
      console.error(`Release "${tag}" is already published with expected assets; nothing to do.`);
      process.stdout.write(`${JSON.stringify({ published: true, releaseId: state.release.id })}\n`);
      return;
    }

    let release = state.release;
    if (!release) {
      let body = upsertReleaseBanner('', banner);
      if (generateNotes) {
        try {
          const generated = await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/releases/generate-notes`, {
            method: 'POST',
            body: {
              tag_name: tag,
              target_commitish: commitSha,
            },
          });
          if (generated?.body) {
            body = upsertReleaseBanner(generated.body, banner);
          }
        } catch (error) {
          console.error(`generate-notes unavailable (${error.message}); using banner body only.`);
        }
      }

      release = await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/releases`, {
        method: 'POST',
        body: {
          tag_name: tag,
          target_commitish: commitSha,
          name: tag,
          body,
          draft: true,
          prerelease,
        },
      });
      console.error(`Created draft GitHub release "${tag}" (id=${release.id}).`);
    } else {
      const updatedBody = upsertReleaseBanner(release.body ?? '', banner);
      release = await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/releases/${release.id}`, {
        method: 'PATCH',
        body: {
          target_commitish: commitSha,
          body: updatedBody,
          prerelease,
        },
      });
      console.error(`Updated draft GitHub release "${tag}" (id=${release.id}) while preserving existing changelog.`);
    }

    await syncDraftAssets({ repo, release, filePaths: [apkPath, sha256Path] });

    if (publishPublic) {
      // Re-verify remote tag right before flipping draft -> published.
      const remoteTagSha = await resolveRemoteTagCommit(repo, tag);
      if (remoteTagSha && remoteTagSha !== commitSha) {
        throw new Error(`Remote tag "${tag}" changed to ${remoteTagSha} before publication (expected ${commitSha}).`);
      }

      release = await githubRequest(`${GITHUB_API_BASE}/repos/${repo}/releases/${release.id}`, {
        method: 'PATCH',
        body: {
          draft: false,
          prerelease,
          make_latest: makeLatest,
        },
      });
      console.error(`Published GitHub release "${tag}" (id=${release.id}, prerelease=${prerelease}, latest=${makeLatest}).`);
    } else {
      console.error(`Kept GitHub release "${tag}" (id=${release.id}) as draft pending Play publication.`);
    }

    process.stdout.write(`${JSON.stringify({ published: publishPublic, releaseId: release.id })}\n`);
    return;
  }

  throw new Error('Usage: node scripts/github-release.mjs <preflight|publish> [--flags]');
}

const isEntryPoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntryPoint) {
  main().catch((error) => {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  });
}
