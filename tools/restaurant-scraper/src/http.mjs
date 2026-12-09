import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ProxyAgent } from 'undici';
import { buildHeaders, pickProfile } from './profiles.mjs';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function parseRobots(text) {
  const groups = [];
  let current = null;
  let expectingAgents = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [rawKey, ...rest] = line.split(':');
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(':').trim();
    if (key === 'user-agent') {
      if (!current || !expectingAgents) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
        expectingAgents = true;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }
    if (!current) continue;
    expectingAgents = false;
    if (key === 'disallow') current.rules.push({ allow: false, path: value || '/' });
    else if (key === 'allow') current.rules.push({ allow: true, path: value || '/' });
    else if (key === 'crawl-delay') {
      const delay = Number(value);
      if (Number.isFinite(delay) && delay >= 0) current.crawlDelay = delay;
    }
  }
  return groups;
}

export function robotsAllows(groups, path) {
  const wildcard = groups.find(group => group.agents.includes('*'));
  if (!wildcard) return { allowed: true, crawlDelay: null };
  const rules = wildcard.rules
    .filter(rule => rule.path !== '/' && path.startsWith(rule.path))
    .sort((a, b) => b.path.length - a.path.length);
  if (!rules.length) {
    const blanket = wildcard.rules.find(rule => rule.path === '/' && !rule.allow);
    return { allowed: !blanket, crawlDelay: wildcard.crawlDelay };
  }
  return { allowed: rules[0].allow, crawlDelay: wildcard.crawlDelay };
}

export class CookieJar {
  constructor() {
    this.byHost = new Map();
  }

  add(host, lines = []) {
    if (!lines.length) return;
    for (const line of lines) {
      const parts = line.split(';');
      const pair = parts[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!name) continue;
      const domainPart = parts.find(part => /^\s*domain=/i.test(part));
      const domain = (domainPart?.split('=')[1] ?? host).trim().replace(/^\./, '').toLowerCase();
      if (!domain) continue;
      const jar = this.byHost.get(domain) ?? new Map();
      if (/^deleted$/i.test(value) || value === '') jar.delete(name);
      else jar.set(name, value);
      this.byHost.set(domain, jar);
    }
  }

  header(host) {
    const parts = host.split('.');
    const merged = new Map();
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const candidate = parts.slice(index).join('.');
      const jar = this.byHost.get(candidate);
      if (jar) for (const [name, value] of jar) merged.set(name, value);
    }
    if (!merged.size) return null;
    return [...merged].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

export class ProxyPool {
  constructor(urls = []) {
    this.urls = [...new Set(urls.filter(Boolean))];
    this.index = 0;
    this.agents = new Map();
    this.bad = new Set();
  }

  get size() {
    return this.urls.length;
  }

  next() {
    if (!this.urls.length) return null;
    const available = this.urls.filter(url => !this.bad.has(url));
    if (!available.length) {
      this.bad.clear();
      return this.urls[0];
    }
    const url = available[this.index % available.length];
    this.index += 1;
    return url;
  }

  agentFor(url) {
    if (!url) return null;
    if (!this.agents.has(url)) this.agents.set(url, new ProxyAgent(url));
    return this.agents.get(url);
  }

  markBad(url) {
    if (url) this.bad.add(url);
  }
}

export class HttpClient {
  constructor({
    cacheDir, delayMs = 2500, timeoutMs = 30000, retries = 2, refresh = false,
    respectRobots = true, profile = pickProfile(), proxyPool = null, warmup = false,
    jitter = true, identify = false, userAgent = null,
  } = {}) {
    this.cacheDir = cacheDir;
    this.delayMs = delayMs;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.refresh = refresh;
    this.respectRobots = respectRobots;
    this.profile = userAgent ? { ...profile, userAgent } : profile;
    this.proxyPool = proxyPool;
    this.warmup = warmup;
    this.jitter = jitter;
    this.identify = identify;
    this.lastRequest = new Map();
    this.lastUrl = new Map();
    this.warmed = new Set();
    this.robots = new Map();
    this.jar = new CookieJar();
    this.stats = { requests: 0, cached: 0, blocked: 0, failed: 0, proxies: 0, challenges: 0 };
  }

  async init() {
    await mkdir(this.cacheDir, { recursive: true });
  }

  async wait(host) {
    const last = this.lastRequest.get(host) ?? 0;
    const base = this.delayMs;
    const delay = this.jitter ? base * (0.75 + Math.random() * 0.5) : base;
    const waitFor = delay - (Date.now() - last);
    if (waitFor > 0) await sleep(waitFor);
    this.lastRequest.set(host, Date.now());
  }

