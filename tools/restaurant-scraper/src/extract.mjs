import { load } from 'cheerio';
import { hasNutrition, normalizeText, parseNutrition } from './nutrition.mjs';

const NUTRITION_HINT = /\b(kcal|k\.?\s*cal|calories?|energy\s*\(?\s*kcal)/i;
const MACRO_HINT = /\b(protein|carbohydrate|carb|fat|sugar|fibre|fiber|sodium)\b/i;

export function detectPlatform(url) {
  try {
    const host = new URL(url).host.toLowerCase();
    if (host.includes('magicpin.')) return 'magicpin';
    if (host.includes('zomato.')) return 'zomato';
    if (host.includes('swiggy.')) return 'swiggy';
    if (host.includes('uengage.') || host.includes('singleinterface.')) return 'uengage';
    if (host.includes('eatsure.')) return 'eatsure';
    return 'generic';
  } catch {
    return 'generic';
  }
}

function scriptJson(html, id) {
  const start = html.indexOf(`<script id="${id}"`);
  if (start < 0) return null;
  const open = html.indexOf('>', start);
  const end = html.indexOf('</script>', open);
  if (open < 0 || end < 0) return null;
  try {
    return JSON.parse(html.slice(open + 1, end));
  } catch {
    return null;
  }
}

function jsonLdMenus($) {
  const items = [];
  $('script[type="application/ld+json"]').each((_, element) => {
    try {
      const data = JSON.parse($(element).text());
      const roots = Array.isArray(data) ? data : [data];
      for (const root of roots) walkJsonLd(root, items);
    } catch {
      // Malformed JSON-LD is common; ignore.
    }
  });
  return items;
}

function walkJsonLd(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const value of node) walkJsonLd(value, out);
    return;
  }
  if (Array.isArray(node.hasMenuSection)) {
    for (const section of node.hasMenuSection) {
      const sectionName = section.name ?? null;
      for (const item of section.hasMenuItem ?? []) {
        if (item?.name) out.push({ name: item.name, description: item.description ?? null, section: sectionName, price: null });
      }
    }
  }
  for (const value of Object.values(node)) walkJsonLd(value, out);
}

function cleanName(value) {
  return normalizeText(value)
    .replace(/^(?:veg|non[- ]?veg)\s+item\.?\s*/i, '')
    .replace(/\s*[₹?]\s*\d[\d,.]*\s*$/i, '')
    .replace(/\s*\(?\d+(?:\.\d+)?\s*(?:ratings?|kcal|calories?)\)?\s*$/i, '')
    .replace(/\s+(?:bestseller|recommended|new)\s*$/i, '')
    .replace(/^[-:,\s]+|[-:,\s]+$/g, '')
    .trim();
}

function parsePrice(text) {
  const match = normalizeText(text).match(/(?:₹|\?|rs\.?)\s*(\d{1,5}(?:\.\d{1,2})?)/i);
  return match ? Number(match[1]) : null;
}

function nutritionFrom(description) {
  if (!description) return null;
  const parsed = parseNutrition(description);
  return hasNutrition(parsed) ? parsed : null;
}

function itemRecord({ name, description, section, price, platform, rawText, id }) {
  let clean = cleanName(name);
  if (!clean || clean.length < 2 || clean.length > 160) return null;
  const parsed = nutritionFrom(description);
  if (parsed?.flags?.includes('multiple_serving_variants') && parsed.fields.serving_description) {
    clean = `${clean} (${parsed.fields.serving_description})`;
  }
  return {
    name: clean,
    description: description ? normalizeText(description) : null,
    section: section ? normalizeText(section) : null,
    price: price ?? null,
    platform,
    external_id: id ?? null,
    nutrition: parsed?.fields ?? null,
    confidence: parsed?.confidence ?? null,
    flags: parsed?.flags ?? [],
    raw_text: rawText ? normalizeText(rawText).slice(0, 1200) : null,
    has_nutrition: Boolean(parsed),
  };
}

