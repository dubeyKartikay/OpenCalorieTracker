import { createSign } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const PLAY_API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const PLAY_UPLOAD_BASE = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3';
const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

export function normalizeHex(value) {
  return String(value ?? '').replace(/[^a-f0-9]/gi, '').toLowerCase();
}

export function isDraftAppRestrictionError(message) {
  return /only releases with status draft may be created on draft app/i.test(String(message ?? ''));
}

export function computeMaxVersionCode({ bundles = [], apks = [], tracks = [] }) {
  let maxCode = 0;

  for (const bundle of bundles) {
    const code = Number(bundle?.versionCode ?? 0);
    if (Number.isInteger(code) && code > maxCode) maxCode = code;
  }

  for (const apk of apks) {
    const code = Number(apk?.versionCode ?? 0);
    if (Number.isInteger(code) && code > maxCode) maxCode = code;
  }

  for (const track of tracks) {
    for (const release of track?.releases ?? []) {
      for (const rawCode of release?.versionCodes ?? []) {
        const code = Number(rawCode);
        if (Number.isInteger(code) && code > maxCode) maxCode = code;
      }
    }
  }

  return maxCode;
}

export function pickUniversalApk(generatedApks = [], expectedCertSha256 = '') {
  const candidates = generatedApks.filter((entry) => entry?.generatedUniversalApk?.downloadId);
  if (candidates.length === 0) return null;

  const expected = normalizeHex(expectedCertSha256);
  if (expected) {
    const matched = candidates.find((entry) => normalizeHex(entry.certificateSha256Hash) === expected);
    if (!matched) {
      const seen = candidates.map((entry) => entry.certificateSha256Hash || '(unknown)').join(', ');
      throw new Error(
        `Play generated universal APK(s), but none matched expected SHA-256 ${expected}. Found: ${seen}`,
      );
    }
    return {
      downloadId: matched.generatedUniversalApk.downloadId,
      certificateSha256Hash: matched.certificateSha256Hash ?? '',
    };
  }

  const chosen = candidates[0];
  return {
    downloadId: chosen.generatedUniversalApk.downloadId,
    certificateSha256Hash: chosen.certificateSha256Hash ?? '',
    allCertificates: candidates.map((entry) => entry.certificateSha256Hash ?? ''),
  };
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

export function createServiceAccountJwt(serviceAccount, nowSeconds = Math.floor(Date.now() / 1000)) {
  const tokenUri = serviceAccount.token_uri || DEFAULT_TOKEN_URI;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: PLAY_SCOPE,
      aud: tokenUri,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );

  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(serviceAccount.private_key).toString('base64url');
  return `${signingInput}.${signature}`;
}

async function loadServiceAccount() {
  const inlineJson = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim();
  const filePath = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH?.trim();

  let raw = inlineJson;
  if (!raw && filePath) {
    raw = await readFile(filePath, 'utf8');
  }
  if (!raw) {
    throw new Error(
      'Missing Google Play service account credentials. Set GOOGLE_PLAY_SERVICE_ACCOUNT_JSON or GOOGLE_PLAY_SERVICE_ACCOUNT_PATH.',
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is not valid JSON.');
  }

  if (!parsed?.client_email || !parsed?.private_key) {
    throw new Error('Service account JSON must contain client_email and private_key.');
  }
  return parsed;
}

async function fetchAccessToken(serviceAccount) {
  const tokenUri = serviceAccount.token_uri || DEFAULT_TOKEN_URI;
  const assertion = createServiceAccountJwt(serviceAccount);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  const response = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(30_000),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Google OAuth token exchange failed (HTTP ${response.status}): ${extractGoogleError(text)}`);
  }

  const data = JSON.parse(text);
  if (!data?.access_token) {
    throw new Error('Google OAuth response did not include an access_token.');
  }
  return data.access_token;
}

function extractGoogleError(responseText) {
  try {
    const parsed = JSON.parse(responseText);
    const msg = parsed?.error?.message || parsed?.error_description || parsed?.error;
    if (msg) return String(msg);
  } catch {
    // Fall back to raw truncated body.
  }
  return responseText.slice(0, 400);
}

async function playJsonRequest(accessToken, url, options = {}) {
  const { method = 'GET', body, timeoutMs = 60_000 } = options;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const response = await fetch(url, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  if (!response.ok) {
    const err = new Error(`Google Play API ${method} failed (HTTP ${response.status}): ${extractGoogleError(text)}`);
    err.status = response.status;
    err.responseBody = text;
    throw err;
  }

  return text ? JSON.parse(text) : {};
}

async function createEdit(accessToken, packageName) {
  const edit = await playJsonRequest(
    accessToken,
    `${PLAY_API_BASE}/applications/${encodeURIComponent(packageName)}/edits`,
    { method: 'POST', body: {} },
  );
  if (!edit?.id) throw new Error('Google Play API did not return an edit id.');
  return edit.id;
}

async function deleteEditQuietly(accessToken, packageName, editId) {
  try {
    await playJsonRequest(
      accessToken,
      `${PLAY_API_BASE}/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}`,
      { method: 'DELETE' },
    );
  } catch {
    // Best-effort cleanup of uncommitted edit.
  }
}

async function fetchNextVersionCode({ packageName, minVersionCode }) {
  const serviceAccount = await loadServiceAccount();
  const accessToken = await fetchAccessToken(serviceAccount);
  const editId = await createEdit(accessToken, packageName);

  try {
    const encodedPkg = encodeURIComponent(packageName);
    const encodedEdit = encodeURIComponent(editId);

    const [bundlesRes, apksRes, tracksRes] = await Promise.all([
      playJsonRequest(accessToken, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/bundles`),
      playJsonRequest(accessToken, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/apks`),
      playJsonRequest(accessToken, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/tracks`),
    ]);

    const maxPlayCode = computeMaxVersionCode({
      bundles: bundlesRes.bundles ?? [],
      apks: apksRes.apks ?? [],
      tracks: tracksRes.tracks ?? [],
    });
    const nextCode = Math.max(minVersionCode, maxPlayCode + 1);
    console.error(
      `Google Play max versionCode=${maxPlayCode}, minimum=${minVersionCode} -> selected versionCode=${nextCode}`,
    );
    return nextCode;
  } finally {
    await deleteEditQuietly(accessToken, packageName, editId);
  }
}