  async getRobots(url) {
    const host = new URL(url).host;
    if (this.robots.has(host)) return this.robots.get(host);
    const cacheFile = join(this.cacheDir, `robots-${sha256(host).slice(0, 16)}.json`);
    try {
      const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (Date.now() - cached.fetchedAt < 7 * 24 * 3600 * 1000) {
        const value = { groups: cached.groups, crawlDelay: cached.crawlDelay };
        this.robots.set(host, value);
        return value;
      }
    } catch {
      // No cache.
    }
    let text = '';
    try {
      await this.wait(host);
      const response = await fetch(`https://${host}/robots.txt`, {
        headers: { 'User-Agent': this.profile.userAgent, Accept: 'text/plain' },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'follow',
      });
      if (response.ok) text = await response.text();
    } catch {
      // A failed robots fetch does not block the crawler.
    }
    const groups = parseRobots(text);
    const wildcard = groups.find(group => group.agents.includes('*'));
    const value = { groups, crawlDelay: wildcard?.crawlDelay ?? null };
    this.robots.set(host, value);
    await writeFile(cacheFile, JSON.stringify({ fetchedAt: Date.now(), ...value }));
    return value;
  }

  async ensureWarmup(host) {
    if (!this.warmup || this.warmed.has(host)) return;
    this.warmed.add(host);
    try {
      await this.wait(host);
      const response = await fetch(`https://${host}/`, {
        headers: buildHeaders(this.profile, { identify: this.identify }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'follow',
      });
      const setCookies = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie() : [];
      this.jar.add(host, setCookies);
    } catch {
      // Warm-up is best effort.
    }
  }

  async fetch(url, { refresh = this.refresh } = {}) {
    const parsed = new URL(url);
    const host = parsed.host;
    const cacheKey = sha256(`${url}|${this.profile.id}|${this.respectRobots ? 'robots' : 'open'}`).slice(0, 32);
    const bodyFile = join(this.cacheDir, `${cacheKey}.body`);
    const metaFile = join(this.cacheDir, `${cacheKey}.json`);

    if (!refresh) {
      try {
        const meta = JSON.parse(await readFile(metaFile, 'utf8'));
        const age = Date.now() - meta.fetchedAt;
        if (age < 7 * 24 * 3600 * 1000) {
          const body = await readFile(bodyFile, 'utf8');
          this.stats.cached += 1;
          return { ...meta, body, fromCache: true, engine: 'http' };
        }
      } catch {
        // Cache miss.
      }
    }

    if (this.respectRobots) {
      const robots = await this.getRobots(url);
      if (robots.crawlDelay) this.delayMs = Math.max(this.delayMs, robots.crawlDelay * 1000);
      const decision = robotsAllows(robots.groups, `${parsed.pathname}${parsed.search}`);
      if (!decision.allowed) {
        this.stats.blocked += 1;
        return {
          url, host, status: 'blocked', body: '', headers: {}, fetchedAt: Date.now(),
          fromCache: false, engine: 'http', error: 'robots.txt disallows this path',
        };
      }
    }

    await this.ensureWarmup(host);

    let lastError = null;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      const proxy = this.proxyPool?.next() ?? null;
      const dispatcher = proxy ? this.proxyPool.agentFor(proxy) : undefined;
      try {
        await this.wait(host);
        this.stats.requests += 1;
        if (proxy) this.stats.proxies += 1;
        const referer = this.lastUrl.get(host) ?? (attempt === 0 ? undefined : `https://${host}/`);
        const response = await fetch(url, {
          headers: buildHeaders(this.profile, {
            referer, cookies: this.jar.header(host), identify: this.identify,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: 'follow',
          dispatcher,
        });
        const setCookies = typeof response.headers.getSetCookie === 'function'
          ? response.headers.getSetCookie() : [];
        this.jar.add(host, setCookies);
        const body = await response.text();
        const meta = {
          url: response.url || url,
          host,
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
          fetchedAt: Date.now(),
          bytes: Buffer.byteLength(body),
          fromCache: false,
          engine: 'http',
          profile: this.profile.id,
          proxy: proxy ? 'proxy' : null,
          error: null,
        };
        if (response.ok) {
          this.lastUrl.set(host, response.url || url);
          await writeFile(bodyFile, body);
          await writeFile(metaFile, JSON.stringify(meta));
          return { ...meta, body };
        }
        lastError = `HTTP ${response.status}`;
        if (response.status === 403 || response.status === 429 || response.status >= 500) {
          this.stats.challenges += 1;
          if (proxy) this.proxyPool.markBad(proxy);
          const retryAfter = Number(response.headers.get('retry-after'));
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 60000) : 2500 * (attempt + 1);
          if (attempt < this.retries) await sleep(waitMs);
          continue;
        }
        this.stats.failed += 1;
        return { ...meta, body, error: lastError };
      } catch (error) {
        lastError = error.message;
        if (proxy) this.proxyPool.markBad(proxy);
        if (attempt < this.retries) await sleep(1500 * (attempt + 1));
      }
    }
    this.stats.failed += 1;
    return {
      url, host, status: 'error', body: '', headers: {}, fetchedAt: Date.now(),
      fromCache: false, engine: 'http', error: lastError,
    };
  }
}

export { DEFAULT_UA };