function extractMagicpin(html) {
  const data = scriptJson(html, '__NEXT_DATA__');
  if (!data) return [];
  const categories = data?.props?.pageProps?.deliveryData?.catalog?.categories;
  const out = [];
  if (Array.isArray(categories)) {
    for (const category of categories) {
      const section = category?.name ?? category?.title ?? null;
      const items = category?.items;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const title = item?.title_1?.value ?? item?.name ?? item?.title;
        const description = item?.desc ?? item?.description ?? null;
        const record = itemRecord({
          name: title, description, section, price: item?.display_price ?? item?.price,
          platform: 'magicpin', rawText: description, id: item?.id,
        });
        if (record) out.push(record);
      }
    }
  }
  if (out.length) return out;

  const menu = data?.props?.pageProps?.menuJsonLd;
  if (menu?.hasMenuSection) {
    for (const section of menu.hasMenuSection) {
      for (const item of section.hasMenuItem ?? []) {
        const record = itemRecord({
          name: item.name, description: item.description ?? null, section: section.name,
          price: item.offers?.price ? Number(item.offers.price) : null,
          platform: 'magicpin',
        });
        if (record) out.push(record);
      }
    }
  }
  return out;
}

function extractUengage($) {
  const out = [];
  const cards = $('.card, [data-product]');
  cards.each((_, element) => {
    const card = $(element);
    const name = card.find('.card-title, h4, h3').first().text()
      || card.attr('data-product') || '';
    const description = card.find('.card-text').first().text()
      || card.find('.card-text').first().attr('title')
      || card.find('p').first().text();
    if (!name) return;
    const record = itemRecord({
      name, description, section: null, price: parsePrice(card.text()),
      platform: 'uengage', rawText: card.text().slice(0, 1200),
    });
    if (record) out.push(record);
  });
  return out;
}

function extractZomato($) {
  const out = [];
  $('p').each((_, element) => {
    const p = $(element);
    const text = normalizeText(p.text());
    if (text.length < 20 || text.length > 1200) return;
    if (!NUTRITION_HINT.test(text) && !(NUTRITION_HINT.test(text) && MACRO_HINT.test(text))) return;
    let container = p;
    let name = '';
    for (let depth = 0; depth < 6; depth += 1) {
      container = container.parent();
      if (!container.length) break;
      const heading = container.find('h1,h2,h3,h4,h5,h6').first().text();
      if (heading && cleanName(heading).length >= 2) {
        name = heading;
        break;
      }
      const anchor = container.find('a[href]').filter((__, a) => {
        const value = cleanName($(a).text());
        return value.length >= 2 && value.length <= 120 && !NUTRITION_HINT.test(value);
      }).first().text();
      if (anchor) {
        name = anchor;
        break;
      }
      if (container.text().length > 1800) break;
    }
    if (!name) return;
    const record = itemRecord({
      name, description: text, section: null, price: parsePrice(container.text()),
      platform: 'zomato', rawText: text,
    });
    if (record) out.push(record);
  });
  return out;
}

function extractGeneric($, platform = 'generic') {
  const out = [];
  const candidates = $('p, li, div, span');
  candidates.each((_, element) => {
    const node = $(element);
    if (node.find('p, li, div, span').length > 0) return;
    const text = normalizeText(node.text());
    if (text.length < 20 || text.length > 1200) return;
    if (!NUTRITION_HINT.test(text)) return;
    let container = node;
    let name = '';
    for (let depth = 0; depth < 6; depth += 1) {
      container = container.parent();
      if (!container.length) break;
      const heading = container.find('h1,h2,h3,h4,h5,h6,strong,b').first().text();
      if (heading && cleanName(heading).length >= 2) {
        name = heading;
        break;
      }
      if (container.text().length > 1800) break;
    }
    if (!name) return;
    const record = itemRecord({
      name, description: text, section: null, price: parsePrice(container.text()),
      platform, rawText: text,
    });
    if (record) out.push(record);
  });
  return out;
}