async function uploadBundleAndAssignTrack({
  accessToken,
  packageName,
  aabPath,
  track,
  status,
  releaseName,
}) {
  const encodedPkg = encodeURIComponent(packageName);
  const aabBytes = await readFile(aabPath);
  if (aabBytes.length === 0) throw new Error(`AAB file is empty: ${aabPath}`);

  const editId = await createEdit(accessToken, packageName);
  const encodedEdit = encodeURIComponent(editId);
  let committed = false;

  try {
    console.error(`Uploading ${aabPath} (${(aabBytes.length / (1024 * 1024)).toFixed(2)} MiB) to Google Play...`);
    const uploadResponse = await fetch(
      `${PLAY_UPLOAD_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/bundles?uploadType=media`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/octet-stream',
        },
        body: aabBytes,
        signal: AbortSignal.timeout(600_000),
      },
    );

    const uploadText = await uploadResponse.text();
    if (!uploadResponse.ok) {
      throw new Error(
        `Google Play bundle upload failed (HTTP ${uploadResponse.status}): ${extractGoogleError(uploadText)}`,
      );
    }

    const bundle = JSON.parse(uploadText);
    const versionCode = Number(bundle?.versionCode);
    if (!Number.isInteger(versionCode) || versionCode <= 0) {
      throw new Error('Google Play bundle upload did not return a valid versionCode.');
    }
    console.error(`Uploaded bundle versionCode=${versionCode} (sha256=${bundle.sha256 ?? 'n/a'}).`);

    const requestedStatus = status === 'auto' ? 'completed' : status;
    let appliedStatus = requestedStatus;

    const assignAndCommit = async (releaseStatus) => {
      const release = {
        versionCodes: [String(versionCode)],
        status: releaseStatus,
      };
      if (releaseName) release.name = releaseName;

      await playJsonRequest(
        accessToken,
        `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/tracks/${encodeURIComponent(track)}`,
        {
          method: 'PUT',
          body: { track, releases: [release] },
        },
      );

      await playJsonRequest(
        accessToken,
        `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}:commit`,
        { method: 'POST' },
      );
    };

    try {
      await assignAndCommit(requestedStatus);
    } catch (error) {
      if (status === 'auto' && isDraftAppRestrictionError(error.message)) {
        console.error(
          'Google Play reported that this app is still in draft state; retrying track assignment with status="draft".',
        );
        appliedStatus = 'draft';
        await assignAndCommit('draft');
      } else {
        throw error;
      }
    }

    committed = true;
    console.error(`Committed versionCode=${versionCode} to track="${track}" with status="${appliedStatus}".`);
    return { versionCode, appliedStatus };
  } finally {
    if (!committed) {
      await deleteEditQuietly(accessToken, packageName, editId);
    }
  }
}

