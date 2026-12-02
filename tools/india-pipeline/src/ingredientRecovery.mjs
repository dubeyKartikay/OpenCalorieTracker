import { load } from 'cheerio';
import { z } from 'zod';
import { REQUIRED_NUTRIENTS } from '../../pack-builder/src/index.ts';
import { key } from './sources.mjs';

// Keep aliases specific to the food and preparation state described by the reference.
const aliases = {
  '171413': 'olive oil|extra virgin olive oil', '172336': 'canola oil|oil|vegetable oil|neutral oil|refined oil',
  '171412': 'coconut oil', '171410': 'peanut oil|groundnut oil', '172337': 'mustard oil',
  '171017': 'sunflower oil', '171016': 'sesame oil', '173412': 'ghee|clarified butter',
  '173430': 'unsalted butter|butter|melted butter', '173410': 'salted butter',
  '169761': 'flour|all purpose flour|all purpose flour maida|plain flour|maida|white flour',
  '168895': 'self raising flour|self rising flour|self raising flour maida',
  '168893': 'whole wheat flour|atta|wheat atta',
  '169714': 'rice flour|chawal ka atta', '174288': 'besan|chickpea flour|gram flour|garbanzo flour',
  '168933': 'semolina|rava|sooji|suji|coarse semolina', '168877': 'rice|white rice|long grain rice|basmati rice|raw rice',
  '168935': 'cooked white rice|cooked rice|cooked basmati rice', '173904': 'oats|rolled oats|quick oats',
  '169655': 'sugar|white sugar|granulated sugar|caster sugar|raw sugar|cane sugar',
  '168833': 'brown sugar|light brown sugar|dark brown sugar', '169656': 'icing sugar|powdered sugar|sugar powdered|confectioners sugar',
  '169640': 'honey',
  '172217': 'whole milk|milk|full fat milk|full cream milk', '171284': 'plain yogurt|yogurt|yoghurt|plain yoghurt|curd|dahi|plain curd|fresh curd',
  '171304': 'greek yogurt|plain greek yogurt|greek yoghurt', '170886': 'plain low fat yogurt|low fat plain yogurt|low fat yogurt',
  '170859': 'heavy cream|heavy whipping cream|whipping cream|fresh cream|whipped cream|cream whipped',
  '170857': 'single cream|light cream',
  '171275': 'condensed milk|sweetened condensed milk',
  '170172': 'coconut milk|thick coconut milk', '170173': 'canned coconut milk|unsweetened canned coconut milk',
  '170169': 'fresh coconut|coconut|coconut meat|grated coconut',
  '170170': 'desiccated coconut|dried coconut|dried shredded coconut|unsweetened dried shredded coconut|desiccated dry coconut powder',
  '171287': 'egg|eggs|whole egg|whole eggs', '173424': 'boiled egg|boiled eggs|hard boiled egg|hard boiled eggs',
  '172183': 'egg white|egg whites|eggs egg whites',
  '171077': 'chicken breast|chicken breasts|skinless chicken breast|skinless chicken breasts|boneless skinless chicken breast|boneless chicken breast',
  '171116': 'ground chicken|minced chicken|chicken mince|chicken keema|minced chicken keema',
  '174210': 'fresh shrimp|raw shrimp|shrimp|peeled shrimp|fresh prawns|raw prawns|prawns',
  '171971': 'cooked shrimp|cooked prawns', '174205': 'cooked crab meat|crabmeat|crab meat|lump crab meat|jumbo lump crab meat',
  '173756': 'dry chickpeas|dried chickpeas|dry garbanzo beans|dried garbanzos',
  '173800': 'canned chickpeas|canned garbanzo beans|chickpeas drained|garbanzo beans drained',
  '173801': 'chickpeas drained and rinsed|garbanzo beans drained and rinsed',
  '174256': 'whole moong|whole mung|whole green gram|mung beans|moong beans|whole moong dal',
  '170000': 'onion|onions|red onion|red onions|yellow onion|yellow onions|white onion|white onions',
  '170499': 'shallot|shallots', '170005': 'spring onion|spring onions|scallion|scallions|green onion|green onions',
  '170457': 'tomato|tomatoes|ripe tomatoes|fresh tomatoes|ripe tomato',
  '170051': 'canned tomatoes|diced canned tomatoes|canned diced tomatoes|chopped canned tomatoes|fire roasted tomatoes|canned italian plum tomatoes',
  '170460': 'tomato puree|canned tomato puree|homemade tomato puree', '170459': 'tomato paste',
  '170393': 'carrot|carrots|raw carrots', '170026': 'potato|potatoes|aloo|russet potato|russet potatoes|new potatoes',
  '169228': 'eggplant|aubergine|brinjal|eggplants|aubergines|brinjals',
  '169986': 'cauliflower|cauliflower floret|cauliflower florets', '169975': 'cabbage|green cabbage|white cabbage',
  '168462': 'spinach|baby spinach|spinach leaves|fresh spinach',
  '169225': 'cucumber|cucumbers', '170419': 'green peas|peas|fresh green peas',
  '170427': 'green bell pepper|green capsicum|green bell peppers|green capsicums|capsicum',
  '170108': 'red capsicum|red bell pepper|red bell peppers',
  '169395': 'green chilli|green chillies|green chili|green chilies|fresh green chillies|serrano chili|serrano chilies|green chili pepper|green chilli pepper',
  '170106': 'red chilli|red chillies|red chili|red chilies|fresh red chilli',
  '168570': 'dried red chile|dried red chilies|dried red chilli|dried red chillies|dry red chilli|dry red chillies|dried bird s eye chilli|dried bird s eye chili',
  '169230': 'garlic|garlic clove|garlic cloves|fresh garlic|garlic paste',
  '169231': 'ginger|ginger root|fresh ginger|ginger paste',
  '169997': 'cilantro|coriander leaf|coriander leaves|fresh cilantro|fresh coriander|dhania leaves|cilantro leaves|fresh coriander leaves|coriander leaves bunch',
  '173475': 'mint|mint leaf|mint leaves|fresh mint|fresh mint leaves|pudina',
  '170416': 'parsley|parsley leaves|fresh parsley',
  '170923': 'cumin|cumin seed|cumin seeds|ground cumin|cumin powder|jeera|jeera powder',
  '170922': 'coriander powder|ground coriander|coriander seeds|coriander seed|whole coriander seeds|dhania powder',
  '172231': 'turmeric|ground turmeric|turmeric powder|haldi|haldi powder',
  '171329': 'paprika|sweet paprika|ground paprika',
  '170932': 'cayenne|cayenne pepper|ground cayenne pepper|ground cayenne|red chilli powder|red chili powder|chilly powder|ground red pepper|red pepper flakes|crushed red pepper|dry red pepper',
  '171319': 'chili powder|chilli powder', '170924': 'curry powder|hot curry powder|mild curry powder',
  '171320': 'cinnamon|ground cinnamon|cinnamon powder|cinnamon stick|cinnamon sticks|cinnamon piece',
  '171321': 'ground cloves|cloves',
  '170919': 'cardamom|cardamoms|cardamom powder|ground cardamom|green cardamom|green cardamoms|cardamom seed|cardamom seeds|cardamom pods|green cardamom pods|elaichi',
  '170929': 'mustard seed|mustard seeds|black mustard seeds|brown mustard seeds|ground mustard|mustard powder|mustard|dry mustard',
  '171324': 'fenugreek seeds|fenugreek seed|methi seeds', '171323': 'fennel seeds|fennel seed|saunf',
  '171330': 'poppy seeds|poppy seed|khus khus', '170931': 'black pepper|ground black pepper|black pepper powder|pepper powder|black peppercorns|pepper',
  '170926': 'ground ginger|dried ginger|ginger powder', '170917': 'bay leaf|bay leaves|tej patta',
  '171315': 'allspice|ground allspice',
  '173468': 'salt|table salt|sea salt|kosher salt|fine salt|coarse salt', '172803': 'baking powder',
  '175040': 'baking soda|bicarbonate of soda',
  '170567': 'almond|almonds|raw almonds|ground almonds|unblanched almonds|slivered almonds',
  '170568': 'almond flour|ground blanched almonds',
  '170162': 'cashew|cashews|cashew nut|cashew nuts|raw cashews|raw cashew nuts',
  '172430': 'peanuts|peanut|groundnuts', '170187': 'walnuts|walnut', '168165': 'raisins|raisin',
  '169910': 'mango|mangoes|fresh mango|ripe mango|ripe mangoes|mango pulp|mango puree',
  '168153': 'kiwi|kiwis|kiwifruit', '167747': 'lemon juice|fresh lemon juice',
  '168156': 'lime juice|fresh lime juice', '172237': 'white vinegar|vinegar|white wine vinegar',
  '172884': 'chicken stock|chicken broth',
  '171583': 'vegetable broth|vegetable stock', '169098': 'orange juice|fresh orange juice',
  '171009': 'mayonnaise', '173471': 'vanilla extract|vanilla essence',
  '169698': 'cornstarch|corn starch|cornflour|corn flour', '169593': 'cocoa powder|unsweetened cocoa powder',
  '170150': 'sesame seeds|sesame seed|white sesame seeds', '173414': 'cheddar|cheddar cheese',
  'reference:garamMasala': 'garam masala|garam masala powder|gram masala',
  'reference:gingerGarlic': 'ginger garlic paste|ginger and garlic|garlic ginger paste',
  'ifct:L003': 'paneer|paneer cubes|panir|cottage cheese paneer', 'ifct:G010': 'curry leaf|curry leaves|fresh curry leaves|kadi patta',
  'ifct:B001': 'chana dal|channa dal|bengal gram dal|split bengal gram',
  'ifct:B003': 'urad dal|urad dhal|split urad dal|black gram dal|split black gram|split white urad dal',
  'ifct:B021': 'toor dal|tur dal|arhar dal|split pigeon peas',
};

