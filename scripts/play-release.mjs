import { spawnSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const PLAY_API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const PLAY_UPLOAD_BASE = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3';
const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const MAX_VERSION_CODE = 2_100_000_000;
const MAX_TIMEOUT_SECONDS = 3_600;

class FatalPlayError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'FatalPlayError';
    this.fatal = true;
    this.status = status;
  }
}

export function normalizeHex(value) {
  return String(value ?? '').replace(/[^a-f0-9]/gi, '').toLowerCase();
}

export function validatePackageName(value) {
  const pkg = String(value ?? '').trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(pkg)) {
    throw new Error(`Invalid Android package name: "${pkg}"`);
  }
  return pkg;
}

export function parseVersionCode(raw, flagName = '--version-code') {
  const str = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(str)) {
    throw new Error(`${flagName} must be a positive integer between 1 and ${MAX_VERSION_CODE}.`);
  }
  const value = Number(str);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_VERSION_CODE) {
    throw new Error(`${flagName} must be between 1 and ${MAX_VERSION_CODE} (got ${str}).`);
  }
  return value;
}

export function parseTimeoutSeconds(raw, defaultValue = 240) {
  if (raw === undefined || raw === '') return defaultValue;
  const str = String(raw).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new Error(`--timeout-seconds must be a positive finite number up to ${MAX_TIMEOUT_SECONDS}.`);
  }
  const value = Number(str);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_SECONDS) {
    throw new Error(`--timeout-seconds must be between 1 and ${MAX_TIMEOUT_SECONDS} (got ${str}).`);
  }
  return value;
}

export function parseOptionalSha256(raw, flagName) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const hex = normalizeHex(trimmed);
  if (!/^[a-f0-9]{64}$/.test(hex)) {
    throw new Error(`${flagName} must be a valid 64-hex-character SHA-256 fingerprint.`);
  }
  return hex;
}

export function isDraftAppRestrictionError(message) {
  return /only releases with status draft may be created on draft app/i.test(String(message ?? ''));
}

export function isChangesAlreadyInReviewError(message, responseBody = '') {
  const combined = `${message ?? ''}\n${responseBody ?? ''}`;
  return /CHANGES_ALREADY_IN_REVIEW|already have changes in review/i.test(combined);
}

export function resolveReleasePlan({
  bundles = [],
  apks = [],
  tracks = [],
  targetTrack,
  releaseName,
  tagPrefix,
  minVersionCode,
}) {
  let matching = null;
  for (const trackObj of tracks) {
    const trackName = trackObj?.track ?? '';
    for (const release of trackObj?.releases ?? []) {
      const name = String(release?.name ?? '');
      const codes = (release?.versionCodes ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (codes.length === 0) continue;

      if (releaseName && name === releaseName) {
        if (trackName === targetTrack) {
          matching = {
            found: true,
            versionCode: Math.max(...codes),
            track: trackName,
            status: release.status ?? 'draft',
            releaseName: name,
          };
        }
      } else if (tagPrefix && name.startsWith(tagPrefix)) {
        throw new FatalPlayError(
          `Google Play already has a release for tag prefix "${tagPrefix}" with a different commit (${name}, versionCode=${Math.max(...codes)}, track=${trackName}). Refusing to upload a conflicting build under the same tag.`,
        );
      }
    }
  }

  if (matching) {
    return matching;
  }

  const maxPlayCode = computeMaxVersionCode({ bundles, apks, tracks });
  const nextCode = Math.max(minVersionCode, maxPlayCode + 1);
  if (nextCode > MAX_VERSION_CODE) {
    throw new FatalPlayError(
      `Allocated versionCode (${nextCode}) exceeds Google Play's maximum allowed versionCode (${MAX_VERSION_CODE}).`,
    );
  }
  return {
    found: false,
    versionCode: nextCode,
    maxPlayVersionCode: maxPlayCode,
    track: targetTrack,
    status: 'new',
    releaseName,
  };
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
      throw new FatalPlayError(
        `Play generated universal APK(s), but none matched expected SHA-256 ${expected}. Observed certificates: ${seen}`,
      );
    }
    return {
      downloadId: matched.generatedUniversalApk.downloadId,
      certificateSha256Hash: matched.certificateSha256Hash ?? '',
      allCertificates: candidates.map((entry) => entry.certificateSha256Hash ?? ''),
    };
  }

  const chosen = candidates[0];
  return {
    downloadId: chosen.generatedUniversalApk.downloadId,
    certificateSha256Hash: chosen.certificateSha256Hash ?? '',
    allCertificates: candidates.map((entry) => entry.certificateSha256Hash ?? ''),
  };
}