function extractSwiggyJson(data) {
  const out = [];
  const seen = new Set();
  const walk = (node, section) => {
    if (!node || typeof node !== 'object') return;
    const info = node.info;
    if (info && typeof info.name === 'string' && typeof info.description === 'string'
      && (info.id || info.price || info.defaultPrice)) {
      const key = String(info.id ?? `${info.name}|${info.description}`);
      if (!seen.has(key)) {
        seen.add(key);
        const record = itemRecord({
          name: info.name,
          description: info.description,
          section: info.category ?? section,
          price: typeof info.price === 'number' ? info.price / 100
            : typeof info.defaultPrice === 'number' ? info.defaultPrice / 100 : null,
          platform: 'swiggy',
          id: info.id,
        });
        if (record) out.push(record);
      }
    }
    const nextSection = typeof node.title === 'string' ? node.title
      : typeof node.card?.title === 'string' ? node.card.title
        : typeof node.card?.card?.title === 'string' ? node.card.card.title
          : section;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'info') continue;
      if (value && typeof value === 'object') walk(value, nextSection);
    }
  };
  walk(data, null);
  return dedupe(out);
}

function extractSwiggy(html, $) {
  const out = [];
  const marker = 'window.__INITIAL_STATE__';
  const start = html.indexOf(marker);
  if (start >= 0) {
    const eq = html.indexOf('=', start);
    const end = html.indexOf('</script>', eq);
    if (eq > 0 && end > 0) {
      let raw = html.slice(eq + 1, end).trim().replace(/;\s*$/, '');
      try {
        const state = JSON.parse(raw);
        walkForItems(state, out, 'swiggy');
      } catch {
        // Swiggy often embeds a JS literal, not JSON. Fall through to DOM.
      }
    }
  }
  if (out.length) return out;
  return extractGeneric($, 'swiggy');
}

function walkForItems(node, out, platform, section = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const value of node) walkForItems(value, out, platform, section);
    return;
  }
  const name = node.name ?? node.title ?? node.itemName;
  const description = node.description ?? node.desc ?? node.itemDescription;
  if (typeof name === 'string' && typeof description === 'string' && NUTRITION_HINT.test(description)) {
    const record = itemRecord({
      name, description, section: node.category ?? section, price: node.price ?? node.defaultPrice,
      platform, rawText: description, id: node.id,
    });
    if (record) out.push(record);
  }
  for (const [key, value] of Object.entries(node)) {
    if (value && typeof value === 'object') {
      const nextSection = key.toLowerCase().includes('categor') && typeof value?.name === 'string' ? value.name : section;
      walkForItems(value, out, platform, nextSection);
    }
  }
}

function dedupe(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = `${item.name.toLowerCase()}|${item.nutrition?.kcal ?? ''}|${(item.description ?? '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function extractPage(html, url) {
  const platform = detectPlatform(url);
  const $ = load(html);
  let items = [];
  if (platform === 'magicpin') items = extractMagicpin(html);
  else if (platform === 'zomato') items = extractZomato($);
  else if (platform === 'uengage') items = extractUengage($);
  else if (platform === 'swiggy') items = extractSwiggy(html, $);

  if (!items.length) {
    items = extractUengage($);
  }

  if (!items.length) {
    items = extractGeneric($, platform);
  }

  if (!items.length) {
    for (const item of jsonLdMenus($)) {
      const record = itemRecord({
        name: item.name, description: item.description, section: item.section,
        price: item.price, platform,
      });
      if (record) items.push(record);
    }
  }

  const sections = [...new Set(items.map(item => item.section).filter(Boolean))];
  return { platform, items: dedupe(items), sections };
}

export function extractItemsFromHtml(html, url) {
  return extractPage(html, url).items;
}

export function extractFromJson(data, url) {
  const platform = detectPlatform(url);
  if (platform === 'swiggy') {
    const swiggy = extractSwiggyJson(data);
    if (swiggy.length) return swiggy;
  }
  const items = [];
  walkForItems(data, items, platform);
  return dedupe(items);
}