const referenceId = id => id.includes(':') ? id : `fdc:${id}`;
const catalog = new Map(Object.entries(aliases).flatMap(([id, names]) =>
  names.split('|').map(name => [name, referenceId(id)])));
export const recoveryReferences = new Map([
  ['reference:garamMasala', {
    name: 'Schwartz garam masala, reference blend',
    source: 'https://www.debriar.co.uk/assets/file/specs_ambient/Amar/827453%20Schwartz%20Garam%20Masala%20330g%20-%20V6%20(August%202015).pdf#page=3',
    values: { kcal: 344, protein_g: 14.9, carbs_g: 44.57, fat_g: 16.1, fiber_g: 28.27,
      sugar_g: 2.2, sat_fat_g: 1.1, sodium_mg: 88 },
    units: [{ label: '1 tsp (estimated from the main ground spices)', grams: 2.2 }],
  }],
  ['reference:jaggery', {
    name: 'Solid sugarcane jaggery',
    source: 'https://www.fao.org/fileadmin/templates/food_composition/documents/FCT_10_2_14_final_version.pdf#page=159',
    values: { kcal: 385, protein_g: 0.5, carbs_g: 95.4, fat_g: 0.1, fiber_g: 0 },
    units: [],
  }],
]);
export function addBlendReference(profiles) {
  const ginger = profiles.get('fdc:169231');
  const garlic = profiles.get('fdc:169230');
  if (!ginger || !garlic) return;
  const profile = {
    name: 'Raw ginger and garlic paste, estimated equal-weight blend',
    source: 'https://fdc.nal.usda.gov/',
    values: Object.fromEntries(Object.entries(ginger.values).flatMap(([nutrient, value]) =>
      Number.isFinite(value) && Number.isFinite(garlic.values[nutrient]) ? [[nutrient, (value + garlic.values[nutrient]) / 2]] : [])),
    units: [{ label: '1 tsp (estimated from USDA raw ginger and garlic)', grams: 2.4 }],
  };
  recoveryReferences.set('reference:gingerGarlic', profile);
  profiles.set('reference:gingerGarlic', profile);
}
for (const name of ['jaggery', 'cane jaggery', 'powdered jaggery', 'jaggery powder', 'gur']) catalog.set(name, 'reference:jaggery');
catalog.set('pure ghee', 'fdc:173412');
catalog.set('cooking oil', 'fdc:172336');
catalog.set('whole black peppercorns', 'fdc:170931');