export function mergeDraftReleaseIntoTrack(existingReleases = [], newRelease, { replaceDraft = false } = {}) {
  const targetCode = String(newRelease.versionCodes[0]);
  const inProgress = existingReleases.find((release) => release?.status === 'inProgress');
  if (inProgress) {
    throw new FatalPlayError(
      `Track currently has an active staged rollout (status="inProgress", versionCodes=${(inProgress.versionCodes ?? []).join(',')}). Resolve or complete it before uploading via CI.`,
    );
  }

  const preserved = [];
  for (const release of existingReleases) {
    if (!release) continue;
    const codes = (release.versionCodes ?? []).map(String);
    if (release.status === 'draft') {
      if (codes.includes(targetCode)) {
        continue;
      }
      if (!replaceDraft) {
        throw new FatalPlayError(
          `Track already has an existing draft release (versionCodes=${codes.join(',')}, name=${release.name ?? 'unnamed'}). Finish or discard it in Play Console, or pass --replace-draft true.`,
        );
      }
      continue;
    }
    preserved.push(release);
  }

  return [...preserved, newRelease];
}

export function buildPromotedTrackReleases(existingReleases = [], versionCode, releaseName) {
  const targetCode = String(versionCode);
  const inProgress = existingReleases.find((release) => release?.status === 'inProgress');
  if (inProgress) {
    throw new FatalPlayError(
      `Cannot promote versionCode=${targetCode} while an active staged rollout (status="inProgress", versionCodes=${(inProgress.versionCodes ?? []).join(',')}) is present on this track.`,
    );
  }

  const alreadyCompleted = existingReleases.find(
    (release) => release?.status === 'completed' && (release.versionCodes ?? []).map(String).includes(targetCode),
  );
  if (alreadyCompleted) {
    return { alreadyCompleted: true, releases: existingReleases };
  }

  const matchingDraft = existingReleases.find(
    (release) => release?.status === 'draft' && (release.versionCodes ?? []).map(String).includes(targetCode),
  );
  if (!matchingDraft) {
    throw new FatalPlayError(
      `Cannot promote versionCode=${targetCode}: no matching draft release was found on this track.`,
    );
  }

  const promoted = {
    ...matchingDraft,
    versionCodes: [targetCode],
    status: 'completed',
  };
  if (releaseName) promoted.name = releaseName;

  const remainingDrafts = existingReleases.filter(
    (release) => release?.status === 'draft' && release !== matchingDraft,
  );
  return { alreadyCompleted: false, releases: [promoted, ...remainingDrafts] };
}

