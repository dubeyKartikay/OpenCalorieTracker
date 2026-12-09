import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

export function normLine(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function buildPreSearchQuery(rawLine, title = '') {
  let s = String(rawLine || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b\d+(?:\.\d+)?(?:\s*\/\s*\d+)?\b/g, ' ')
    .replace(/\b(?:cups?|tbsp|tablespoons?|tsp|teaspoons?|oz|ounces?|lbs?|pounds?|g|grams?|kg|ml|l|liters?|quarts?|pints?|cans?|jars?|pkgs?|packages?|boxes?|bags?|bottles?|cloves?|slices?|pieces?|stalks?|sprigs?|bunches?|heads?|pinch(?:es)?|dash(?:es)?|handfuls?|drops?|packets?|envelopes?|sheets?|strips?|sticks?|medium|large|small|extra|thin|thick|finely|coarsely|roughly|freshly|lightly|tightly|packed|chopped|diced|minced|sliced|grated|shredded|crushed|peeled|seeded|cored|trimmed|drained|rinsed|softened|melted|beaten|divided|optional|to\s+taste|as\s+needed|for\s+(?:frying|deep\s+frying|garnish|serving|dusting|greasing)|room\s+temperature|cut\s+into|about|approx|or\s+more|plus\s+more|and)\b/gi, ' ')
    .replace(/[^a-zA-Z\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (/\bladyfingers?\b/i.test(s) && /\b(tiramisu|cake|trifle|dessert|pudding|cookie|parfait|mousse)\b/i.test(title)) {
    return 'cookies ladyfingers';
  }
  const words = s.split(' ').filter(w => w.length >= 2);
  return words.slice(0, 5).join(' ');
}

export function renderSlimCandidate(p, extraNote = '') {
  const portions = (p.portions || []).slice(0, 4).map(u => `${u.label}=${u.grams}g`).join('; ');
  return `${p.id} | ${p.name}${extraNote ? ` | ${extraNote}` : ''}${portions ? ` | ${portions}` : ''}`;
}

/**
 * Mines high-consensus exact-line mappings and food-query profile priors
 * directly from an existing Stage 2 verified checkpoint JSONL.
 */
export async function buildIngredientCacheFromCheckpoint(ckptPath, refDb) {
  const exactCounts = new Map(); // normLine -> Map("role|profile_id|grams" -> count)
  const queryCounts = new Map(); // normQuery -> Map(profile_id -> count)
  let verifiedRowsRead = 0;

  if (ckptPath && existsSync(ckptPath)) {
    const rl = createInterface({ input: createReadStream(ckptPath), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (r.status !== 'verified') continue;
      verifiedRowsRead++;
      for (const d of (r.all_dispositions || [])) {
        const raw = d.source_raw || d.raw;
        if (!raw) continue;
        // Skip ambiguous/context-dependent roles from exact caching
        if (d.role === 'consumed' || d.role === 'water_or_ice' || d.role === 'garnish_optional') {
          const lk = normLine(raw);
          const pid = d.profile_id || 'null';
          if (pid !== 'null' && !refDb.getFood(pid)) continue;
          const grams = Math.round((d.submitted_grams ?? 0) * 10) / 10;
          const vk = `${d.role}|${pid}|${grams}`;
          let m = exactCounts.get(lk);
          if (!m) { m = new Map(); exactCounts.set(lk, m); }
          m.set(vk, (m.get(vk) || 0) + 1);
        }
        if (d.role === 'consumed' && d.profile_id && refDb.getFood(d.profile_id)) {
          const qk = normLine(buildPreSearchQuery(raw, r.canonical_name));
          if (qk.length >= 2) {
            let m = queryCounts.get(qk);
            if (!m) { m = new Map(); queryCounts.set(qk, m); }
            m.set(d.profile_id, (m.get(d.profile_id) || 0) + 1);
          }
        }
      }
    }
  }

  // Exact-line cache: seen >= 3 times with >= 80% consensus
  const exactLineCache = new Map();
  for (const [lk, m] of exactCounts.entries()) {
    let total = 0;
    let bestKey = null;
    let bestCount = 0;
    for (const [vk, c] of m.entries()) {
      total += c;
      if (c > bestCount) { bestCount = c; bestKey = vk; }
    }
    if (total >= 3 && bestCount / total >= 0.8) {
      const [role, pid, gStr] = bestKey.split('|');
      exactLineCache.set(lk, {
        role,
        profile_id: pid === 'null' ? null : pid,
        grams: Number(gStr),
        count: bestCount,
        total,
      });
    }
  }

  // Query -> top 2 winning profile_ids (seen >= 2 times)
  const queryPriorCache = new Map();
  for (const [qk, m] of queryCounts.entries()) {
    const top = [...m.entries()]
      .filter(([, c]) => c >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([pid, c]) => ({ profile_id: pid, count: c }));
    if (top.length) queryPriorCache.set(qk, top);
  }

  function formatCandidatesForLine(rawLine, title = '', { preferIfct = false, maxCandidates = 3 } = {}) {
    const lk = normLine(rawLine);
    const exact = exactLineCache.get(lk);
    const q = buildPreSearchQuery(rawLine, title);
    const qk = normLine(q);

    const out = [];
    const seenIds = new Set();

    if (exact) {
      if (exact.profile_id) {
        const p = refDb.getFood(exact.profile_id);
        if (p) {
          seenIds.add(p.id);
          out.push(`★ ${renderSlimCandidate(p, `cached ${exact.count}x: role=${exact.role}, ${exact.grams}g`)}`);
        }
      } else {
        out.push(`★ cached ${exact.count}x: role=${exact.role}, profile_id=null, ${exact.grams}g`);
      }
    }

    // Inject top learned query priors (from 41k verified dishes) BEFORE raw FTS5
    const priors = queryPriorCache.get(qk) || [];
    for (const pr of priors) {
      if (out.length >= maxCandidates) break;
      if (seenIds.has(pr.profile_id)) continue;
      const p = refDb.getFood(pr.profile_id);
      if (p) {
        seenIds.add(p.id);
        out.push(renderSlimCandidate(p, `prior ${pr.count}x`));
      }
    }

    // Fill remaining slots (cap at 2 if exact-cached, else maxCandidates=3) from FTS5
    const cap = exact ? Math.min(2, maxCandidates) : maxCandidates;
    if (out.length < cap && q) {
      const hits = refDb.searchFoods(q, cap + 2, { preferIfct });
      for (const h of hits) {
        if (out.length >= cap) break;
        if (seenIds.has(h.id)) continue;
        seenIds.add(h.id);
        out.push(renderSlimCandidate(h));
      }
    }

    return {
      lines: out,
      exactHit: Boolean(exact),
      priorHit: priors.length > 0,
    };
  }

  return {
    stats: {
      verifiedRowsRead,
      exactLineCount: exactLineCache.size,
      queryPriorCount: queryPriorCache.size,
    },
    formatCandidatesForLine,
  };
}