const MASS = { mg: 0.001, g: 1, gm: 1, gms: 1, gram: 1, grams: 1, kg: 1000, kilogram: 1000,
  kilograms: 1000, oz: 28.3495, ounce: 28.3495, ounces: 28.3495, lb: 453.592, lbs: 453.592, pound: 453.592, pounds: 453.592 };
const VOLUME = { cup: 240, cups: 240, tbsp: 15, tablespoon: 15, tablespoons: 15, tsp: 5, teaspoon: 5, teaspoons: 5,
  ml: 1, milliliter: 1, milliliters: 1, millilitre: 1, millilitres: 1,
  l: 1000, liter: 1000, liters: 1000, litre: 1000, litres: 1000, 'fl oz': 29.5735, pint: 473.176, pints: 473.176 };
const NUM = '(?:\\d+\\s+\\d+\\s*/\\s*\\d+|\\d+\\s*/\\s*\\d+|\\d+(?:\\.\\d+)?|\\.\\d+)';
const units = [...Object.keys(MASS), ...Object.keys(VOLUME), 'cloves?', 'sticks?', 'sprigs?', 'slices?', 'pods?',
  'leaf|leaves', 'nos?', 'pieces?', 'cans?', 'inch(?:es)?', 'pinch(?:es)?', 'handfuls?', 'bunch(?:es)?', 'tspn'];
