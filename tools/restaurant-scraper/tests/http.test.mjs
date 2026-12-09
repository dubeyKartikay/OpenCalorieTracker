import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHeaders, pickProfile } from '../src/profiles.mjs';
import { CookieJar, ProxyPool, parseRobots, robotsAllows } from '../src/http.mjs';
import { detectChallenge } from '../src/browser.mjs';

test('builds browser-like headers with a matching UA and client hints', () => {
  const profile = pickProfile(0);
  const headers = buildHeaders(profile, {
    referer: 'https://www.google.com/',
    cookies: 'a=1; b=2',
    identify: true,
  });
  assert.match(headers['User-Agent'], /Chrome|Edg/);
  assert.equal(headers['Sec-Ch-Ua'], profile.chUa);
  assert.equal(headers.Referer, 'https://www.google.com/');
  assert.equal(headers.Cookie, 'a=1; b=2');
  assert.equal(headers['X-Research-Project'], 'OpenCalorieTracker');
  assert.equal(headers['Sec-Fetch-Site'], 'same-origin');
});

test('cookie jar scopes cookies to host and parent domain', () => {
  const jar = new CookieJar();
  jar.add('www.zomato.com', ['city_id=4; Path=/; Domain=.zomato.com', 'session=abc; Path=/']);
  assert.deepEqual(new Set(jar.header('www.zomato.com').split('; ')), new Set(['city_id=4', 'session=abc']));
  assert.equal(jar.header('zomato.com'), 'city_id=4');
  jar.add('www.zomato.com', ['session=deleted; Max-Age=0']);
  assert.equal(jar.header('www.zomato.com'), 'city_id=4');
  jar.add('www.zomato.com', ['city_id=9; Domain=.zomato.com', 'city_id=4']);
  assert.equal(jar.header('www.zomato.com'), 'city_id=4');
});

test('robots parser finds the wildcard group and longest rule', () => {
  const groups = parseRobots(`
    User-agent: *
    Disallow: /
    Allow: /menu
    Allow: /restaurants/
    Crawl-delay: 3
    User-agent: Googlebot
    Allow: /
  `);
  assert.deepEqual(robotsAllows(groups, '/menu/x'), { allowed: true, crawlDelay: 3 });
  assert.deepEqual(robotsAllows(groups, '/restaurants/1'), { allowed: true, crawlDelay: 3 });
  assert.deepEqual(robotsAllows(groups, '/order/1'), { allowed: false, crawlDelay: 3 });
});

test('detects common challenge pages', () => {
  assert.equal(detectChallenge(200, 'Just a moment...', ''), 'just a moment');
  assert.equal(detectChallenge(403, 'Access Denied', 'request blocked'), 'access denied');
  assert.equal(detectChallenge(200, 'Zomato', 'Order food online'), null);
  assert.equal(detectChallenge(429, 'Zomato', ''), 'http-429');
});

test('proxy pool rotates and recovers from bad proxies', () => {
  const pool = new ProxyPool(['http://a:1', 'http://b:2']);
  assert.equal(pool.next(), 'http://a:1');
  assert.equal(pool.next(), 'http://b:2');
  pool.markBad('http://a:1');
  assert.equal(pool.next(), 'http://b:2');
  pool.markBad('http://b:2');
  assert.equal(pool.next(), 'http://a:1');
});
