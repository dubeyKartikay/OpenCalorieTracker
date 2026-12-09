import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find(existsSync);

const CITIES = {
  bengaluru: { lat: 12.9716, lng: 77.5946, label: 'Bengaluru' },
  delhi: { lat: 28.6139, lng: 77.209, label: 'New Delhi' },
  noida: { lat: 28.5355, lng: 77.391, label: 'Noida' },
  gurugram: { lat: 28.4595, lng: 77.0266, label: 'Gurugram' },
  mumbai: { lat: 19.076, lng: 72.8777, label: 'Mumbai' },
  navi_mumbai: { lat: 19.033, lng: 73.0297, label: 'Navi Mumbai' },
  chennai: { lat: 13.0827, lng: 80.2707, label: 'Chennai' },
  hyderabad: { lat: 17.385, lng: 78.4867, label: 'Hyderabad' },
  pune: { lat: 18.5204, lng: 73.8567, label: 'Pune' },
  kolkata: { lat: 22.5726, lng: 88.3639, label: 'Kolkata' },
  chandigarh: { lat: 30.7333, lng: 76.7794, label: 'Chandigarh' },
  ludhiana: { lat: 30.901, lng: 75.8573, label: 'Ludhiana' },
  nagpur: { lat: 21.1458, lng: 79.0882, label: 'Nagpur' },
};

const normalize = value => String(value)
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .replace(/\b(the|india|restaurant|restaurants|outlet|cafe|coffee|roasters|ice cream|desserts)\b/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

function brandTokens(brand) {
  return normalize(brand).split(' ').filter(token => token.length > 2);
}

function matches(brand, name) {
  const tokens = brandTokens(brand);
  if (!tokens.length) return false;
  const nameText = normalize(name);
  return tokens.every(token => nameText.includes(token));
}

function collectRestaurants(node, out, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 16) return;
  if (Array.isArray(node)) {
    for (const value of node) collectRestaurants(value, out, depth + 1);
    return;
  }
  const name = node.name ?? node.title;
  const id = node.id ?? node.restaurantId;
  if (name && id && (node.areaName || node.avgRating || node.costForTwo || node.sla)) {
    const idText = String(id);
    if (/^\d{2,8}$/.test(idText)) {
      out.push({
        id: idText,
        name,
        area: node.areaName ?? null,
        rating: node.avgRating ?? null,
        cuisines: Array.isArray(node.cuisines) ? node.cuisines.join('/') : null,
      });
    }
  }
  for (const value of Object.values(node)) collectRestaurants(value, out, depth + 1);
}

async function resolveBrand(brand, cities, { page }) {
  const outlets = [];
  const seen = new Set();
  for (const cityKey of cities) {
    const city = CITIES[cityKey];
    if (!city) throw new Error(`unknown city ${cityKey}`);
    const data = await page.evaluate(async ({ lat, lng, query }) => {
      const url = `/dapi/restaurants/search/v3?lat=${lat}&lng=${lng}&str=${encodeURIComponent(query)}`
        + '&trackingId=undefined&submitAction=ENTER&queryUniqueId=resolve';
      const response = await fetch(url, { headers: { accept: 'application/json' } });
      if (!response.ok) return { status: response.status };
      return { status: response.status, data: await response.json() };
    }, { lat: city.lat, lng: city.lng, query: brand });

    const found = [];
    collectRestaurants(data.data, found);
    for (const outlet of found) {
      if (seen.has(outlet.id) || !matches(brand, outlet.name)) continue;
      seen.add(outlet.id);
      outlets.push({ ...outlet, city: cityKey });
    }
  }
  return outlets;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.error('usage: node swiggy-resolve.mjs "Brand|cities" ...');
    process.exit(1);
  }
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const context = await browser.newContext({
    locale: 'en-IN', timezoneId: 'Asia/Kolkata',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  });
  const page = await context.newPage();
  await page.goto('https://www.swiggy.com/menu/48610', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(1500);

  const results = {};
  if (args.includes('--merge')) {
    const index = args.indexOf('--merge');
    args.splice(index, 1);
    try {
      Object.assign(results, JSON.parse(readFileSync('dist/swiggy-outlets.json', 'utf8')));
    } catch {
      // No previous resolution to merge.
    }
  }
  for (const spec of args) {
    const [brand, cityList = 'bengaluru'] = spec.split('|');
    const outlets = await resolveBrand(brand, cityList.split(',').map(city => city.trim()), { page });
    results[brand] = outlets;
    console.log(`${brand}: ${outlets.length} outlets`);
    for (const outlet of outlets.slice(0, 6)) {
      console.log(`   ${outlet.id}\t${outlet.name}\t${outlet.area ?? ''}\t${outlet.city}\t${outlet.rating ?? ''}`);
    }
  }
  mkdirSync('dist', { recursive: true });
  writeFileSync('dist/swiggy-outlets.json', JSON.stringify(results, null, 2));
  console.log('\nwrote dist/swiggy-outlets.json');
  await browser.close();
}