export function parseApksignerOutput(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  const schemes = {
    v1: false,
    v2: false,
    v3: false,
    v31: false,
    v32: false,
    v4: false,
  };

  const signers = [];
  let currentSigner = null;

  const flushSigner = () => {
    if (currentSigner && (currentSigner.sha256 || currentSigner.algorithm || currentSigner.dn)) {
      signers.push(currentSigner);
    }
    currentSigner = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^Verified using v1 scheme\b.*:\s*true$/i.test(line)) schemes.v1 = true;
    else if (/^Verified using v2 scheme\b.*:\s*true$/i.test(line)) schemes.v2 = true;
    else if (/^Verified using v3 scheme\b.*:\s*true$/i.test(line)) schemes.v3 = true;
    else if (/^Verified using v3\.1 scheme\b.*:\s*true$/i.test(line)) schemes.v31 = true;
    else if (/^Verified using v3\.2 scheme\b.*:\s*true$/i.test(line)) schemes.v32 = true;
    else if (/^Verified using v4 scheme\b.*:\s*true$/i.test(line)) schemes.v4 = true;

    const sectionMatch = line.match(/^(V3\.2\s+Hybrid\s+(?:Classical|PQC)\s+Signer|Signer\s+#\d+)\b/i);
    if (sectionMatch) {
      const label = sectionMatch[1];
      if (!currentSigner || currentSigner.label !== label) {
        flushSigner();
        currentSigner = {
          label,
          dn: '',
          sha256: '',
          algorithm: '',
          keySizeBits: null,
        };
      }
    }

    const dnMatch = line.match(/certificate DN:\s*(.+)$/i);
    if (dnMatch) {
      if (!currentSigner) currentSigner = { label: 'Signer', dn: '', sha256: '', algorithm: '', keySizeBits: null };
      currentSigner.dn = dnMatch[1].trim();
      continue;
    }

    const sha256Match = line.match(/certificate SHA-256 digest:\s*([a-f0-9:]+)/i);
    if (sha256Match) {
      if (!currentSigner) currentSigner = { label: 'Signer', dn: '', sha256: '', algorithm: '', keySizeBits: null };
      currentSigner.sha256 = normalizeHex(sha256Match[1]);
      continue;
    }

    const algMatch = line.match(/key algorithm:\s*(.+)$/i);
    if (algMatch) {
      if (!currentSigner) currentSigner = { label: 'Signer', dn: '', sha256: '', algorithm: '', keySizeBits: null };
      currentSigner.algorithm = algMatch[1].trim();
      continue;
    }

    const sizeMatch = line.match(/key size \(bits\):\s*(\d+)/i);
    if (sizeMatch) {
      if (!currentSigner) currentSigner = { label: 'Signer', dn: '', sha256: '', algorithm: '', keySizeBits: null };
      currentSigner.keySizeBits = Number(sizeMatch[1]);
    }
  }
  flushSigner();

  return { schemes, signers };
}

export function validateParsedApksigner(parsed, {
  requireHybridV32 = true,
  expectedClassicalSha256 = '',
  expectedPqcSha256 = '',
} = {}) {
  const { schemes, signers } = parsed;

  if (!schemes.v2 && !schemes.v3 && !schemes.v31) {
    throw new Error('APK is missing a classical fallback signature (expected v2, v3, or v3.1 verification).');
  }

  for (const signer of signers) {
    if (/CN\s*=\s*Android Debug/i.test(signer.dn)) {
      throw new Error(`APK is signed with a debug certificate (${signer.dn}).`);
    }
  }

  const pqcSigners = signers.filter(
    (signer) => /\bML-DSA\b/i.test(signer.algorithm) || /\bPQC\b/i.test(signer.label),
  );
  const classicalSigners = signers.filter(
    (signer) => /^(RSA|EC|ECDSA)$/i.test(signer.algorithm) || /\bClassical\b/i.test(signer.label),
  );

  if (requireHybridV32) {
    if (!schemes.v32) {
      throw new Error(
        'APK failed post-quantum hybrid signing gate: APK Signature Scheme v3.2 was NOT verified. Ensure quantum-ready hybrid signing is enabled in Google Play App Signing.',
      );
    }
    if (pqcSigners.length === 0) {
      throw new Error(
        'APK verified v3.2 scheme, but no ML-DSA post-quantum signer certificate was reported by apksigner.',
      );
    }
    if (classicalSigners.length === 0) {
      throw new Error(
        'APK verified v3.2 scheme, but no classical fallback signer certificate was reported by apksigner.',
      );
    }
  }

  for (const signer of classicalSigners) {
    if (/^RSA$/i.test(signer.algorithm) && signer.keySizeBits !== null && signer.keySizeBits < 2048) {
      throw new Error(`Classical RSA signer key size is too small (${signer.keySizeBits} bits).`);
    }
  }

  const expectedClassical = normalizeHex(expectedClassicalSha256);
  if (expectedClassical) {
    const matched = (classicalSigners.length > 0 ? classicalSigners : signers).some(
      (signer) => signer.sha256 === expectedClassical,
    );
    if (!matched) {
      const observed = signers.map((s) => `${s.label}(${s.algorithm || 'unknown'}):${s.sha256}`).join(', ');
      throw new Error(
        `Classical signer SHA-256 mismatch. Expected ${expectedClassical}; observed: ${observed}`,
      );
    }
  }

  const expectedPqc = normalizeHex(expectedPqcSha256);
  if (expectedPqc) {
    const matched = pqcSigners.some((signer) => signer.sha256 === expectedPqc);
    if (!matched) {
      const observed = pqcSigners.map((s) => `${s.label}(${s.algorithm || 'unknown'}):${s.sha256}`).join(', ') || '(none)';
      throw new Error(`Post-quantum ML-DSA signer SHA-256 mismatch. Expected ${expectedPqc}; observed: ${observed}`);
    }
  }

  return {
    schemes,
    classicalSha256s: classicalSigners.map((s) => s.sha256).filter(Boolean),
    pqcSha256s: pqcSigners.map((s) => s.sha256).filter(Boolean),
    allSigners: signers,
  };
}

export function parseAapt2Badging(stdout) {
  const match = String(stdout ?? '').match(/package:\s+name='([^']+)'\s+versionCode='(\d+)'(?:\s+versionName='([^']*)')?/);
  if (!match) {
    throw new Error('Could not parse package name and versionCode from aapt2 dump badging output.');
  }
  return {
    packageName: match[1],
    versionCode: Number(match[2]),
    versionName: match[3] ?? '',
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

function extractGoogleError(responseText) {
  try {
    const parsed = JSON.parse(responseText);
    const msg = parsed?.error?.message || parsed?.error_description || parsed?.error;
    if (msg) return String(msg);
  } catch {
    // Fall back to truncated raw body.
  }
  return String(responseText ?? '').slice(0, 400);
}

function createTokenManager(serviceAccount) {
  let cachedToken = null;
  let expiresAtMs = 0;

  return {
    async getToken({ forceRefresh = false } = {}) {
      if (!forceRefresh && cachedToken && Date.now() < expiresAtMs) {
        return cachedToken;
      }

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
        throw new FatalPlayError(
          `Google OAuth token exchange failed (HTTP ${response.status}): ${extractGoogleError(text)}`,
          response.status,
        );
      }

      const data = JSON.parse(text);
      if (!data?.access_token) {
        throw new FatalPlayError('Google OAuth response did not include an access_token.');
      }

      const expiresInSeconds = Number(data.expires_in);
      const ttlMs = Number.isFinite(expiresInSeconds) && expiresInSeconds > 120
        ? (expiresInSeconds - 60) * 1000
        : 30 * 60 * 1000;

      cachedToken = data.access_token;
      expiresAtMs = Date.now() + ttlMs;
      return cachedToken;
    },
  };
}

function isTransientNetworkError(error) {
  if (!error || error.fatal) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  if (error instanceof TypeError) return true;
  const code = error.cause?.code || error.code;
  return ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(
    code,
  );
}

async function playJsonRequest(tokenManager, url, options = {}) {
  const { method = 'GET', body, timeoutMs = 60_000, allowAuthRetry = method === 'GET' } = options;

  const attemptRequest = async (forceRefresh) => {
    const accessToken = await tokenManager.getToken({ forceRefresh });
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
  };

  try {
    return await attemptRequest(false);
  } catch (error) {
    if (allowAuthRetry && error.status === 401) {
      console.error('Google Play API returned HTTP 401 on read; refreshing OAuth token and retrying once...');
      return attemptRequest(true);
    }
    throw error;
  }
}

async function createEdit(tokenManager, packageName) {
  const edit = await playJsonRequest(
    tokenManager,
    `${PLAY_API_BASE}/applications/${encodeURIComponent(packageName)}/edits`,
    { method: 'POST', body: {} },
  );
  if (!edit?.id) throw new FatalPlayError('Google Play API did not return an edit id.');
  return edit.id;
}

async function deleteEditQuietly(tokenManager, packageName, editId) {
  try {
    await playJsonRequest(
      tokenManager,
      `${PLAY_API_BASE}/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}`,
      { method: 'DELETE', allowAuthRetry: false },
    );
  } catch {
    // Best-effort cleanup of uncommitted edit.
  }
}

async function getTrackReleases(tokenManager, packageName, editId, track) {
  try {
    const res = await playJsonRequest(
      tokenManager,
      `${PLAY_API_BASE}/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(track)}`,
    );
    return res.releases ?? [];
  } catch (error) {
    if (error.status === 404) return [];
    throw error;
  }
}

async function commitEditSafely(tokenManager, packageName, editId) {
  const encodedPkg = encodeURIComponent(packageName);
  const encodedEdit = encodeURIComponent(editId);
  try {
    await playJsonRequest(
      tokenManager,
      `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`,
      { method: 'POST', allowAuthRetry: false },
    );
  } catch (error) {
    if (isChangesAlreadyInReviewError(error.message, error.responseBody)) {
      throw new FatalPlayError(
        'Google Play rejected edits.commit with CHANGES_ALREADY_IN_REVIEW (changesInReviewBehavior=ERROR_IF_IN_REVIEW). ' +
          'Wait for the current Play Console review to finish, then rerun this workflow.',
        error.status,
      );
    }
    throw error;
  }
}

async function checkVersionCommittedOnTrack(tokenManager, packageName, track, versionCode) {
  const editId = await createEdit(tokenManager, packageName);
  try {
    const releases = await getTrackReleases(tokenManager, packageName, editId, track);
    return releases.some((release) => (release.versionCodes ?? []).map(String).includes(String(versionCode)));
  } finally {
    await deleteEditQuietly(tokenManager, packageName, editId);
  }
}

async function planReleaseOnPlay({ packageName, targetTrack, releaseName, tagPrefix, minVersionCode }) {
  const serviceAccount = await loadServiceAccount();
  const tokenManager = createTokenManager(serviceAccount);
  const editId = await createEdit(tokenManager, packageName);

  try {
    const encodedPkg = encodeURIComponent(packageName);
    const encodedEdit = encodeURIComponent(editId);

    const [bundlesRes, apksRes, tracksRes] = await Promise.all([
      playJsonRequest(tokenManager, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/bundles`),
      playJsonRequest(tokenManager, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/apks`),
      playJsonRequest(tokenManager, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/tracks`),
    ]);

    const plan = resolveReleasePlan({
      bundles: bundlesRes.bundles ?? [],
      apks: apksRes.apks ?? [],
      tracks: tracksRes.tracks ?? [],
      targetTrack,
      releaseName,
      tagPrefix,
      minVersionCode,
    });
    if (plan.found) {
      console.error(
        `Found existing Google Play release "${plan.releaseName}" (versionCode=${plan.versionCode}, track=${plan.track}, status=${plan.status}); resuming without rebuilding.`,
      );
    } else {
      console.error(
        `Google Play max versionCode=${plan.maxPlayVersionCode}, minimum=${minVersionCode} -> allocated versionCode=${plan.versionCode}`,
      );
    }
    return plan;
  } finally {
    await deleteEditQuietly(tokenManager, packageName, editId);
  }
}

async function fetchNextVersionCode({ packageName, minVersionCode }) {
  const serviceAccount = await loadServiceAccount();
  const tokenManager = createTokenManager(serviceAccount);
  const editId = await createEdit(tokenManager, packageName);

  try {
    const encodedPkg = encodeURIComponent(packageName);
    const encodedEdit = encodeURIComponent(editId);

    const [bundlesRes, apksRes, tracksRes] = await Promise.all([
      playJsonRequest(tokenManager, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/bundles`),
      playJsonRequest(tokenManager, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/apks`),
      playJsonRequest(tokenManager, `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/tracks`),
    ]);

    const maxPlayCode = computeMaxVersionCode({
      bundles: bundlesRes.bundles ?? [],
      apks: apksRes.apks ?? [],
      tracks: tracksRes.tracks ?? [],
    });
    const nextCode = Math.max(minVersionCode, maxPlayCode + 1);
    if (nextCode > MAX_VERSION_CODE) {
      throw new FatalPlayError(
        `Allocated versionCode (${nextCode}) exceeds Google Play's maximum allowed versionCode (${MAX_VERSION_CODE}).`,
      );
    }
    console.error(
      `Google Play max versionCode=${maxPlayCode}, minimum=${minVersionCode} -> selected versionCode=${nextCode}`,
    );
    return nextCode;
  } finally {
    await deleteEditQuietly(tokenManager, packageName, editId);
  }
}

async function uploadBundleAsDraft({
  tokenManager,
  packageName,
  aabPath,
  track,
  releaseName,
  expectedVersionCode,
  replaceDraft,
}) {
  const encodedPkg = encodeURIComponent(packageName);
  const aabBytes = await readFile(aabPath);
  if (aabBytes.length === 0) throw new FatalPlayError(`AAB file is empty: ${aabPath}`);

  const editId = await createEdit(tokenManager, packageName);
  const encodedEdit = encodeURIComponent(editId);
  let committed = false;

  try {
    const accessToken = await tokenManager.getToken();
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
      throw new FatalPlayError(
        `Google Play bundle upload failed (HTTP ${uploadResponse.status}): ${extractGoogleError(uploadText)}`,
        uploadResponse.status,
      );
    }

    const bundle = JSON.parse(uploadText);
    const versionCode = Number(bundle?.versionCode);
    if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > MAX_VERSION_CODE) {
      throw new FatalPlayError('Google Play bundle upload did not return a valid versionCode.');
    }
    if (expectedVersionCode && versionCode !== expectedVersionCode) {
      throw new FatalPlayError(
        `Built AAB versionCode (${versionCode}) does not match expected allocated versionCode (${expectedVersionCode}). Aborting uncommitted Play edit.`,
      );
    }
    console.error(`Uploaded bundle versionCode=${versionCode} (sha256=${bundle.sha256 ?? 'n/a'}).`);

    const existingReleases = await getTrackReleases(tokenManager, packageName, editId, track);
    const draftRelease = {
      versionCodes: [String(versionCode)],
      status: 'draft',
    };
    if (releaseName) draftRelease.name = releaseName;

    const mergedReleases = mergeDraftReleaseIntoTrack(existingReleases, draftRelease, { replaceDraft });

    await playJsonRequest(
      tokenManager,
      `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/tracks/${encodeURIComponent(track)}`,
      {
        method: 'PUT',
        body: { track, releases: mergedReleases },
        allowAuthRetry: false,
      },
    );

    try {
      await commitEditSafely(tokenManager, packageName, editId);
      committed = true;
    } catch (error) {
      if (error.fatal) throw error;
      if (isTransientNetworkError(error) || (error.status >= 500 && error.status < 600)) {
        console.error(
          `Ambiguous commit error (${error.message}); reconciling whether versionCode=${versionCode} already committed on track="${track}"...`,
        );
        const landed = await checkVersionCommittedOnTrack(tokenManager, packageName, track, versionCode).catch(
          () => false,
        );
        if (landed) {
          console.error(`Reconciled: versionCode=${versionCode} is already committed on track="${track}".`);
          committed = true;
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }

    console.error(`Committed draft release versionCode=${versionCode} on track="${track}".`);
    return { versionCode, appliedStatus: 'draft', bundleSha256: bundle.sha256 ?? '' };
  } finally {
    if (!committed) {
      await deleteEditQuietly(tokenManager, packageName, editId);
    }
  }
}

async function promoteDraftRelease({ tokenManager, packageName, track, versionCode, status, releaseName }) {
  if (status === 'draft') {
    return { versionCode, track, appliedStatus: 'draft', promoted: false };
  }

  const encodedPkg = encodeURIComponent(packageName);
  const editId = await createEdit(tokenManager, packageName);
  const encodedEdit = encodeURIComponent(editId);
  let committed = false;

  try {
    const existingReleases = await getTrackReleases(tokenManager, packageName, editId, track);
    const { alreadyCompleted, releases } = buildPromotedTrackReleases(existingReleases, versionCode, releaseName);
    if (alreadyCompleted) {
      console.error(`versionCode=${versionCode} is already completed on track="${track}".`);
      return { versionCode, track, appliedStatus: 'completed', promoted: false };
    }

    await playJsonRequest(
      tokenManager,
      `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/tracks/${encodeURIComponent(track)}`,
      {
        method: 'PUT',
        body: { track, releases },
        allowAuthRetry: false,
      },
    );

    try {
      await commitEditSafely(tokenManager, packageName, editId);
      committed = true;
      console.error(`Promoted verified versionCode=${versionCode} on track="${track}" to status="completed".`);
      return { versionCode, track, appliedStatus: 'completed', promoted: true };
    } catch (error) {
      if (status === 'auto' && isDraftAppRestrictionError(error.message)) {
        console.error(
          `App is still in draft state on Google Play; keeping verified versionCode=${versionCode} on track="${track}" as status="draft".`,
        );
        return { versionCode, track, appliedStatus: 'draft', promoted: false };
      }
      throw error;
    }
  } finally {
    if (!committed) {
      await deleteEditQuietly(tokenManager, packageName, editId);
    }
  }
}

async function waitForAndDownloadUniversalApk({
  tokenManager,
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
  let lastTransientError = null;

  while (Date.now() < deadline) {
    attempt += 1;
    try {
      const response = await playJsonRequest(
        tokenManager,
        `${PLAY_API_BASE}/applications/${encodedPkg}/generatedApks/${versionCode}`,
      );
      selected = pickUniversalApk(response.generatedApks ?? [], expectedCertSha256);
      if (selected) break;
      console.error(`Waiting for Google Play to generate universal APK (attempt ${attempt})...`);
    } catch (error) {
      if (error.fatal) throw error;
      const isRetryableHttp = error.status === 404 || error.status === 429 || (error.status >= 500 && error.status < 600);
      if (!isRetryableHttp && !isTransientNetworkError(error)) {
        throw error;
      }
      lastTransientError = error;
      console.error(`generatedApks.list not ready (attempt ${attempt}): ${error.message}`);
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const delayMs = Math.min(3000 * Math.pow(1.4, attempt - 1), 15_000, remainingMs);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  if (!selected) {
    const suffix = lastTransientError ? ` Last error: ${lastTransientError.message}` : '';
    throw new Error(
      `Timed out after ${timeoutSeconds}s waiting for Google Play to generate a signed universal APK for versionCode=${versionCode}.${suffix}`,
    );
  }

  if (selected.allCertificates && selected.allCertificates.length > 1) {
    console.error(
      `Google Play returned multiple signing certificates (${selected.allCertificates.join(', ')}); selected ${selected.certificateSha256Hash}.`,
    );
  }

  const downloadUrl = `${PLAY_API_BASE}/applications/${encodedPkg}/generatedApks/${versionCode}/downloads/${encodeURIComponent(selected.downloadId)}:download?alt=media`;
  const tmpPath = `${outPath}.tmp`;
  let dlAttempt = 0;

  while (Date.now() < deadline) {
    dlAttempt += 1;
    const forceRefresh = dlAttempt > 1;
    try {
      const accessToken = await tokenManager.getToken({ forceRefresh: false });
      console.error(`Downloading Play-signed universal APK for versionCode=${versionCode} (attempt ${dlAttempt})...`);
      let response = await fetch(downloadUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(Math.min(300_000, Math.max(30_000, deadline - Date.now()))),
      });

      if (response.status === 401) {
        const refreshedToken = await tokenManager.getToken({ forceRefresh: true });
        response = await fetch(downloadUrl, {
          headers: { Authorization: `Bearer ${refreshedToken}` },
          signal: AbortSignal.timeout(Math.min(300_000, Math.max(30_000, deadline - Date.now()))),
        });
      }

      if (!response.ok || !response.body) {
        const errText = await response.text().catch(() => '');
        const err = new Error(
          `Failed to download Play-signed universal APK (HTTP ${response.status}): ${extractGoogleError(errText)}`,
        );
        err.status = response.status;
        if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
          throw err;
        }
        throw new FatalPlayError(err.message, response.status);
      }

      await pipeline(response.body, createWriteStream(tmpPath));
      const fh = await open(tmpPath, 'r');
      try {
        const header = Buffer.alloc(4);
        const { bytesRead } = await fh.read(header, 0, 4, 0);
        if (bytesRead < 4 || header[0] !== 0x50 || header[1] !== 0x4b || header[2] !== 0x03 || header[3] !== 0x04) {
          throw new FatalPlayError('Downloaded Play universal APK is not a valid ZIP/APK archive.');
        }
      } finally {
        await fh.close();
      }
      await rename(tmpPath, outPath);
      console.error(
        `Saved Play-signed universal APK to ${outPath} (cert SHA-256: ${selected.certificateSha256Hash || 'n/a'}).`,
      );
      return selected;
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      if (error.fatal) throw error;
      const isRetryableHttp = error.status === 429 || (error.status >= 500 && error.status < 600);
      if ((!isRetryableHttp && !isTransientNetworkError(error)) || Date.now() >= deadline) {
        throw error;
      }
      console.error(`APK download transient error (attempt ${dlAttempt}, refresh=${forceRefresh}): ${error.message}`);
      const remainingMs = deadline - Date.now();
      const delayMs = Math.min(3000 * dlAttempt, 15_000, Math.max(0, remainingMs));
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw new Error(`Timed out after ${timeoutSeconds}s downloading Play-signed universal APK for versionCode=${versionCode}.`);
}

function verifyDownloadedApk({
  apkPath,
  apksignerPath,
  aapt2Path,
  expectedPackage,
  expectedVersionCode,
  minSdkVersion = 26,
  requireHybridV32 = true,
  expectedClassicalSha256 = '',
  expectedPqcSha256 = '',
}) {
  const sigResult = spawnSync(
    apksignerPath,
    ['verify', '--verbose', '--print-certs', '--min-sdk-version', String(minSdkVersion), apkPath],
    { encoding: 'utf8' },
  );
  if (sigResult.error) throw sigResult.error;
  if (sigResult.stdout) process.stderr.write(sigResult.stdout);
  if (sigResult.stderr) process.stderr.write(sigResult.stderr);
  if (sigResult.status !== 0) {
    throw new Error(`apksigner verify failed with exit code ${sigResult.status}.`);
  }

  const parsedSig = parseApksignerOutput(sigResult.stdout);
  const sigSummary = validateParsedApksigner(parsedSig, {
    requireHybridV32,
    expectedClassicalSha256,
    expectedPqcSha256,
  });

  const badgingResult = spawnSync(aapt2Path, ['dump', 'badging', apkPath], { encoding: 'utf8' });
  if (badgingResult.error) throw badgingResult.error;
  if (badgingResult.status !== 0) {
    throw new Error(`aapt2 dump badging failed (exit ${badgingResult.status}): ${badgingResult.stderr}`);
  }
  const badging = parseAapt2Badging(badgingResult.stdout);
  if (badging.packageName !== expectedPackage) {
    throw new Error(`Downloaded APK package mismatch: expected "${expectedPackage}", got "${badging.packageName}".`);
  }
  if (badging.versionCode !== expectedVersionCode) {
    throw new Error(
      `Downloaded APK versionCode mismatch: expected ${expectedVersionCode}, got ${badging.versionCode}.`,
    );
  }

  console.error(
    `Verified APK ${apkPath}: package=${badging.packageName}, versionCode=${badging.versionCode}, ` +
      `v3.2=${sigSummary.schemes.v32}, v2=${sigSummary.schemes.v2}, ` +
      `classical=${sigSummary.classicalSha256s.join(',') || 'n/a'}, pqc=${sigSummary.pqcSha256s.join(',') || 'n/a'}`,
  );

  return { ...badging, ...sigSummary };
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

function parseBooleanFlag(raw, defaultValue = false) {
  if (raw === undefined || raw === '') return defaultValue;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`Expected "true" or "false", got "${raw}".`);
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));

  if (command === 'plan-release') {
    const packageName = validatePackageName(requireFlag(flags, 'package'));
    const targetTrack = requireFlag(flags, 'track');
    const releaseName = requireFlag(flags, 'release-name');
    const tagPrefix = flags['tag-prefix']?.trim() || '';
    const minVersionCode = parseVersionCode(flags['min-version-code'] ?? '1', '--min-version-code');
    const plan = await planReleaseOnPlay({
      packageName,
      targetTrack,
      releaseName,
      tagPrefix,
      minVersionCode,
    });
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return;
  }

  if (command === 'next-version-code') {
    const packageName = validatePackageName(requireFlag(flags, 'package'));
    const minVersionCode = parseVersionCode(flags['min-version-code'] ?? '1', '--min-version-code');
    const nextCode = await fetchNextVersionCode({ packageName, minVersionCode });
    process.stdout.write(`${nextCode}\n`);
    return;
  }

  if (command === 'publish-and-fetch-apk') {
    const packageName = validatePackageName(requireFlag(flags, 'package'));
    const aabPath = requireFlag(flags, 'aab');
    const outPath = requireFlag(flags, 'out');
    const track = flags.track?.trim() || 'internal';
    const releaseName = flags['release-name']?.trim() || '';
    const expectedVersionCode = flags['expected-version-code']
      ? parseVersionCode(flags['expected-version-code'], '--expected-version-code')
      : null;
    const expectedCertSha256 = parseOptionalSha256(flags['expected-cert-sha256'], '--expected-cert-sha256');
    const replaceDraft = parseBooleanFlag(flags['replace-draft'], track === 'internal');
    const timeoutSeconds = parseTimeoutSeconds(flags['timeout-seconds'], 240);

    const serviceAccount = await loadServiceAccount();
    const tokenManager = createTokenManager(serviceAccount);
    const { versionCode, appliedStatus, bundleSha256 } = await uploadBundleAsDraft({
      tokenManager,
      packageName,
      aabPath,
      track,
      releaseName,
      expectedVersionCode,
      replaceDraft,
    });
    const downloaded = await waitForAndDownloadUniversalApk({
      tokenManager,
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
        bundleSha256,
        certificateSha256Hash: downloaded.certificateSha256Hash,
        outPath,
      })}\n`,
    );
    return;
  }

  if (command === 'promote') {
    const packageName = validatePackageName(requireFlag(flags, 'package'));
    const track = requireFlag(flags, 'track');
    const versionCode = parseVersionCode(requireFlag(flags, 'version-code'), '--version-code');
    const status = flags.status?.trim() || 'completed';
    if (!['draft', 'completed', 'auto'].includes(status)) {
      throw new Error('--status must be one of: draft, completed, auto');
    }
    const releaseName = flags['release-name']?.trim() || '';

    const serviceAccount = await loadServiceAccount();
    const tokenManager = createTokenManager(serviceAccount);
    const result = await promoteDraftRelease({
      tokenManager,
      packageName,
      track,
      versionCode,
      status,
      releaseName,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (command === 'fetch-apk') {
    const packageName = validatePackageName(requireFlag(flags, 'package'));
    const versionCode = parseVersionCode(requireFlag(flags, 'version-code'), '--version-code');
    const outPath = requireFlag(flags, 'out');
    const expectedCertSha256 = parseOptionalSha256(flags['expected-cert-sha256'], '--expected-cert-sha256');
    const timeoutSeconds = parseTimeoutSeconds(flags['timeout-seconds'], 240);

    const serviceAccount = await loadServiceAccount();
    const tokenManager = createTokenManager(serviceAccount);
    const downloaded = await waitForAndDownloadUniversalApk({
      tokenManager,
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

  if (command === 'verify-apk') {
    const apkPath = requireFlag(flags, 'apk');
    const apksignerPath = requireFlag(flags, 'apksigner');
    const aapt2Path = requireFlag(flags, 'aapt2');
    const expectedPackage = validatePackageName(requireFlag(flags, 'package'));
    const expectedVersionCode = parseVersionCode(requireFlag(flags, 'version-code'), '--version-code');
    const minSdkVersion = parseVersionCode(flags['min-sdk'] ?? '26', '--min-sdk');
    const requireHybridV32 = parseBooleanFlag(flags['require-hybrid-v32'], true);
    const expectedClassicalSha256 = parseOptionalSha256(
      flags['expected-classical-sha256'],
      '--expected-classical-sha256',
    );
    const expectedPqcSha256 = parseOptionalSha256(flags['expected-pqc-sha256'], '--expected-pqc-sha256');

    const summary = verifyDownloadedApk({
      apkPath,
      apksignerPath,
      aapt2Path,
      expectedPackage,
      expectedVersionCode,
      minSdkVersion,
      requireHybridV32,
      expectedClassicalSha256,
      expectedPqcSha256,
    });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return;
  }

  throw new Error(
    'Usage: node scripts/play-release.mjs <plan-release|next-version-code|publish-and-fetch-apk|promote|fetch-apk|verify-apk> [--flags]',
  );
}

const isEntryPoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntryPoint) {
  main().catch((error) => {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  });
}
