import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { PROFILES } from './profiles.mjs';

const CHALLENGE_PATTERNS = [
  /access denied/i,
  /just a moment/i,
  /attention required/i,
  /unusual traffic/i,
  /verify (?:that )?you are (?:a )?human/i,
  /are you a robot/i,
  /request blocked/i,
  /captcha/i,
  /cf-chl/i,
  /enable javascript and cookies to continue/i,
];

export function detectChallenge(status, title = '', text = '') {
  const haystack = `${title}\n${text.slice(0, 20000)}`;
  for (const pattern of CHALLENGE_PATTERNS) {
    if (pattern.test(haystack)) return pattern.source;
  }
  if (status === 403 || status === 429 || status === 503) return `http-${status}`;
  return null;
}

const MASK_SCRIPT = `
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  Object.defineProperty(navigator, 'languages', { get: () => ['en-IN', 'en-GB', 'en'] });
  Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
  window.chrome = window.chrome || { runtime: {} };
`;

function edgeProfile() {
  return PROFILES.find(profile => profile.browser === 'edge') ?? PROFILES[0];
}

function chromeProfile() {
  return PROFILES.find(profile => profile.browser === 'chrome') ?? PROFILES[0];
}

export class BrowserEngine {
  constructor({
    browserName = 'auto', headless = true, timeoutMs = 45000, proxy = null,
    blockAssets = true, scroll = true,
  } = {}) {
    this.browserName = browserName;
    this.headless = headless;
    this.timeoutMs = timeoutMs;
    this.proxy = proxy;
    this.blockAssets = blockAssets;
    this.scroll = scroll;
    this.browser = null;
    this.launchedWith = null;
  }

  async init() {
    if (this.browser) return;
    const edgePaths = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
    const chromePaths = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ];
    const attempts = [];
    const addLocal = (name, paths) => {
      for (const executablePath of paths) {
        if (existsSync(executablePath)) attempts.push({ name, executablePath });
      }
    };
    if (this.browserName === 'auto') {
      addLocal('msedge', edgePaths);
      addLocal('chrome', chromePaths);
      attempts.push({ name: 'msedge', channel: 'msedge' });
      attempts.push({ name: 'chrome', channel: 'chrome' });
      attempts.push({ name: 'chromium' });
    } else if (this.browserName === 'edge' || this.browserName === 'msedge') {
      addLocal('msedge', edgePaths);
      attempts.push({ name: 'msedge', channel: 'msedge' });
    } else if (this.browserName === 'chrome') {
      addLocal('chrome', chromePaths);
      attempts.push({ name: 'chrome', channel: 'chrome' });
    } else {
      attempts.push({ name: 'chromium' });
    }

    let lastError = null;
    for (const attempt of attempts) {
      try {
        const { name, ...options } = attempt;
        this.browser = await chromium.launch({
          headless: this.headless,
          args: [
            '--disable-blink-features=AutomationControlled',
            '--disable-dev-shm-usage',
            '--no-first-run',
            '--no-default-browser-check',
          ],
          ...options,
        });
        this.launchedWith = name;
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`Could not launch a browser (${this.browserName}): ${lastError?.message ?? 'unknown error'}`);
  }

  async fetch(url) {
    await this.init();
    const isEdge = this.launchedWith === 'msedge';
    const profile = isEdge ? edgeProfile() : chromeProfile();
    const context = await this.browser.newContext({
      userAgent: profile.userAgent,
      locale: 'en-IN',
      timezoneId: 'Asia/Kolkata',
      viewport: { width: 1366, height: 768 },
      proxy: this.proxy ? { server: this.proxy } : undefined,
      extraHTTPHeaders: {
        'Accept-Language': 'en-IN,en-GB;q=0.9,en;q=0.8',
        'Sec-Ch-Ua': profile.chUa,
        'Sec-Ch-Ua-Mobile': profile.mobile,
        'Sec-Ch-Ua-Platform': profile.platform,
      },
    });
    await context.addInitScript(MASK_SCRIPT);
    const page = await context.newPage();
    const captures = [];
    page.on('response', async response => {
      try {
        const contentType = response.headers()['content-type'] ?? '';
        if (!/json/i.test(contentType)) return;
        const responseUrl = response.url();
        if (!/menu|catalog|restaurant|dining|order|item|search/i.test(responseUrl)) return;
        if (captures.length >= 12) return;
        const text = await response.text();
        if (!text || text.length > 4_000_000) return;
        captures.push({ url: responseUrl, data: JSON.parse(text) });
      } catch {
        // Streaming, binary, or malformed JSON.
      }
    });
    if (this.blockAssets) {
      await page.route('**/*', route => {
        const type = route.request().resourceType();
        if (type === 'image' || type === 'font' || type === 'media') route.abort();
        else route.continue();
      });
    }

    let response = null;
    let error = null;
    try {
      response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.timeoutMs });
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(1200);
      if (this.scroll) {
        for (let step = 0; step < 6; step += 1) {
          await page.mouse.wheel(0, 1800).catch(() => {});
          await page.waitForTimeout(450);
        }
        await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
      }
    } catch (caught) {
      error = caught.message;
    }
    const html = await page.content().catch(() => '');
    const title = await page.title().catch(() => '');
    const text = await page.evaluate(() => document.body?.innerText?.slice(0, 30000) ?? '').catch(() => '');
    const status = response?.status() ?? null;
    const challenge = detectChallenge(status, title, text);
    const finalUrl = page.url();
    await context.close();
    return {
      url, finalUrl, status, html, title, challenge, captures,
      engine: 'browser', profile: profile.id, error,
      bytes: Buffer.byteLength(html),
      fetchedAt: Date.now(),
      fromCache: false,
    };
  }

  async close() {
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }
}
