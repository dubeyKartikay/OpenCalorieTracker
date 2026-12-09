const CHROME_VERSIONS = ['131', '130', '129'];
const EDGE_VERSIONS = ['131', '130'];

function chromeProfile(version) {
  return {
    id: `chrome-${version}-win`,
    browser: 'chrome',
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`,
    chUa: `"Google Chrome";v="${version}", "Chromium";v="${version}", "Not_A Brand";v="24"`,
    platform: '"Windows"',
    mobile: '?0',
  };
}

function edgeProfile(version) {
  return {
    id: `edge-${version}-win`,
    browser: 'edge',
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36 Edg/${version}.0.0.0`,
    chUa: `"Microsoft Edge";v="${version}", "Chromium";v="${version}", "Not_A Brand";v="24"`,
    platform: '"Windows"',
    mobile: '?0',
  };
}

export const PROFILES = [
  ...CHROME_VERSIONS.map(chromeProfile),
  ...EDGE_VERSIONS.map(edgeProfile),
];

export function pickProfile(seed = Date.now()) {
  return PROFILES[Math.abs(Number(seed)) % PROFILES.length];
}

export function buildHeaders(profile, { referer, cookies, identify = false, acceptJson = false } = {}) {
  const headers = {
    'User-Agent': profile.userAgent,
    Accept: acceptJson
      ? 'application/json, text/plain, */*'
      : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'en-IN,en-GB;q=0.9,en;q=0.8',
    'Cache-Control': 'max-age=0',
    'Sec-Ch-Ua': profile.chUa,
    'Sec-Ch-Ua-Mobile': profile.mobile,
    'Sec-Ch-Ua-Platform': profile.platform,
    'Sec-Fetch-Dest': acceptJson ? 'empty' : 'document',
    'Sec-Fetch-Mode': acceptJson ? 'cors' : 'navigate',
    'Sec-Fetch-Site': referer ? 'same-origin' : 'none',
    'Sec-Fetch-User': acceptJson ? undefined : '?1',
    'Upgrade-Insecure-Requests': '1',
    Priority: 'u=0, i',
  };
  if (referer) headers.Referer = referer;
  if (cookies) headers.Cookie = cookies;
  if (identify) headers['X-Research-Project'] = 'OpenCalorieTracker';
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
}