async function waitForAndDownloadUniversalApk({
  accessToken,
  packageName,
  versionCode,
  outPath,
  expectedCertSha256,
  timeoutSeconds = 240,
}) {
  const encodedPkg = encodeURIComponent(packageName);
  const deadline = Date.now() + timeoutSeconds * 1000;
  let attempt = 0;
  let selected = null;

  while (Date.now() < deadline) {
    attempt += 1;
    try {
      const response = await playJsonRequest(
        accessToken,
        `${PLAY_API_BASE}/applications/${encodedPkg}/generatedApks/${versionCode}`,
      );
      selected = pickUniversalApk(response.generatedApks ?? [], expectedCertSha256);
      if (selected) break;
      console.error(`Waiting for Google Play to generate universal APK (attempt ${attempt})...`);
    } catch (error) {
      if (error.status !== 404 && error.status !== 429 && (error.status < 500 || error.status >= 600)) {
        throw error;
      }
      console.error(`generatedApks not ready yet (attempt ${attempt}, HTTP ${error.status}): ${error.message}`);
    }

    const delayMs = Math.min(3000 * Math.pow(1.4, attempt - 1), 15_000);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  if (!selected) {
    throw new Error(
      `Timed out after ${timeoutSeconds}s waiting for Google Play to generate a signed universal APK for versionCode=${versionCode}.`,
    );
  }

  if (selected.allCertificates && selected.allCertificates.length > 1) {
    console.error(
      `Google Play returned multiple signing certificates (${selected.allCertificates.join(', ')}); using ${selected.certificateSha256Hash}.`,
    );
  }

  const downloadUrl = `${PLAY_API_BASE}/applications/${encodedPkg}/generatedApks/${versionCode}/downloads/${encodeURIComponent(selected.downloadId)}:download?alt=media`;
  console.error(`Downloading Play-signed universal APK for versionCode=${versionCode}...`);

  const response = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(600_000),
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => '');
    throw new Error(
      `Failed to download Play-signed universal APK (HTTP ${response.status}): ${extractGoogleError(errText)}`,
    );
  }

  const tmpPath = `${outPath}.tmp`;
  try {
    await pipeline(response.body, createWriteStream(tmpPath));
    const fh = await open(tmpPath, 'r');
    try {
      const header = Buffer.alloc(4);
      const { bytesRead } = await fh.read(header, 0, 4, 0);
      if (bytesRead < 4 || header[0] !== 0x50 || header[1] !== 0x4b || header[2] !== 0x03 || header[3] !== 0x04) {
        throw new Error('Downloaded Play universal APK is not a valid ZIP/APK archive.');
      }
    } finally {
      await fh.close();
    }
    await rename(tmpPath, outPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }

  console.error(
    `Saved Play-signed universal APK to ${outPath} (cert SHA-256: ${selected.certificateSha256Hash || 'n/a'}).`,
  );
  return selected;
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const key = token.slice(2);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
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

  if (command === 'next-version-code') {
    const packageName = requireFlag(flags, 'package');
    const minVersionCode = Number(flags['min-version-code'] ?? '1');
    if (!Number.isInteger(minVersionCode) || minVersionCode < 1) {
      throw new Error('--min-version-code must be a positive integer.');
    }
    const nextCode = await fetchNextVersionCode({ packageName, minVersionCode });
    process.stdout.write(`${nextCode}\n`);
    return;
  }

  if (command === 'publish-and-fetch-apk') {
    const packageName = requireFlag(flags, 'package');
    const aabPath = requireFlag(flags, 'aab');
    const outPath = requireFlag(flags, 'out');
    const track = flags.track?.trim() || 'internal';
    const status = flags.status?.trim() || 'draft';
    if (!['draft', 'completed', 'auto'].includes(status)) {
      throw new Error('--status must be one of: draft, completed, auto');
    }
    const releaseName = flags['release-name']?.trim() || '';
    const expectedCertSha256 = flags['expected-cert-sha256']?.trim() || '';
    const timeoutSeconds = Number(flags['timeout-seconds'] ?? '240');
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new Error('--timeout-seconds must be a positive number.');
    }

    const serviceAccount = await loadServiceAccount();
    const accessToken = await fetchAccessToken(serviceAccount);
    const { versionCode, appliedStatus } = await uploadBundleAndAssignTrack({
      accessToken,
      packageName,
      aabPath,
      track,
      status,
      releaseName,
    });
    const downloaded = await waitForAndDownloadUniversalApk({
      accessToken,
      packageName,
      versionCode,
      outPath,
      expectedCertSha256,
      timeoutSeconds,
    });

    process.stdout.write(
      `${JSON.stringify({
        packageName,
        versionCode,
        track,
        status: appliedStatus,
        certificateSha256Hash: downloaded.certificateSha256Hash,
        outPath,
      })}\n`,
    );
    return;
  }

  if (command === 'fetch-apk') {
    const packageName = requireFlag(flags, 'package');
    const versionCode = Number(requireFlag(flags, 'version-code'));
    if (!Number.isInteger(versionCode) || versionCode < 1) {
      throw new Error('--version-code must be a positive integer.');
    }
    const outPath = requireFlag(flags, 'out');
    const expectedCertSha256 = flags['expected-cert-sha256']?.trim() || '';
    const timeoutSeconds = Number(flags['timeout-seconds'] ?? '240');

    const serviceAccount = await loadServiceAccount();
    const accessToken = await fetchAccessToken(serviceAccount);
    const downloaded = await waitForAndDownloadUniversalApk({
      accessToken,
      packageName,
      versionCode,
      outPath,
      expectedCertSha256,
      timeoutSeconds,
    });

    process.stdout.write(
      `${JSON.stringify({
        packageName,
        versionCode,
        certificateSha256Hash: downloaded.certificateSha256Hash,
        outPath,
      })}\n`,
    );
    return;
  }

  throw new Error(
    'Usage: node scripts/play-release.mjs <next-version-code|publish-and-fetch-apk|fetch-apk> [--flags]',
  );
}

const isEntryPoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntryPoint) {
  main().catch((error) => {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  });
}