const UNIT = `(?:${units.sort((a, b) => b.length - a.length).join('|')})\\b\\.?`;
const RANGE = new RegExp(`^(${NUM})(?:\\s*(?:-|to)\\s*(${NUM}))?\\s*(${UNIT})?\\s*,?\\s*(.*?)$`, 'i');
const IN_NAME = new RegExp(`^(\\p{L}[^0-9]*?)\\s*(?:[-:]\\s*|\\s+)(?=${NUM}\\s*${UNIT}(?:\\s|$|\\())`, 'iu');
const PACK = new RegExp(`^(${NUM})\\s*\\(\\s*(${NUM})\\s*(oz|ounces?|g|grams?)\\s*\\)\\s*cans?\\s+(.+)$`, 'i');
const clean = value => (/&\w|&#|<\/?[a-z]/i.test(value) ? load(value, {}, false).text() : value)
  .replace(/(\d)([\u00bc-\u00be\u2150-\u215e])/g, '$1 $2').normalize('NFKC')
  .replaceAll('\u2044', '/').replace(/[\u2013\u2014\u2212]/g, '-').replace(/\s+/g, ' ').trim();
function quantity(value) {
  const mixed = value.match(/^(?:(\d+)\s+)?(\d+)\s*\/\s*(\d+)$/);
  return mixed ? Number(mixed[1] ?? 0) + Number(mixed[2]) / Number(mixed[3]) : Number(value);
}

function measurement(raw) {
  let line = clean(raw).replace(/^(?:about|approximately|approx\.?|around)\s+/i, '');
  line = line.replace(/^(?:a\s+)?pinch\s+(?:of\s+)?/i, '1 pinch ');
  const reversed = IN_NAME.exec(line);
  if (reversed) line = line.slice(reversed[0].length) + ' ' + reversed[1];
  const pack = PACK.exec(line);
  if (pack) return { first: quantity(pack[1]), last: quantity(pack[1]), unit: 'can',
    packGrams: quantity(pack[2]) * MASS[key(pack[3])], name: pack[4] };
  const match = RANGE.exec(line);
  if (!match) return { name: line };
  const [, first, last, unit = '', foundName] = match;
  if ([first, last].some(value => /^\d{2,}\s*\/\s*(?:2|3|4|8)$/.test(value ?? ''))) {
    return { issue: 'Ambiguous compact mixed fraction', name: foundName };
  }
  const name = foundName.replace(/^of\s+/i, '') || (key(unit) === 'cloves' ? 'cloves' : '');
  if (!foundName && name === 'cloves') return { first: quantity(first), last: quantity(last ?? first), unit: '', name };
  if (!name || /^[./\d+-]/.test(name) || /^(?:to\s+\d|plus\s+\d)/i.test(name)) return { issue: 'Complex quantity' };
  const inGrams = /\(\s*(\d+(?:\.\d+)?)\s*(g|grams?|kg)\s*\)/i.exec(name);
  if (inGrams && Object.hasOwn(VOLUME, key(unit))) return { first: Number(inGrams[1]), last: Number(inGrams[1]),
    unit: key(inGrams[2]), name: name.replace(inGrams[0], ' ') };
  return { first: quantity(first), last: quantity(last ?? first), unit: key(unit) === 'tspn' ? 'tsp' : key(unit), name };
}

export function statedMassGrams(raw) {
  const { first, last, unit, packGrams } = measurement(raw);
  if (packGrams || !MASS[unit] || !(first > 0 && last >= first)) return null;
  return { low: first * MASS[unit], high: last * MASS[unit] };
}

function ingredientName(name) {
  const state = key(name);
  // Preserve words such as boiled, dried, skinless, frozen, ground and canned.
  const preparation = state.match(/\b(chopped|diced|minced|sliced|shredded|grated|cubed|whipped)\b/)?.[1];
  const size = state.match(/\b(extra large|jumbo|large|medium|small)\b/)?.[1];
  const normalized = state.replace(/\b(?:finely|roughly|thinly|freshly|small|medium|extra large|large|jumbo|chopped|diced|minced|sliced|shredded|grated|cubed|peeled|crushed|trimmed|scrubbed|deveined|shelled|seeded|slit|rinsed|washed|coarsely)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return { normalized, preparation, size };
}

function findProfile(input, ifctIndex, profiles) {
  const { normalized } = ingredientName(input);
  const simplified = input.replace(/\([^()]*\)/g, ' ').replace(/\s+(?:cut into|thinly cut into|for saut|to serve|as req|or to taste|to taste).*$/i, '');
  const withoutNotes = ingredientName(simplified.split(',')[0]).normalized;
  const names = [normalized, withoutNotes];
  // A dry or canned pulse changes nutrient density substantially.
  if (/\b(?:chickpeas|garbanzo beans)\b/.test(normalized) && /\bdrained\b/.test(normalized)) {
    return /\brinsed\b/i.test(input) ? 'fdc:173801' : 'fdc:173800';
  }
  if (/\bcanned\b|\bcooked\b|\bdried\b|\bfrozen\b|\bboiled\b/i.test(input) &&
    !/\b(?:canned|cooked|dried|frozen|boiled|hard boiled)\b/i.test(withoutNotes) && !catalog.has(normalized)) return null;
  for (const name of names) {
    const aliased = catalog.get(name);
    if (aliased && profiles.has(aliased)) return aliased;
    const exact = ifctIndex.exact.get(name);
    if (exact?.size === 1) return [...exact][0];
  }
  for (const name of names) {
    const matches = profiles.referenceNames?.get(name);
    if (matches?.length === 1) return matches[0];
  }
  return null;
}

export function referenceIngredientId(raw, index, profiles) {
  const parsed = measurement(raw);
  if (parsed.name) {
    const name = parsed.name.replace(/\s+\(or\s.+$/i, '').trim();
    const id = findProfile(name, index, profiles);
    if (id) return id;
  }
  const nameFirst = /^([^\d]+?)\s*[-:]\s*\d/.exec(clean(raw));
  return nameFirst ? findProfile(nameFirst[1].trim(), index, profiles) : null;
}

export function indexReferenceNames(profiles) {
  const names = new Map();
  for (const [id, profile] of profiles) {
    if (!id.startsWith('fdc:')) continue;
    const candidates = [key(profile.name)];
    const raw = /^([^,]+), raw$/i.exec(profile.name);
    const spice = /^Spices, ([^,]+)(?:, (ground|whole))?$/i.exec(profile.name);
    if (raw) candidates.push(key(raw[1]));
    if (spice) candidates.push(key(spice[2] ? spice[2] + ' ' + spice[1] : spice[1]));
    for (const candidate of new Set(candidates)) {
      const ids = names.get(candidate) ?? [];
      ids.push(id);
      names.set(candidate, ids);
    }
  }
  profiles.referenceNames = names;
}

const reviewedMatches = z.array(z.strictObject({
  ingredientName: z.string().trim().min(1),
  profileId: z.string().regex(/^(?:fdc:\d+|ifct:[A-Z]\d+)$/),
  model: z.string().trim().min(1),
  review: z.string().trim().min(1),
}));

export function applyReviewedMatches(profiles, input) {
  const matches = new Map();
  for (const item of reviewedMatches.parse(input)) {
    if (!profiles.has(item.profileId)) throw new Error(`Unknown reviewed profile ${item.profileId}`);
    const name = key(item.ingredientName);
    if (matches.has(name)) throw new Error(`Duplicate reviewed match for ${name}`);
    matches.set(name, item);
  }
  profiles.reviewedMatches = matches;
}

function volumeFactor(profile, unit, preparation) {
  const matched = [];
  for (const portion of profile.units ?? []) {
    const m = /^(\d+(?:\.\d+)?)\s*(cup|cups|tbsp|tsp|fl oz|liter)\b\s*(.*)$/i.exec(portion.label);
    if (!m || Number(m[1]) <= 0) continue;
    const sourceMl = VOLUME[m[2].toLowerCase()] ?? 1000;
    const form = m[3].replace(/\([^()]*\)/g, '').trim();
    if (/\bwhipped\b/i.test(form) !== (preparation === 'whipped')) continue;
    if (/\b(?:cherry|whole eggs|drained|packed|with refuse)\b/.test(form) && !/\bdrained\b/i.test(profile.name)) continue;
    const score = (preparation && form.includes(preparation) ? 10 : 0) + (sourceMl === VOLUME[unit] ? 2 : 0) + (!form ? 1 : 0);
    matched.push({ factor: portion.grams / (sourceMl * Number(m[1])) * VOLUME[unit], score, label: portion.label });
  }
  return matched.sort((a, b) => b.score - a.score)[0];
}

function countFactor(profile, unit, size) {
  const standard = /Egg,/.test(profile.name) ? 'large' : 'medium';
  for (const token of (unit && !/^nos?$/.test(unit) ? [unit.replace(/s$/, '')] : [size ?? standard, ...(!size ? ['whole', 'clove', 'pepper', 'head', 'fruit', 'small'] : [])])) {
    for (const portion of profile.units ?? []) {
      const match = /^(\d+(?:\.\d+)?)\s+([a-z]+(?: [a-z]+)?)/i.exec(portion.label);
      if (match && match[2].split(' ').includes(token) && !/\b(slice|wedge|slice,|rings|fillet|piece)\b/i.test(match[2].replace(token, ''))) {
        return { factor: portion.grams / Number(match[1]), label: portion.label };
      }
    }
  }
  return null;
}

const sameSpicePortions = {
  'ifct:G028': 'fdc:171326', // Nutmeg.
  'ifct:G031': 'fdc:170931', // Black pepper.
};

function ingredientTokens(name) {
  const { normalized } = ingredientName(name.replace(/\([^()]*\)/g, ' ').split(',')[0]);
  return normalized.split(' ').filter(token => token.length > 2 && !['fresh', 'raw', 'whole', 'and', 'cut'].includes(token))
    .map(token => token.replace(/ies$/, 'y').replace(/s$/, '')).sort().join(' ');
}

function hasPlausibleTableMacros(values) {
  if (REQUIRED_NUTRIENTS.some(nutrient => !Number.isFinite(values[nutrient]))) return false;
  const gross = 4 * (values.protein_g + values.carbs_g) + 9 * values.fat_g;
  const lowest = gross - 4 * (values.fiber_g ?? 0);
  return values.kcal > 0 && values.kcal >= lowest - Math.max(4, values.kcal * 0.25) &&
    values.kcal <= gross + Math.max(4, values.kcal * 0.25);
}

function resolveTableIngredient(raw, column, reference, position, profiles) {
  if (!column) return null;
  const parsed = measurement(raw);
  const match = /\(([\d,.]+)\s*g\)\s*(.+)$/i.exec(column.label);
  if (parsed.issue || parsed.packGrams || !match || !hasPlausibleTableMacros(column.values)) return null;
  const sourceTokens = ingredientTokens(parsed.name);
  if (!sourceTokens || sourceTokens !== ingredientTokens(match[2])) return null;
  const grams = Number(match[1].replaceAll(',', ''));
  if (!(parsed.first > 0 && parsed.last >= parsed.first && grams > 0)) return null;
  const mass = MASS[parsed.unit];
  const volume = VOLUME[parsed.unit];
  if (mass && (grams < 0.9 * parsed.first * mass || grams > 1.1 * parsed.last * mass)) return null;
  if (volume && (grams < 0.08 * parsed.first * volume || grams > 1.8 * parsed.last * volume)) return null;
  if (!mass && !volume) return null;
  // Bone-in cuts and ambiguous meat/seafood states need an independent composition match.
  if (/\b(?:meat|beef|pork|lamb|chicken|shrimp|prawns?|fish|goat|duck)\b/i.test(sourceTokens)) return null;
  const id = `table:${reference.id}:${position}`;
  profiles.set(id, { name: match[2], source: reference.url,
    values: Object.fromEntries(Object.entries(column.values).flatMap(([nutrient, value]) =>
      value === null ? [] : [[nutrient, 100 * value / grams]])) });
  const tolerance = mass ? 0.10 : 0.25;
  return { id, grams, low: grams * (1 - tolerance), high: grams * (1 + tolerance),
    measure: 'Matched publisher ingredient column and checked the weight against the written quantity' };
}

function traceSeasoning(line) {
  if (!/\b(?:asafoetida|asafetida|hing|saffron|kasoori methi|kasuri methi|dried fenugreek leaves|edible food colou?r(?:ing)?|rose petals)\b/i.test(line)) return null;
  const parsed = measurement(line);
  if (!(parsed.last > 0)) return null;
  const unit = parsed.unit;
  const grams = MASS[unit] ? parsed.last * MASS[unit]
    : VOLUME[unit] ? parsed.last * VOLUME[unit] * 1.2
    : /^pinch/.test(unit) ? parsed.last * 0.6
    : /\b(?:saffron|food colou?r(?:ing)?)\b/i.test(line) && !unit ? parsed.last * 0.05 : Infinity;
  return grams > 0 && grams <= 6 ? { grams, kcal: 9 * grams } : null;
}

export function resolveIngredient(raw, ifctIndex, profiles) {
  const line = clean(raw).replace(/\(or (?:as much|as little|to taste)[^)]*\)/gi, '')
    .replace(/^(?:a few|few|some)\s+/i, '').trim();
  const plain = key(line);
  const water = /^(?:(?:\d+[\d .\/]*\s+(?:cups?|ml|millilitres?|litres?|tbsp|tablespoons?|g|grams?)\s+)?(?:warm |cold |boiling |hot |plain )?water|ice)(?:\b|$)/i;
  if (water.test(line) && !/\b(?:coconut|rose|flower|stock|broth|and|cut|blended|chestnuts?)\b/i.test(line)) {
    return { ignored: 'Plain water or ice' };
  }
  if (/\b(?:optional|for garnish|to garnish|for garnishing)\b/i.test(line) && !/\b(?:oil|ghee|butter)\b/i.test(line)) {
    return { ignored: 'Optional ingredient or garnish' };
  }
  if (/^(?:sea |kosher |table |black |rock )?salt(?: and pepper)?$|(?:^|\b)salt\b.*\b(?:to taste|as (?:needed|required|reqd))\b|^to taste salt$/i.test(plain)) {
    return { ignored: 'Unmeasured salt', unknown: ['sodium_mg'] };
  }
  if (/\b(?:bones?|bone in|jointed|skin on|skin and bones|unpeeled|heaped|heaping)\b/i.test(line)) {
    return { issue: 'Edible weight or measure needs review' };
  }
  if (/\s+or\s+/i.test(line)) {
    const [first] = line.split(/\s+or\s+/i);
    const choice = resolveIngredient(first.replace(/\s*\(\s*$/, ''), ifctIndex, profiles);
    if (!choice.id) return { issue: 'Ingredient alternatives need review' };
    return { ...choice, measure: `${choice.measure}, using the first stated alternative` };
  }
  const parsed = measurement(line);
  if (parsed.issue) return parsed;
  const { first, last, unit, name, packGrams } = parsed;
  if (/^(?:(?:hot|cold|warm|boiling|plain) )?water(?: for .+)?$/i.test(key(name))) return { ignored: 'Plain water' };
  const ordinaryId = /^(?:lemon|lime)\s*,?\s+juice of\b/i.test(name) || /^juice of (?:a )?(?:lemon|lime)\b/i.test(name)
    ? /\blime\b/i.test(name) ? 'fdc:168156' : 'fdc:167747'
    : findProfile(name, ifctIndex, profiles);
  const reviewed = ordinaryId ? null : profiles.reviewedMatches?.get(ingredientName(name).normalized);
  const id = ordinaryId ?? reviewed?.profileId;
  const profile = profiles.get(id);
  if (!profile || REQUIRED_NUTRIENTS.some(key => !Number.isFinite(profile.values[key]))) {
    return { issue: 'Ingredient profile missing', name: ingredientName(name).normalized };
  }
  if (!(first > 0 && last >= first)) {
    if (/^(?:fdc:(?:169997|170416|173475|170931)|ifct:G010)$/.test(id)) {
      return { id, grams: 2, low: 0.2, high: 5, measure: 'Bounded estimate for a small fresh herb or pepper addition' };
    }
    return { issue: 'Ingredient quantity missing', name };
  }
  const { preparation, size } = ingredientName(name);
  let conversion;
  let tolerance = 0;
  if (MASS[unit]) conversion = { factor: MASS[unit], label: unit };
  else if (packGrams && /^fdc:17380[01]$/.test(id)) {
    conversion = countFactor(profile, 'can');
    // The recorded standard can is comparable to the explicitly listed 14–16 oz can.
    if (packGrams < 396 || packGrams > 454) conversion = null;
    tolerance = 0.15;
  } else if (VOLUME[unit]) {
    conversion = volumeFactor(profile, unit, preparation);
    tolerance = /\b(?:oil|milk|vinegar|juice)\b/i.test(profile.name) ? 0.08 : 0.15;
    if (!conversion && sameSpicePortions[id] && profiles.has(sameSpicePortions[id])) {
      const weightForm = /\b(?:whole|peppercorns?)\b/i.test(name) ? 'whole' : preparation;
      conversion = volumeFactor(profiles.get(sameSpicePortions[id]), unit, weightForm);
      if (conversion) conversion.label += ' USDA weight for the same spice';
      tolerance = 0.25;
    }
    if (!conversion && id === 'fdc:171304') {
      conversion = volumeFactor(profiles.get('fdc:171284'), unit, preparation);
      if (conversion) conversion.label += ' whole-milk yogurt reference';
      tolerance = 0.20;
    }
    if (!conversion && id === 'fdc:170568') {
      conversion = volumeFactor(profiles.get('fdc:170567'), unit, 'ground');
      if (conversion) conversion.label += ' USDA ground almond reference';
      tolerance = 0.20;
    }
    if (!conversion && id === 'ifct:G010' && VOLUME[unit] <= 30) {
      conversion = { factor: 16 / 240 * VOLUME[unit], label: 'Bounded fresh leaf measure using USDA cilantro volume' };
      tolerance = 0.65;
    }
    if (!conversion && /^ifct:B(?:001|003|021)$/.test(id)) {
      conversion = { factor: 200 / 240 * VOLUME[unit], label: 'Dry pulse weight bracketed using USDA raw lentils and mung beans' };
      tolerance = 0.18;
    }
    if (/^reference:(?:garamMasala|gingerGarlic)$/.test(id) && conversion) tolerance = 0.30;
  } else if (!packGrams) {
    const countUnit = !unit && /\bjuice of\b/i.test(name) ? 'fruit' : unit;
    conversion = countFactor(id === 'fdc:170106' ? profiles.get('fdc:169395') : profile, countUnit, size);
    tolerance = 0.20;
    if (!conversion && id === 'fdc:169230' && !unit) {
      conversion = countFactor(profile, 'clove');
      tolerance = 0.45;
    }
    const smallSeasoning = (unit === 'pinch' || unit === 'pinches') &&
      (/\b(?:spices|salt)\b/i.test(profile.name) || sameSpicePortions[id])
      ? [0.3, 0.50] : !unit || /^(?:pods?|leaves?|leaf|sticks?|inch(?:es)?)$/.test(unit)
      ? (id === 'ifct:G010' ? [0.18, 0.75]
        : id === 'fdc:170917' ? [0.2, 0.6]
        : id === 'fdc:170919' ? [0.2, 0.6]
        : id === 'fdc:171321' ? [0.15, 0.5]
        : id === 'fdc:171320' && /\b(?:stick|piece)/i.test(name) ? [unit.startsWith('inch') ? 0.6 : 2, 0.55]
        : id === 'fdc:169231' && /^inch/.test(unit) ? [7, 0.5] : null) : null;
    if (!conversion && smallSeasoning) {
      conversion = { factor: smallSeasoning[0], label: 'Bounded estimate for a small culinary measure' };
      tolerance = smallSeasoning[1];
    }
  }
  if (!conversion) return { issue: 'No reference weight for unit', name, unit };
  return { id, grams: (first + last) / 2 * conversion.factor,
    low: first * conversion.factor * (1 - tolerance), high: last * conversion.factor * (1 + tolerance),
    measure: conversion.label,
    ...(reviewed && { matchReview: { model: reviewed.model, note: reviewed.review } }) };
}

const LOSS_RISK = /\b(?:deep[ -]+fr(?:y|ied|ying)|shallow[ -]+fr(?:y|ied|ying)|air[ -]+fr(?:y|ied|ying)|deep fryer|discard(?:ed)? (?:the |any |excess )?(?:marinade|fat|drippings)|drain(?:ed)? (?:on|off) (?:paper|excess)|(?:more|additional) (?:oil|ghee|butter))\b/i;
const MARINADE = /\b(?:marinade|marinat(?:e|ed|ing))\b/i;

export function servingRange(value) {
  const words = { one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10' };
  const candidates = [value].flat().filter(v => typeof v === 'string' || typeof v === 'number').map(v =>
    clean(String(v)).replace(/^serves (one|two|three|four|five|six|seven|eight|nine|ten)(?: as a side)?$/i,
      (_, number) => 'serves ' + words[number.toLowerCase()]).replace(/\u0938\u0930\u094d\u0935\u093f\u0902\u0917\u094d\u0938/g, 'servings'));
  for (const text of candidates) {
    const dozen = /^(\d+)\s+dozen\b/i.exec(text);
    if (dozen && Number(dozen[1]) > 0) return { low: 12 * Number(dozen[1]), high: 12 * Number(dozen[1]), piece: true };
  }
  for (const text of candidates) {
    const match = new RegExp(`(?:^|,\\s*)(?:(?:serves|makes|yields?)\\s+)?(${NUM})(?:\\s*-\\s*(${NUM}))?\\s*((?:(?:big|small|medium|large|cake|chicken|lamb|kathi|dahi)\\s+)?(?:servings?|serving\\(s\\)|people|persons?|portions?|side dishes|nos?|slices?|pieces?|squares?|glasses|fillets?|egg halves|cookies|muffins|balls|pancakes|parathas|rotis|burgers|rolls|buns|popsicles|tikkis|patties|samosas|lad(?:d)?oos?|vadas?|tacos|sandwich(?:es)?|dumplings|cups?|quarts?|pints?|tbsp|ml|grams?|g|kg))?(?:\\s+(?:yield|approximately))?\\.?$`, 'i').exec(text);
    if (!match) continue;
    const unit = (match[3] ?? '').toLowerCase();
    const multiplier = /^quarts?$/.test(unit) ? 4 : /^pints?$/.test(unit) ? 2 :
      unit === 'ml' ? 1 / 240 : unit === 'kg' ? 1000 : 1;
    const low = quantity(match[1]) * multiplier;
    const high = quantity(match[2] ?? match[1]) * multiplier;
    if (low <= 0 || high < low) continue;
    const piece = /^(?:cups?|quarts?|pints?|ml)$/.test(unit) ? 'cup' : unit === 'tbsp' ? 'tablespoon' :
      Boolean(unit && !/^(?:serving|people|person|portion|side dish)/.test(unit));
    const next = { low, high, piece, ...(/^(?:g|grams?|kg)$/.test(unit) && { byMass: true }) };
    // Prefer the named unit when the publisher gives both numeric and descriptive yields.
    if (match[3] || /^serves /i.test(text)) return next;
    if (!candidates.some(value => value.startsWith(text + ' '))) return next;
  }
  return null;
}

export function recoverIngredients(card, source, name, ifctIndex, profiles, table = null) {
  const servings = servingRange(card.recipeYield);
  if (!servings) return { blockers: [{ issue: 'Yield could not be converted into servings or pieces' }] };
  const lines = Array.isArray(card.ingredients) ? card.ingredients.filter(line => typeof line === 'string' && line.trim()) : [];
  if (!lines.length) return { blockers: [{ issue: 'No ingredient lines' }] };
  const instructions = JSON.stringify(card.instructions ?? '');
  const method = [name, instructions, ...lines].join(' ');
  if (LOSS_RISK.test(method) || (MARINADE.test(method) && !/\b(?:add|pour in|stir in) (?:all |the )?marinade\b/i.test(instructions))) {
    return { blockers: [{ issue: 'Retained cooking fat or marinade needs review' }] };
  }
  if (!card.instructions) return { blockers: [{ issue: 'Cooking directions missing' }] };
  const measurements = [];
  const blockers = [];
  const amounts = new Map();
  const unknown = new Set();
  let uncountedGrams = 0;
  let uncountedKcal = 0;
  for (const [position, line] of lines.entries()) {
    let result = resolveIngredient(line, ifctIndex, profiles);
    if (table?.columns.length === lines.length && ['Ingredient profile missing', 'No reference weight for unit'].includes(result.issue)) {
      result = resolveTableIngredient(line, table.columns[position], table, position, profiles) ?? result;
    }
    const trace = result.issue && traceSeasoning(line);
    if (trace) {
      uncountedGrams += trace.grams;
      uncountedKcal += trace.kcal;
      measurements.push({ raw: line, ignored: `Small seasoning with no matched profile. Upper weight bound ${trace.grams.toFixed(2)} g.` });
      continue;
    }
    if (result.issue) { blockers.push({ raw: line, ...result }); continue; }
    const { unknown: missing, ...item } = result;
    measurements.push({ raw: line, ...item });
    for (const nutrient of missing ?? []) unknown.add(nutrient);
    if (!item.id) continue;
    const total = amounts.get(item.id) ?? { grams: 0, low: 0, high: 0 };
    amounts.set(item.id, { grams: total.grams + item.grams, low: total.low + item.low, high: total.high + item.high });
  }
  if (blockers.length || !amounts.size) return { blockers };
  let tableEnergy = 0;
  let totalEnergy = 0;
  for (const [id, amount] of amounts) {
    const energy = profiles.get(id).values.kcal * amount.grams / 100;
    totalEnergy += energy;
    if (id.startsWith('table:')) tableEnergy += energy;
  }
  if (tableEnergy > Math.max(40, totalEnergy * 0.30)) return {
    blockers: [{ issue: 'Too much of the recipe depends on the publisher ingredient table' }],
  };
  const uncertaintyDivisor = servings.byMass ? servings.low / 100 : servings.low;
  if (uncountedGrams / uncertaintyDivisor > 1 || uncountedKcal > totalEnergy * 0.05) return {
    blockers: [{ issue: 'Unmatched seasonings could materially affect the calculation' }],
  };
  if (uncountedKcal) {
    for (const nutrient of ['fiber_g', 'sugar_g', 'sat_fat_g', 'sodium_mg', 'calcium_mg', 'iron_mg', 'potassium_mg']) unknown.add(nutrient);
  }
  const estimated = Boolean(uncountedKcal) || servings.low !== servings.high || measurements.some(m => (m.id &&
    (m.low !== m.high || m.id.startsWith('reference:') || m.matchReview || m.measure.includes('first stated alternative'))) ||
    m.ignored === 'Optional ingredient or garnish');
  const count = (servings.low + servings.high) / 2;
  const basis = value => servings.byMass ? { yieldGrams: value } : { servings: value };
  const scenario = (bound, portionCount) => ({
    basis: basis(portionCount),
    grams: Object.fromEntries([...amounts].map(([id, amount]) => [id, amount[bound]])),
  });
  const portion = servings.byMass ? '100 g' : typeof servings.piece === 'string' ? servings.piece : servings.piece ? 'piece' : 'serving';
  const note = `Reconstructed from the publisher's stated ingredient amounts and yield. Reference portions and any checked publisher ingredient columns are recorded in the audit. Reports nutrition per ${portion}. Omitted ingredients are listed. The estimate range includes the upper calorie bound for any unmatched small seasonings.`;
  return { plan: {
    mode: 'ingredients', source, basis: basis(count), unknown: [...unknown],
    ingredients: [...amounts].map(([id, amount]) => [id, amount.grams]), measurements, note, estimated,
    ...(estimated || servings.piece ? { label: `${name} (per ${portion}${estimated ? ', estimated' : ''})` } : {}),
    ...(estimated && { estimateCheck: {
      note: 'Tests low and high reference weights and the stated serving range, jointly.',
      scenarios: [scenario('low', servings.high), scenario('high', servings.low)],
      ...(uncountedKcal && { uncountedKcal: uncountedKcal / uncertaintyDivisor }),
    } }),
  } };
}
