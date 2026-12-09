import { load } from 'cheerio';
import { readCsv, REQUIRED_NUTRIENTS, OPTIONAL_NUTRIENTS } from '../../pack-builder/src/index.ts';
import { loadRecoveryData } from './trialPlans.mjs';
import { key, NUTRIENTS } from './sources.mjs';

// ─── 1. Complete 11-Nutrient IFCT 2017 + USDA SR Legacy Profile Loader ─────────

const IFCT_ZERO_CARB_GROUPS = new Set([
  'Egg and Egg Products',
  'Poultry',
  'Animal Meat',
  'Marine Fish',
  'Marine Shellfish',
  'Marine Mollusks',
  'Fresh Water Fish and Shellfish',
  'Edible Oils and Fats',
]);

const IFCT_ZERO_FIBER_GROUPS = new Set([
  ...IFCT_ZERO_CARB_GROUPS,
  'Milk and Milk Products',
  'Sugars',
  'Miscellaneous Foods',
]);

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Loads all 542 IFCT 2017 foods (with all 11 nutrients including fsugar -> sugar_g,
 * true biological zeros, and fixes for N001 & T001-T014 energy transcriptions)
 * merged with all 7,793 USDA SR Legacy foods + verified Indian spice blends.
 */
export async function loadCompleteProfiles(config) {
  const { profiles: baseProfiles, ifct } = await loadRecoveryData(config);
  const profiles = new Map();

  // Copy all USDA SR Legacy profiles and complete deterministic zero nutrients
  for (const [id, p] of baseProfiles) {
    if (!id.startsWith('fdc:')) continue;
    const values = { ...p.values };
    if (values.carbs_g === 0) {
      if (values.fiber_g == null) values.fiber_g = 0;
      if (values.sugar_g == null) values.sugar_g = 0;
    }
    if (values.fat_g === 0 && values.sat_fat_g == null) {
      values.sat_fat_g = 0;
    }
    profiles.set(id, { ...p, sourceKind: 'usda', values });
  }

  // Re-read IFCT 2017 directly with fsugar + food group biological zero rules
  const ifctCols = [
    'code', 'name', 'lang', 'grup',
    'enerc', 'protcnt', 'choavldf', 'fibtg', 'fatce', 'fsugar', 'fasat',
    'na', 'ca', 'fe', 'k',
  ];
  const ifctRows = [];
  for await (const row of readCsv(config.ifct.csv, ifctCols)) {
    const code = row.code.trim();
    const name = row.name.trim();
    const grup = (row.grup || '').trim();
    if (!code || !name) continue;

    const zeroCarb = IFCT_ZERO_CARB_GROUPS.has(grup);
    const zeroFiber = IFCT_ZERO_FIBER_GROUPS.has(grup);

    const prot = numOrNull(row.protcnt) ?? 0;
    const fat = numOrNull(row.fatce) ?? 0;
    const availCarb = zeroCarb ? 0 : (numOrNull(row.choavldf) ?? 0);
    const fiber = zeroFiber ? 0 : (numOrNull(row.fibtg) ?? 0);
    const carbs = availCarb + fiber;
    const fsugar = zeroCarb ? 0 : numOrNull(row.fsugar);
    const satFat = fat === 0 ? 0 : numOrNull(row.fasat);
    const na = numOrNull(row.na);
    const ca = numOrNull(row.ca);
    const fe = numOrNull(row.fe);
    const k = numOrNull(row.k);

    let kcal = numOrNull(row.enerc);
    kcal = kcal !== null ? kcal / 4.184 : null;

    // Fix audited IFCT CSV transcription anomalies:
    // 1. T001-T014 Edible Oils and Fats have enerc=0 in CSV despite fatce=100
    if (grup === 'Edible Oils and Fats' && fat >= 95 && (!kcal || kcal < 100)) {
      kcal = code === 'T013' ? 876 : 884;
    }
    // 2. N001 Chicken leg skinless has enerc=1605 kJ (383.6 kcal, 2x Atwater 191.5)
    if (code === 'N001' && kcal > 300) {
      kcal = prot * 4 + fat * 9;
    }
    if (kcal === null || kcal === 0) {
      const atw = prot * 4 + availCarb * 4 + fiber * 2 + fat * 9;
      if (atw > 0) kcal = atw;
    }

    const values = {
      kcal: kcal ?? 0,
      protein_g: prot,
      carbs_g: carbs,
      fat_g: fat,
      fiber_g: fiber,
      sugar_g: fsugar ?? (carbs === 0 ? 0 : null),
      sat_fat_g: satFat,
      sodium_mg: na !== null ? na * 1000 : (grup === 'Edible Oils and Fats' ? 0 : null),
      calcium_mg: ca !== null ? ca * 1000 : (grup === 'Edible Oils and Fats' ? 0 : null),
      iron_mg: fe !== null ? fe * 1000 : (grup === 'Edible Oils and Fats' ? 0 : null),
      potassium_mg: k !== null ? k * 1000 : (grup === 'Edible Oils and Fats' ? 0 : null),
    };

    const id = `ifct:${code}`;
    const aliases = (row.lang || '')
      .split(';')
      .map(part => part.trim().replace(/^\p{L}+\.\s*/u, '').replace(/\.$/, ''))
      .filter(Boolean);

    const profile = {
      id,
      name,
      group: grup,
      source: 'https://www.nin.res.in/ebooks/IFCT2017.pdf',
      sourceKind: 'ifct',
      aliases,
      values,
      units: [],
    };
    profiles.set(id, profile);
    ifctRows.push({ id, name, aliases, per100g: values, group: grup });
  }

  // Helper to create verified equal- or weighted-blend reference profiles from real FDC/IFCT components
  const makeBlend = (id, name, components, units = []) => {
    const totalW = components.reduce((s, [, w]) => s + w, 0);
    const values = {};
    for (const nut of NUTRIENTS) {
      let sum = 0;
      let wCov = 0;
      for (const [cid, w] of components) {
        const v = profiles.get(cid)?.values?.[nut];
        if (Number.isFinite(v)) {
          sum += v * w;
          wCov += w;
        }
      }
      values[nut] = wCov >= totalW * 0.7 ? sum / wCov : null;
    }
    profiles.set(id, {
      id,
      name,
      source: 'Composite blend of USDA SR Legacy & IFCT 2017 components',
      sourceKind: 'blend',
      values,
      units,
    });
  };

  // Standard Indian culinary blends computed strictly from USDA/IFCT base spices
  makeBlend(
    'reference:gingerGarlic',
    'Ginger garlic paste (50/50 raw blend)',
    [['fdc:169231', 0.5], ['fdc:169230', 0.5]],
    [{ label: '1 tsp', grams: 5 }, { label: '1 tbsp', grams: 15 }, { label: '1 cup', grams: 240 }],
  );
  makeBlend(
    'reference:garamMasala',
    'Garam masala (ground spice blend)',
    [
      ['fdc:170922', 0.30], // coriander
      ['fdc:170923', 0.25], // cumin
      ['fdc:170931', 0.15], // black pepper
      ['fdc:171320', 0.12], // cinnamon
      ['fdc:170919', 0.10], // cardamom
      ['fdc:171321', 0.08], // cloves
    ],
    [{ label: '1 tsp', grams: 2.2 }, { label: '1 tbsp', grams: 6.6 }],
  );
  makeBlend(
    'reference:chaatMasala',
    'Chaat masala (spice & black salt blend)',
    [
      ['fdc:173468', 0.28], // salt/black salt
      ['fdc:170923', 0.25], // cumin
      ['fdc:170922', 0.20], // coriander
      ['fdc:170926', 0.10], // dried ginger
      ['fdc:170931', 0.07], // black pepper
      ['fdc:170932', 0.05], // red chilli
      ['ifct:G019', 0.05],  // asafoetida
    ],
    [{ label: '1 tsp', grams: 3.0 }, { label: '1 tbsp', grams: 9.0 }],
  );
  makeBlend(
    'reference:sambarPowder',
    'Sambar / Rasam / Indian curry masala powder',
    [
      ['fdc:170922', 0.35], // coriander
      ['fdc:170932', 0.20], // red chilli
      ['fdc:170923', 0.15], // cumin
      ['ifct:B001', 0.12],  // chana dal
      ['fdc:171324', 0.08], // fenugreek
      ['fdc:172231', 0.05], // turmeric
      ['fdc:170931', 0.05], // black pepper
    ],
    [{ label: '1 tsp', grams: 2.4 }, { label: '1 tbsp', grams: 7.2 }],
  );
  makeBlend(
    'reference:amchur',
    'Dry mango powder (amchur)',
    [['ifct:E064', 0.5], ['fdc:170922', 0.25], ['fdc:169910', 0.25]],
    [{ label: '1 tsp', grams: 2.5 }, { label: '1 tbsp', grams: 7.5 }],
  );

  // Build exact-name indices for IFCT and USDA
  const ifctExact = new Map();
  const addIfctName = (rawName, id) => {
    const k = key(rawName);
    if (!k || k.length < 3) return;
    if (!ifctExact.has(k)) ifctExact.set(k, new Set());
    ifctExact.get(k).add(id);
  };
  for (const row of ifctRows) {
    addIfctName(row.name, row.id);
    for (const a of row.aliases) addIfctName(a, row.id);
  }

  const fdcExact = new Map();
  for (const [id, p] of profiles) {
    if (!id.startsWith('fdc:')) continue;
    const cands = [key(p.name)];
    const rawM = /^([^,]+), raw$/i.exec(p.name);
    const spiceM = /^Spices, ([^,]+)(?:, (ground|whole))?$/i.exec(p.name);
    if (rawM) cands.push(key(rawM[1]));
    if (spiceM) cands.push(key(spiceM[2] ? `${spiceM[2]} ${spiceM[1]}` : spiceM[1]));
    for (const c of new Set(cands)) {
      if (!c) continue;
      if (!fdcExact.has(c)) fdcExact.set(c, []);
      fdcExact.get(c).push(id);
    }
  }

  return { profiles, ifctRows, ifctExact, fdcExact };
}

// ─── 2. Verified Curated Indian Staple Aliases (100% Verified Local IDs) ─────

const VERIFIED_ALIASES = {
  // Oils & Fats (USDA SR Legacy preferred for exact tbsp/tsp/cup units + complete 11 nutrients)
  'fdc:172336': 'oil|vegetable oil|cooking oil|refined oil|neutral oil|canola oil|salad oil|oil cooking|refined vegetable oil|refined cooking oil|veg oil|oil frying|oil deep frying|oil shallow frying|oil greasing|oil tempering|oil tadka|oil roasting',
  'fdc:171013': 'rice bran oil|ricebran oil',
  'fdc:171017': 'sunflower oil|sunflower cooking oil|refined sunflower oil',
  'fdc:171410': 'groundnut oil|peanut oil|cold pressed groundnut oil|moongfali oil',
  'fdc:172337': 'mustard oil|sarson ka tel|kachi ghani mustard oil',
  'fdc:171412': 'coconut oil|virgin coconut oil|extra virgin coconut oil',
  'fdc:171016': 'sesame oil|gingelly oil|til oil|indian sesame oil|toasted sesame oil|nalla ennai',
  'fdc:171413': 'olive oil|extra virgin olive oil|evoo|virgin olive oil|light olive oil',
  'fdc:171029': 'corn oil',
  'fdc:171411': 'soybean oil|soyabean oil|soya oil',
  'ifct:T014': 'vanaspati|dalda|vegetable ghee',
  'fdc:173412': 'ghee|clarified butter|ghee clarified butter|pure ghee|desi ghee|cow ghee|melted ghee|homemade ghee',
  'fdc:173430': 'butter|unsalted butter|melted butter|softened butter|cold butter|white butter|makhan|homemade butter',
  'fdc:173410': 'salted butter|amul butter',

  // Flours, Grains, Millets, Rice
  'ifct:A019': 'whole wheat flour|wheat flour|atta|wheat atta|gehun ka atta|chapati flour|roti flour|wholewheat flour',
  'fdc:169761': 'all purpose flour|maida|plain flour|flour|white flour|refined flour|all purpose flour maida|ap flour|refined wheat flour',
  'fdc:168895': 'self raising flour|self rising flour|self raising flour maida',
  'fdc:169714': 'rice flour|chawal ka atta|idiyappam flour|pathiri podi|white rice flour',
  'fdc:174288': 'besan|gram flour|chickpea flour|bengal gram flour|garbanzo flour|chana dal flour|kadala mavu|kadalai maavu',
  'fdc:168933': 'semolina|rava|sooji|suji|bombay rava|fine rava|coarse rava|upma rava|chiroti rava|roasted rava|roasted sooji|coarse semolina|fine semolina',
  'fdc:169698': 'cornflour|corn flour|cornstarch|corn starch',
  'ifct:A010': 'ragi|ragi flour|finger millet|finger millet flour|nachni|nachni flour|kelvaragu',
  'ifct:A005': 'jowar|jowar flour|sorghum|sorghum flour',
  'ifct:A003': 'bajra|bajra flour|pearl millet|pearl millet flour|kambu',
  'ifct:A006': 'makki ka atta|maize flour|cornmeal|yellow cornmeal|corn meal',
  'ifct:A011': 'poha|flattened rice|beaten rice|rice flakes|thick poha|thin poha|aval|atukulu|avalakki|red poha',
  'ifct:A012': 'puffed rice|murmura|mamra|kurmura|pori|mandakki|borugulu|muri|makhana|fox nuts|fox nut|lotus seeds|lotus seed|phool makhana',
  'ifct:A023': 'vermicelli|seviyan|semiya|sevai|roasted vermicelli|wheat vermicelli|roasted semiya',
  'ifct:A021': 'dalia|daliya|broken wheat|cracked wheat|bulgur|bulgur wheat|lapsi|samba rava|wheat rava',
  'ifct:A004': 'barley|pearl barley|jau',
  'ifct:A009': 'quinoa',
  'ifct:A002': 'amaranth|amaranth flour|rajgira|rajgira flour',
  'ifct:A016': 'little millet|samai|sama|samak rice|barnyard millet|kodo millet|foxtail millet|millet',
  'fdc:168877': 'rice|white rice|basmati rice|long grain rice|raw rice|milled rice|milled raw rice|sona masoori rice|ponni rice|idli rice|parboiled rice|short grain rice|gobindobhog rice|jeera samba rice|seeraga samba rice|kolam rice|jasmine rice',
  'fdc:168935': 'cooked rice|rice cooked|cooked white rice|white rice cooked|cooked basmati rice|basmati rice cooked|steamed rice|leftover rice|boiled rice|rice boiled',
  'fdc:169703': 'brown rice|raw brown rice',
  'fdc:169704': 'cooked brown rice',
  'fdc:173904': 'oats|rolled oats|quick oats|quick cooking oats|instant oats|old fashioned oats|oats flour|powdered oats|steel cut oats',
  'fdc:169717': 'sabudana|sago|tapioca pearls|sago pearls|javvarisi',
  'fdc:174925': 'bread|white bread|bread slices|bread slice|sandwich bread|pav|bun|burger bun|dinner roll|pav bun|ladi pav',
  'fdc:172688': 'wheat bread|whole wheat bread|brown bread|multigrain bread|wholemeal bread',
  'fdc:174928': 'bread crumbs|breadcrumbs|panko|panko breadcrumbs|fresh breadcrumbs|dry breadcrumbs',
  'fdc:169736': 'pasta|penne|macaroni|spaghetti|fusilli|farfalle',
  'fdc:169731': 'noodles|hakka noodles|egg noodles|instant noodles|rice noodles|chowmein noodles|ramen noodles',

  // Dals, Pulses, Legumes (IFCT 2017 authentic Indian dals!)
  'ifct:B021': 'toor dal|tur dal|arhar dal|tuvar dal|split pigeon peas|pigeon peas|red gram dal|kandi pappu|thuvaram paruppu|toor dhal',
  'ifct:B010': 'moong dal|yellow moong dal|split moong dal|mung dal|green gram dal|pesara pappu|paasi paruppu|split yellow moong dal|dhuli moong dal',
  'ifct:B011': 'whole moong|green moong|whole green gram|mung beans|moong beans|whole moong dal|green moong dal|sprouted moong|moong sprouts|sabut moong',
  'ifct:B001': 'chana dal|channa dal|bengal gram dal|split bengal gram|kadalai paruppu|senaga pappu|roasted chana dal|dalia|pottukadalai|fried gram|roasted gram|roasted bengal gram',
  'ifct:B002': 'kala chana|black chana|brown chana|whole bengal gram|black chickpeas|desi chana|chana',
  'ifct:B003': 'urad dal|urad dhal|split urad dal|white urad dal|black gram dal|ulundhu|minapappu|split black gram|dhuli urad dal|skinless urad dal|urad dal white',
  'ifct:B004': 'whole urad dal|sabut urad|black urad dal|whole black gram|kali dal|urad dal black',
  'ifct:B013': 'masoor dal|red lentils|red lentil|split red lentils|pink lentils|orange lentils|mysore dal|masur dal',
  'ifct:B014': 'whole masoor|brown lentils|sabut masoor|whole masoor dal|masoor|lentils|green lentils',
  'ifct:B020': 'rajma|rajmah|kidney beans|red kidney beans|dry kidney beans',
  'fdc:175194': 'cooked rajma|boiled rajma|canned kidney beans|cooked kidney beans',
  'fdc:173756': 'chickpeas|kabuli chana|chole|chana kabuli|garbanzo beans|white chickpeas|dry chickpeas|dried chickpeas',
  'fdc:173757': 'boiled chickpeas|cooked chickpeas|boiled chana|cooked chana|boiled kabuli chana',
  'fdc:173800': 'canned chickpeas|canned garbanzo beans|chickpeas drained|garbanzo beans drained',
  'fdc:173801': 'chickpeas drained and rinsed|garbanzo beans drained and rinsed',
  'ifct:B006': 'lobia|black eyed peas|cowpeas|chawli|karamani|alasandalu|black eyed beans',
  'ifct:B012': 'horse gram|kulthi|kollu|ulavalu',
  'ifct:B016': 'matki|moth beans|moth bean|moth|sprouted matki',
  'ifct:B017': 'dried peas|dry peas|white peas|vatana|safed vatana|dried green peas|ragda peas|yellow peas|matar dry',
  'fdc:172421': 'cooked lentils|boiled lentils|cooked dal|cooked toor dal|cooked moong dal|boiled dal',
  'fdc:173735': 'black beans|cooked black beans|canned black beans',
  'fdc:174275': 'soya chunks|soy chunks|meal maker|nutrela|soya granules|soy granules|textured vegetable protein|tvp',
  'fdc:172476': 'tofu|firm tofu|extra firm tofu|silken tofu|bean curd',
  'ifct:B025': 'soybeans|soya beans|soyabean|soybean',

  // Dairy & Plant Milks
  'ifct:L003': 'paneer|cottage cheese|indian cottage cheese|paneer cubes|panir|fresh paneer|homemade paneer|malai paneer|grated paneer|crumbled paneer',
  'ifct:L004': 'khoya|khoa|mawa|mawa khoya|khoya mawa|unsweetened khoya|milk solids',
  'fdc:172217': 'milk|whole milk|full fat milk|full cream milk|warm milk|cold milk|boiled milk|cow milk|buffalo milk|fresh milk|regular milk|dairy milk|toned milk|skim milk|low fat milk',
  'fdc:171284': 'curd|dahi|yogurt|yoghurt|plain yogurt|plain yoghurt|plain curd|fresh curd|sour curd|hung curd|thick curd|whisked curd|beaten curd|yogurt curd|curd dahi|curds|set curd',
  'fdc:171304': 'greek yogurt|plain greek yogurt|greek yoghurt',
  'fdc:170886': 'low fat yogurt|plain low fat yogurt|low fat curd|fat free yogurt|yogurt fat free|nonfat yogurt|skim yogurt|skimmed yogurt',
  'fdc:172225': 'buttermilk|chaas|chhas|mattha|majjige|neer mor',
  'fdc:170859': 'cream|fresh cream|heavy cream|heavy whipping cream|whipping cream|malai|double cream|thick cream|cooking cream|amul fresh cream|amul cream|whipped cream',
  'fdc:170857': 'light cream|single cream|low fat cream',
  'fdc:171275': 'condensed milk|sweetened condensed milk|milkmaid|milk maid',
  'fdc:170876': 'milk powder|dry milk powder|skimmed milk powder|full cream milk powder|dairy whitener|dried milk',
  'fdc:170845': 'mozzarella|mozzarella cheese|pizza cheese|cheese|processed cheese|cheese cubes|grated cheese|cheese slices|cheese slice|amul cheese',
  'fdc:173414': 'cheddar|cheddar cheese',
  'fdc:171247': 'parmesan|parmesan cheese|parmigiano',
  'fdc:173418': 'cream cheese|mascarpone',
  'fdc:170851': 'ricotta|ricotta cheese|chenna|chhena|chana',
  'fdc:170172': 'coconut milk|thick coconut milk|thin coconut milk|first coconut milk|second coconut milk|coconut cream',
  'fdc:170173': 'canned coconut milk|unsweetened canned coconut milk|light coconut milk',

  // Sweeteners
  'fdc:169655': 'sugar|white sugar|granulated sugar|caster sugar|castor sugar|raw sugar|cane sugar|organic sugar|crystal sugar|superfine sugar|demerara sugar',
  'fdc:168833': 'brown sugar|light brown sugar|dark brown sugar|soft brown sugar|palm sugar|coconut sugar',
  'fdc:169656': 'powdered sugar|icing sugar|confectioners sugar|sugar powdered|castor sugar powdered|bura|boora|tagar',
  'ifct:I001': 'jaggery|gur|gud|cane jaggery|jaggery powder|powdered jaggery|grated jaggery|palm jaggery|karupatti|vellam|bellam|organic jaggery|nolen gur',
  'fdc:169640': 'honey|raw honey|maple syrup|golden syrup|corn syrup|agave syrup|date syrup',

  // Eggs, Poultry, Meat, Fish, Seafood
  'fdc:171287': 'egg|eggs|whole egg|whole eggs|beaten egg|beaten eggs|large egg|large eggs|medium egg|medium eggs',
  'fdc:173424': 'boiled egg|boiled eggs|hard boiled egg|hard boiled eggs',
  'fdc:172183': 'egg white|egg whites|eggs egg whites',
  'fdc:172184': 'egg yolk|egg yolks',
  'fdc:171052': 'chicken|boneless chicken|chicken pieces|chicken curry cut|whole chicken|chicken meat|chicken cubes|chicken chunks|chicken drumsticks|chicken legs|chicken wings|skinless chicken',
  'fdc:171077': 'chicken breast|chicken breasts|boneless chicken breast|boneless skinless chicken breast|skinless chicken breast|chicken fillets',
  'fdc:173627': 'chicken thigh|chicken thighs|boneless chicken thighs|chicken leg|chicken legs',
  'fdc:171116': 'chicken mince|minced chicken|ground chicken|chicken keema|minced chicken keema',
  'ifct:O001': 'mutton|goat|goat meat|mutton pieces|mutton keema|minced mutton|keema',
  'fdc:172545': 'lamb|lamb meat|lamb shoulder|lamb leg|ground lamb|minced lamb|lamb mince',
  'fdc:171796': 'ground beef|hamburger|hamburger meat|beef mince|minced beef|ground chuck|ground sirloin|ground round|lean ground beef',
  'fdc:171804': 'beef|beef steak|sirloin steak|flank steak|skirt steak|ribeye|beef roast|chuck roast|beef stew meat|stewing beef|beef brisket|beef tenderloin|roast beef|steak|veal',
  'fdc:167818': 'pork|pork chop|pork chops|pork loin|pork tenderloin|pork shoulder|pork butt|pork roast|pork belly|pork ribs|spareribs|baby back ribs',
  'fdc:167902': 'ground pork|pork mince|minced pork',
  'fdc:168277': 'bacon|streaky bacon|smoked bacon|bacon strips|bacon slices|canadian bacon',
  'fdc:173864': 'ham|cooked ham|smoked ham|deli ham|diced ham|sliced ham',
  'fdc:174603': 'prosciutto|pancetta|salami|genoa salami|mortadella|capicola|bologna|cured pork',
  'fdc:172952': 'italian sausage|sausage|pork sausage|sweet italian sausage|hot italian sausage|mild italian sausage|breakfast sausage|smoked sausage|kielbasa|andouille sausage|bratwurst|frankfurter|hot dog',
  'fdc:173859': 'chorizo|mexican chorizo|spanish chorizo|chorizo sausage',
  'fdc:174575': 'pepperoni|pepperoni slices',
  'fdc:171505': 'turkey|ground turkey|turkey breast|cooked turkey|roast turkey',
  'fdc:172410': 'duck|duck breast',
  'fdc:171955': 'cod|cod fillets|haddock|halibut|sea bass|snapper|red snapper|mahi mahi|trout|catfish|pollock|flounder|sole|swordfish',
  'fdc:173709': 'tuna|canned tuna|tuna fish|chunk light tuna|albacore tuna|tuna steaks',
  'fdc:174183': 'anchovies|anchovy|anchovy fillets|anchovy fillet|anchovy paste',
  'fdc:174220': 'scallops|sea scallops|bay scallops',
  'fdc:174214': 'clams|canned clams|minced clams|chopped clams',
  'fdc:174216': 'mussels|oysters',
  'fdc:174223': 'squid|calamari|octopus',
  'fdc:174210': 'prawns|shrimp|fresh prawns|raw prawns|fresh shrimp|raw shrimp|king prawns|tiger prawns|jumbo prawns|peeled prawns|cleaned prawns|jhinga',
  'fdc:171971': 'cooked shrimp|cooked prawns',
  'fdc:175176': 'fish|fish fillets|fish fillet|fish pieces|white fish|tilapia|pomfret|rohu|katla|basa|seer fish|king fish|surmai|cod|haddock|hilsa|bangda',
  'fdc:175167': 'salmon|salmon fillets|salmon fillet',
  'fdc:175122': 'mackerel|sardines|tuna',
  'fdc:174205': 'crab|crab meat|crabmeat',

  // Vegetables (USDA + IFCT Indian veggies!)
  'fdc:170000': 'onion|onions|red onion|red onions|yellow onion|yellow onions|white onion|white onions|big onion|medium onion|large onion|small onion|sliced onion|chopped onion|onion paste|fried onions|birista|pyaz|pyaaz',
  'fdc:170499': 'shallots|shallot|sambar onions|small onions|pearl onions|madras onions|chinna vengayam',
  'fdc:170005': 'spring onion|spring onions|scallion|scallions|green onion|green onions|spring onion greens|scallion greens',
  'fdc:170457': 'tomato|tomatoes|ripe tomato|ripe tomatoes|fresh tomato|fresh tomatoes|red tomatoes|plum tomatoes|roma tomatoes|cherry tomatoes|chopped tomatoes|deseeded tomatoes',
  'fdc:170051': 'canned tomatoes|crushed tomatoes|diced canned tomatoes|canned diced tomatoes|chopped canned tomatoes|tinned tomatoes',
  'fdc:170460': 'tomato puree|fresh tomato puree|homemade tomato puree|canned tomato puree|tomato passata|passata|tomato sauce',
  'fdc:170459': 'tomato paste|concentrated tomato paste',
  'fdc:170026': 'potato|potatoes|aloo|alu|russet potato|russet potatoes|baby potatoes|new potatoes|red potatoes|yukon gold potatoes',
  'fdc:170440': 'boiled potato|boiled potatoes|potatoes boiled|potato boiled|mashed potato|mashed potatoes|boiled and mashed potatoes|cooked potatoes',
  'fdc:168482': 'sweet potato|sweet potatoes|shakarkandi',
  'fdc:170393': 'carrot|carrots|gajar|raw carrots|baby carrots',
  'fdc:169986': 'cauliflower|gobi|gobhi|phool gobhi|cauliflower florets|cauliflower floret',
  'fdc:169975': 'cabbage|green cabbage|white cabbage|patta gobhi|red cabbage|purple cabbage',
  'fdc:168462': 'spinach|palak|baby spinach|spinach leaves|fresh spinach|palak leaves|spinach puree|frozen spinach',
  'fdc:170419': 'peas|green peas|matar|mutter|fresh green peas|fresh peas|shelled peas|boiled green peas',
  'fdc:170016': 'frozen peas|frozen green peas',
  'fdc:170427': 'capsicum|green capsicum|bell pepper|green bell pepper|green bell peppers|green capsicums|shimla mirch|mixed bell peppers|colored bell peppers|yellow bell pepper|yellow capsicum|orange bell pepper',
  'fdc:170108': 'red bell pepper|red capsicum|red bell peppers|red capsicums',
  'fdc:169228': 'brinjal|eggplant|aubergine|baingan|eggplants|brinjals|small brinjals|purple brinjal|baby eggplants',
  'fdc:169225': 'cucumber|cucumbers|kheera|kakdi|english cucumber',
  'fdc:169260': 'okra|bhindi|ladies finger|lady finger|ladyfinger|vendakkai|bendakaya',
  'ifct:D007': 'bottle gourd|lauki|dudhi|ghiya|sorakaya|suraikkai|calabash',
  'ifct:D068': 'ridge gourd|turai|tori|beerakaya|peerkangai|sponge gourd|nenua|gilki',
  'ifct:D004': 'bitter gourd|karela|pavakkai|kakarakaya|bitter melon',
  'ifct:D070': 'snake gourd|padwal|pudalangai|potlakaya',
  'ifct:D001': 'ash gourd|petha|winter melon|white pumpkin|poosanikai|boodida gummadikaya',
  'ifct:D054': 'ivy gourd|tindora|tendli|kundru|kovakkai|dondakaya|kovai|parwal|pointed gourd|potol',
  'ifct:D066': 'pumpkin|kaddu|red pumpkin|yellow pumpkin|butternut squash|squash|bhopla',
  'ifct:D046': 'drumstick|drumsticks|moringa|murungakkai|mulakkada|sahjan',
  'ifct:D063': 'raw banana|green banana|plantain|raw plantain|vazhakkai|aratikaya|kachcha kela',
  'ifct:F004': 'arbi|colocasia|taro|taro root|seppankizhangu|chamadumpa|eddoe',
  'ifct:F017': 'yam|suran|elephant foot yam|jimikand|chenai|senai kizhangu',
  'ifct:F012': 'radish|mooli|muli|daikon|white radish|mullangi',
  'fdc:170465': 'turnip|turnips|shalgam',
  'ifct:F001': 'beetroot|beet|beets|beetroots|chukandar',
  'fdc:169961': 'french beans|green beans|beans|string beans|haricot beans|chopped beans',
  'ifct:D039': 'cluster beans|gawar|gavar|guar|kothavarangai|goruchikkudu',
  'ifct:D032': 'broad beans|avarakkai|sem|valor|papdi|flat beans|hyacinth beans',
  'ifct:J001': 'mushroom|mushrooms|button mushrooms|button mushroom|white mushrooms|cremini mushrooms|portobello mushrooms',
  'fdc:169998': 'corn|sweet corn|sweet corn kernels|corn kernels|american corn|boiled sweet corn|frozen corn|canned corn',
  'ifct:D042': 'baby corn|babycorn',
  'fdc:170379': 'broccoli|broccoli florets',
  'ifct:D077': 'zucchini|courgette|green zucchini|yellow zucchini',
  'ifct:C020': 'methi|methi leaves|fenugreek leaves|fresh fenugreek leaves|fresh methi|fresh methi leaves',
  'ifct:C002': 'amaranth leaves|chaulai|thotakura|keerai|red amaranth|greens|saag|sarson|mustard greens|bathua|sorrel leaves|gongura',
  'ifct:C019': 'drumstick leaves|moringa leaves|murungai keerai',
  'ifct:D059': 'raw papaya|green papaya',
  'ifct:D051': 'raw jackfruit|kathal|jackfruit|young jackfruit',

  // Aromatics, Herbs, Chillies, Spices
  'fdc:169230': 'garlic|garlic cloves|garlic clove|fresh garlic|garlic pods|garlic pod|garlic paste|minced garlic|crushed garlic|chopped garlic|lahsun|lehsun|poondu',
  'fdc:169231': 'ginger|fresh ginger|ginger root|ginger paste|grated ginger|chopped ginger|minced ginger|ginger juliennes|adrak|inji|ginger piece|ginger inch',
  'reference:gingerGarlic': 'ginger garlic paste|ginger and garlic paste|garlic ginger paste|ginger garlic|ginger and garlic|ginger garlic crushed',
  'fdc:169395': 'green chilli|green chillies|chillies green|chilli green|green chili|green chilies|green chilly|chilli|chillies|chili|chilies|fresh green chilli|fresh green chillies|hari mirch|green chillis|green chilis|green chilli paste|green chili paste|thai green chili|serrano chili|jalapeno|jalapenos|slit green chillies',
  'fdc:170106': 'red chilli|red chillies|fresh red chilli|fresh red chillies|red chili|red chilies',
  'fdc:168570': 'dry red chilli|dry red chillies|dried red chilli|dried red chillies|dry red chili|dry red chilies|whole red chilli|whole red chillies|red chilli whole|byadgi chilli|kashmiri red chilli|kashmiri red chillies|dry kashmiri red chilli|dry kashmiri red chillies|dried red chili|red chili flakes|red chilli flakes|dry red chilli flakes|dry red chili flakes|chilli flakes|chili flakes|crushed red pepper|crushed red chilli|guntur chilli',
  'fdc:169997': 'coriander|coriander leaves|fresh coriander|fresh coriander leaves|cilantro|fresh cilantro|cilantro leaves|dhania|dhania leaves|hara dhania|kothmir|koththamalli|coriander sprigs|coriander bunch|coriander leaf',
  'fdc:173475': 'mint|mint leaves|fresh mint|fresh mint leaves|pudina|pudina leaves|mint leaf|mint sprigs',
  'ifct:G010': 'curry leaves|curry leaf|fresh curry leaves|kadi patta|karipatta|karuveppilai|karivepaku|curry leaves sprigs',
  'fdc:170416': 'parsley|fresh parsley|parsley leaves|basil|fresh basil|basil leaves|dill|dill leaves|suva|shepu|celery|thyme|oregano|dried oregano|mixed herbs|italian herbs|italian seasoning|rosemary|chives|lemongrass',
  'fdc:170923': 'cumin|cumin seeds|cumin seed|jeera|jeera seeds|cumin powder|cumin seeds powder|powdered cumin|ground cumin|roasted cumin powder|roasted jeera powder|jeera powder|bhuna jeera|shahi jeera|shah jeera|caraway seeds|black cumin',
  'fdc:170922': 'coriander powder|coriander seeds powder|powdered coriander|dhania powder|ground coriander|coriander seeds|coriander seed|whole coriander|whole coriander seeds|dhania seeds|roasted coriander powder',
  'fdc:172231': 'turmeric|turmeric powder|powdered turmeric|haldi|haldi powder|ground turmeric|manjal podi|pasupu',
  'fdc:170932': 'red chilli powder|red chili powder|powdered red chilli|chilli powder|chili powder|lal mirch|lal mirch powder|kashmiri red chilli powder|kashmiri red chili powder|kashmiri chilli powder|kashmiri chili powder|kashmiri mirch|deggi mirch|degi mirch|cayenne|cayenne pepper|red pepper powder|mirchi powder|chilly powder|red chilly powder|paprika|smoked paprika',
  'fdc:170929': 'mustard|mustard seeds|mustard seed|rai|black mustard seeds|brown mustard seeds|yellow mustard seeds|sarso|sarson|kadugu|avalu|mustard powder|ground mustard',
  'ifct:G019': 'asafoetida|hing|asafetida|heeng|perungayam|inguva|asafoetida powder|hing powder|compounded asafoetida|asafoetida pinch|hing pinch',
  'ifct:G029': 'ajwain|carom seeds|carom seed|omum|bishop weed|ajmo|vamu|nigella seeds|kalonji|onion seeds|black onion seeds',
  'fdc:171324': 'fenugreek|fenugreek seeds|fenugreek seed|methi seeds|methi dana|menthulu|vendhayam|kasuri methi|kasoori methi|dried fenugreek leaves|dry fenugreek leaves',
  'fdc:171323': 'fennel|fennel seeds|fennel seed|saunf|sauf|sombu|variyali|fennel powder|ground fennel|aniseed',
  'fdc:171320': 'cinnamon|cinnamon stick|cinnamon sticks|dalchini|cinnamon powder|powdered cinnamon|ground cinnamon|cinnamon bark|cassia|cinnamon piece|cinnamon inch',
  'fdc:171321': 'cloves|clove|laung|lavang|lavangam|ground cloves|clove powder|powdered cloves',
  'fdc:170919': 'cardamom|green cardamom|cardamom pods|cardamom pods seeds|green cardamom pods|elaichi|elachi|cardamom powder|green cardamom powder|powdered cardamom|powdered green cardamom|ground cardamom|cardamom seeds|elakkai|black cardamom|badi elaichi|moti elaichi|brown cardamom',
  'fdc:170931': 'black pepper|pepper|pepper ground|ground pepper|black pepper powder|powdered black pepper|pepper powder|ground black pepper|freshly ground black pepper|crushed black pepper|black peppercorns|peppercorns|black pepper corns|kali mirch|white pepper|white pepper powder',
  'fdc:170917': 'bay leaf|bay leaves|tej patta|tejpatta|indian bay leaf',
  'fdc:171330': 'poppy seeds|poppy seed|khus khus|posto|khas khas|gasagasalu|white poppy seeds',
  'fdc:171326': 'nutmeg|nutmeg powder|powdered nutmeg|jaiphal|grated nutmeg|mace|javitri|star anise|chakri phool|stone flower|kalpasi',
  'fdc:170926': 'ginger powder|dry ginger powder|dried ginger|sonth|saunth|ground ginger|garlic powder|onion powder',
  'fdc:170934': 'saffron|saffron strands|kesar|kesar strands|zafran|saffron threads',
  'reference:garamMasala': 'garam masala|garam masala powder|gram masala|biryani masala|meat masala|chicken masala|mutton masala|kitchen king masala|sabji masala|sabzi masala|chole masala|chana masala|pav bhaji masala|paneer masala|tandoori masala|curry masala|malvani masala|goda masala|kala masala|panch phoron|five spice|chinese five spice|mixed spice|allspice|pulao masala|rajma masala|dal makhani masala|maggi masala',
  'reference:chaatMasala': 'chaat masala|chat masala|chaat masala powder|jaljeera|jaljeera powder|pani puri masala',
  'reference:sambarPowder': 'sambar powder|sambhar powder|rasam powder|curry powder|madras curry powder|bisi bele bath powder|vangi bath powder|idli podi|gunpowder|milagai podi|karam podi|coriander cumin powder|coriander cumin seeds powder|dhania jeera powder',
  'reference:amchur': 'amchur|amchoor|amchur powder|amchoor powder|dry mango powder|dried mango powder|mango powder|anardana|pomegranate powder|kokum|citric acid',
  'fdc:173468': 'salt|table salt|sea salt|kosher salt|rock salt|sendha namak|black salt|kala namak|pink salt|himalayan salt|fine salt|coarse salt|salt to taste|salt as required|salt as needed',
  'fdc:172803': 'baking powder',
  'fdc:175040': 'baking soda|cooking soda|bicarbonate of soda|sodium bicarbonate|fruit salt|eno|eno fruit salt|soda bicarb|soda bicarbonate',
  'fdc:175043': 'yeast|active yeast|active dry yeast|instant yeast|dry yeast|rapid rise yeast|baker s yeast',

  // Nuts, Seeds, Coconut, Dried Fruits
  'fdc:170169': 'coconut|fresh coconut|grated coconut|fresh grated coconut|freshly grated coconut|coconut grated|coconut pieces|shredded coconut|scraped coconut|nariyal|raw coconut|coconut kernel|coconut kernal',
  'fdc:170170': 'desiccated coconut|dry coconut|dried coconut|coconut kernal dry|coconut kernel dry|kopra|copra|khopra|dry grated coconut|dessicated coconut|dried shredded coconut|dry coconut powder',
  'fdc:170162': 'cashews|cashew|cashewnut|cashewnuts|cashew nuts|cashew nut|kaju|raw cashews|cashew halves|broken cashews|cashew powder|cashew paste',
  'fdc:170567': 'almonds|almond|badam|raw almonds|blanched almonds|sliced almonds|slivered almonds|chopped almonds|almond flakes|soaked almonds|nuts|mixed nuts',
  'fdc:170568': 'almond flour|almond meal|ground almonds|almond powder',
  'fdc:172430': 'peanuts|peanut|groundnuts|groundnut|moongfali|singdana|raw peanuts|roasted peanuts|crushed peanuts|peanut powder|shengdana',
  'fdc:170184': 'pistachios|pistachio|pista|pistachio nuts|slivered pistachios|chopped pistachios',
  'fdc:170187': 'walnuts|walnut|akhrot',
  'fdc:168165': 'raisins|raisin|kishmish|kismis|golden raisins|black raisins|sultanas|sultana raisins|dried cranberries|currants',
  'fdc:168191': 'dates|date|khajoor|khajur|seedless dates|medjool dates|pitted dates|soft dates',
  'fdc:174665': 'figs|dried figs|anjeer',
  'fdc:170150': 'sesame seeds|sesame seed|til|white sesame seeds|black sesame seeds|roasted sesame seeds|gingelly seeds',
  'fdc:169414': 'flax seeds|flaxseed|flaxseeds|alsi|flaxseed powder',
  'fdc:170554': 'chia seeds|chia seed|sabja seeds|basil seeds|tukmaria',
  'fdc:170556': 'pumpkin seeds|melon seeds|magaz|char magaz|watermelon seeds|muskmelon seeds|charoli|chironji',
  'fdc:170562': 'sunflower seeds|sunflower seed',

  // Fruits & Tamarind & Juices
  'ifct:E064': 'tamarind|imli|tamarind pulp|tamarind paste|tamarind extract|tamarind concentrate|seedless tamarind|tamarind water',
  'fdc:167747': 'lemon juice|fresh lemon juice|nimbu ras|lemon',
  'fdc:168156': 'lime juice|fresh lime juice|lime',
  'fdc:169910': 'mango|mangoes|ripe mango|ripe mangoes|mango pulp|mango puree|raw mango|green mango|kairi|aam|mango pieces',
  'fdc:173944': 'banana|bananas|ripe banana|ripe bananas|kela|mashed banana',
  'fdc:171688': 'apple|apples|red apple|green apple',
  'ifct:E055': 'pomegranate|pomegranate seeds|pomegranate arils|anar|anar dana',
  'ifct:E053': 'pineapple|fresh pineapple|pineapple chunks|pineapple pieces|canned pineapple',
  'ifct:E049': 'papaya|ripe papaya',
  'ifct:E028': 'guava|amrood',
  'fdc:169097': 'orange|oranges|orange zest|lemon zest|lime zest',
  'fdc:169098': 'orange juice|fresh orange juice',
  'ifct:E063': 'strawberry|strawberries|fresh strawberries',
  'ifct:E023': 'grapes|green grapes|black grapes|red grapes',
  'fdc:167765': 'watermelon',
  'ifct:E007': 'avocado|avocados',
  'ifct:K002': 'coconut water|tender coconut water',
  'fdc:168153': 'kiwi|kiwis',

  // Condiments, Sauces, Beverages, Baking
  'fdc:172237': 'vinegar|white vinegar|apple cider vinegar|rice vinegar|synthetic vinegar|malt vinegar|red wine vinegar|balsamic vinegar',
  'fdc:174277': 'soy sauce|soya sauce|dark soy sauce|light soy sauce|tamari',
  'fdc:168556': 'tomato ketchup|ketchup|tomato sauce ketchup|chilli sauce|red chilli sauce|green chilli sauce|sweet chilli sauce|hot sauce|sriracha|schezwan sauce|szechuan sauce|barbecue sauce|bbq sauce|worcestershire sauce|oyster sauce|hoisin sauce|teriyaki sauce',
  'fdc:171009': 'mayonnaise|mayo|eggless mayonnaise|veg mayonnaise',
  'fdc:172470': 'peanut butter|almond butter|tahini',
  'fdc:173471': 'vanilla extract|vanilla essence|rose essence|cardamom essence|kewra essence|almond essence|pineapple essence|mango essence|kewra water|rose water',
  'fdc:169593': 'cocoa powder|unsweetened cocoa powder|cocoa|dutch processed cocoa powder',
  'fdc:170272': 'chocolate|dark chocolate|chocolate chips|semi sweet chocolate|milk chocolate|white chocolate|chocolate chunks|compound chocolate',
  'fdc:171893': 'coffee|instant coffee|coffee powder|instant coffee powder|espresso powder|filter coffee powder',
  'fdc:173227': 'tea|tea leaves|black tea|black tea leaves|chai patti|tea powder|tea bag|tea bags|green tea|assam tea',
  'fdc:171583': 'vegetable stock|vegetable broth|veg stock|stock|broth',
  'fdc:172884': 'chicken stock|chicken broth|mutton stock|bone broth|chicken bouillon',
  'fdc:171538': 'beef broth|beef stock|beef consomme|beef bouillon',
  'fdc:171155': 'cream of mushroom soup|cream of chicken soup|cream of celery soup|condensed cream of mushroom soup|condensed cream of chicken soup',

  // World Dairy, Cheeses, Pantry, Sauces, Alcohols, Produce & Baking (Verified USDA SR Legacy)
  'fdc:171257': 'sour cream|light sour cream|reduced fat sour cream|creme fraiche|mexican crema|crema',
  'fdc:171255': 'half and half|half half|half and half cream',
  'fdc:172194': 'evaporated milk',
  'fdc:172179': 'small curd cottage cheese|creamed cottage cheese|low fat cottage cheese',
  'fdc:170850': 'provolone|provolone cheese',
  'fdc:170844': 'monterey jack|monterey jack cheese|pepper jack|pepper jack cheese|monterey jack pepper cheese|colby jack|colby jack cheese|colby cheese',
  'fdc:172216': 'mexican cheese|mexican blend cheese|mexican style cheese|shredded mexican cheese|taco cheese|four cheese blend|italian blend cheese',
  'fdc:173420': 'feta|feta cheese|crumbled feta|queso fresco|cotija|cotija cheese|halloumi',
  'fdc:171251': 'swiss cheese|swiss|gruyere|gruyere cheese|emmental|jarlsberg',
  'fdc:171241': 'gouda|gouda cheese|edam|havarti|fontina|fontina cheese|muenster|asiago|asiago cheese',
  'fdc:172177': 'brie|brie cheese|camembert',
  'fdc:172175': 'blue cheese|bleu cheese|gorgonzola|gorgonzola cheese|roquefort|stilton',
  'fdc:173435': 'goat cheese|chevre',
  'fdc:171249': 'romano|romano cheese|pecorino|pecorino romano|pecorino romano cheese|parmigiano reggiano',
  'fdc:172438': 'refried beans|canned refried beans',
  'fdc:175200': 'pinto beans|cooked pinto beans|canned pinto beans',
  'fdc:175203': 'white beans|cannellini beans|navy beans|great northern beans|butter beans|lima beans|garbanzo|canned white beans|canned cannellini beans',
  'fdc:167558': 'tortilla chips|corn chips|taco shells|tostada shells|nachos|potato chips',
  'fdc:175036': 'corn tortilla|corn tortillas',
  'fdc:167535': 'flour tortilla|flour tortillas|tortilla|tortillas|wrap|wraps',
  'fdc:171192': 'marinara|marinara sauce|spaghetti sauce|pasta sauce|pizza sauce|enchilada sauce|red enchilada sauce|tomato basil sauce|vodka sauce',
  'fdc:174524': 'salsa|chunky salsa|salsa verde|pico de gallo|picante sauce|taco sauce',
  'fdc:171705': 'guacamole',
  'fdc:171579': 'pesto|basil pesto|pesto sauce',
  'fdc:169279': 'sauerkraut|kimchi',
  'fdc:172442': 'miso|miso paste|white miso|red miso|shiro miso|doenjang|gochujang',
  'fdc:174531': 'fish sauce|nam pla|nuoc mam',
  'fdc:174529': 'oyster sauce',
  'fdc:172886': 'hoisin|hoisin sauce|teriyaki|teriyaki sauce|black bean sauce|plum sauce',
  'fdc:171610': 'worcestershire|worcestershire sauce',
  'fdc:172234': 'mustard|dijon mustard|yellow mustard|whole grain mustard|grain mustard|spicy brown mustard|prepared mustard|stone ground mustard|english mustard|horseradish',
  'fdc:169094': 'olives|black olives|ripe olives|green olives|kalamata olives|spanish olives|stuffed olives',
  'fdc:172238': 'capers',
  'fdc:168558': 'pickles|dill pickles|pickle relish|sweet relish|gherkins|cornichons',
  'fdc:168567': 'sun dried tomatoes|sun dried tomato|sundried tomatoes',
  'fdc:168546': 'roasted red peppers|roasted red pepper|pimentos|pimientos|canned green chiles|diced green chiles|green chiles|green chilis|chipotle peppers',
  'fdc:169205': 'artichoke|artichokes|artichoke hearts|marinated artichoke hearts',
  'fdc:172243': 'taco seasoning|taco seasoning mix|fajita seasoning|chili seasoning|ranch seasoning|italian seasoning mix|cajun seasoning|creole seasoning|old bay seasoning|curry paste|red curry paste|green curry paste|yellow curry paste',
  'fdc:174815': 'brandy|cognac|rum|dark rum|light rum|white rum|tequila|vodka|whiskey|whisky|bourbon|scotch|gin|grand marnier|cointreau|triple sec|kahlua|amaretto|kirsch|liquor|liqueur|schnapps',
  'fdc:174837': 'white wine|dry white wine|sauvignon blanc|chardonnay|pinot grigio|champagne|prosecco|vermouth|dry vermouth',
  'fdc:173190': 'red wine|dry red wine|cabernet|merlot|burgundy|chianti|port|port wine|marsala|marsala wine|madeira',
  'fdc:168746': 'beer|ale|lager|stout|guinness|hard cider',
  'fdc:169070': 'sherry|dry sherry|cooking wine|chinese cooking wine|shaoxing wine|rice wine|mirin',
  'fdc:167723': 'sake',
  'fdc:172241': 'balsamic vinegar|balsamic glaze',
  'fdc:172240': 'red wine vinegar|sherry vinegar|sherry wine vinegar|champagne vinegar',
  'fdc:169988': 'celery|celery ribs|celery stalks|celery stalk|celery rib',
  'fdc:169246': 'leek|leeks',
  'fdc:168389': 'asparagus|asparagus spears',
  'fdc:170390': 'bok choy|baby bok choy|napa cabbage|chinese cabbage|bean sprouts|mung bean sprouts|water chestnuts|bamboo shoots',
  'fdc:169242': 'shiitake|shiitake mushrooms|dried shiitake mushrooms|portobello|portobello mushrooms|chanterelle|porcini',
  'fdc:168576': 'jalapeno|jalapenos|jalapeno pepper|jalapeno peppers|poblano|poblano pepper|habanero|serrano|anaheim chile',
  'fdc:168566': 'tomatillo|tomatillos',
  'fdc:169295': 'butternut squash|acorn squash|spaghetti squash|yellow squash|summer squash|winter squash',
  'fdc:169247': 'lettuce|romaine lettuce|iceberg lettuce|butter lettuce|mixed greens|salad greens|mesclun|watercress|endive|radicchio',
  'fdc:168421': 'kale|swiss chard|collard greens|turnip greens|bok choy greens',
  'fdc:169387': 'arugula|rocket',
  'fdc:169385': 'fennel bulb|fennel',
  'fdc:169661': 'maple syrup|pure maple syrup',
  'fdc:168820': 'molasses|blackstrap molasses|treacle',
  'fdc:168837': 'corn syrup|light corn syrup|dark corn syrup|karo syrup',
  'fdc:173584': 'shortening|vegetable shortening|crisco',
  'fdc:171401': 'lard|pork fat|bacon fat|bacon drippings|duck fat|schmaltz',
  'fdc:172346': 'margarine|oleo',
  'fdc:169599': 'gelatin|unflavored gelatin|gelatine|agar agar',
  'fdc:167995': 'marshmallows|marshmallow|mini marshmallows|miniature marshmallows',
  'fdc:175024': 'pie crust|pie shell|pastry shell|shortcrust pastry|pizza dough|pizza crust',
  'fdc:172790': 'puff pastry|puff pastry sheets|phyllo|phyllo dough|filo|filo pastry|wonton wrappers|spring roll wrappers|egg roll wrappers',
  'fdc:171711': 'blueberries|blueberry|frozen blueberries',
  'fdc:167755': 'raspberries|raspberry|blackberries|blackberry|mixed berries|berries',
  'fdc:171722': 'cranberries|cranberry|dried cranberries|craisins',
  'fdc:171719': 'cherries|cherry|maraschino cherries|dried cherries|tart cherries',
  'fdc:169928': 'peaches|peach|nectarine|nectarines',
  'fdc:169118': 'pears|pear',
  'fdc:171697': 'apricots|apricot|dried apricots',
  'fdc:169949': 'plums|plum|prunes|dried plums',
  'fdc:168896': 'bread flour|strong flour|high gluten flour|pizza flour|00 flour|tipo 00 flour',
  'fdc:169723': 'cake flour|pastry flour',
  'fdc:168886': 'rye flour',
  'fdc:168867': 'cornmeal|yellow cornmeal|polenta|grits|masa harina',
  'fdc:169699': 'couscous|israeli couscous|pearl couscous|orzo',
  'fdc:174915': 'pita|pita bread|pita pockets|naan bread|flatbread',
  'fdc:172675': 'french bread|italian bread|baguette|ciabatta|sourdough|sourdough bread|crusty bread|country bread|brioche|challah|focaccia|english muffin|bagel|croissant',
  'fdc:170272': 'chocolate|dark chocolate|bittersweet chocolate|semisweet chocolate|semi sweet chocolate|chocolate chips|milk chocolate|white chocolate|chocolate chunks|compound chocolate|unsweetened chocolate|bakers chocolate|baking chocolate',
  'fdc:170416': 'parsley|italian parsley|flat leaf parsley|curly parsley|fresh parsley|parsley leaves|basil|fresh basil|basil leaves|thai basil|dill|dill leaves|fresh dill|dill weed|suva|shepu|thyme|fresh thyme|dried thyme|oregano|dried oregano|mexican oregano|rosemary|fresh rosemary|sage|fresh sage|tarragon|marjoram|savory|chives|fresh chives|mixed herbs|italian herbs|italian seasoning|herbes de provence|lemongrass',
  'fdc:173471': 'vanilla extract|vanilla|vanilla bean|vanilla pod|vanilla essence|almond extract|peppermint extract|lemon extract|orange extract|rum extract|rose essence|cardamom essence|kewra essence|kewra water|rose water',
};

const CURATED_CATALOG = new Map();
for (const [id, list] of Object.entries(VERIFIED_ALIASES)) {
  for (const name of list.split('|')) {
    const k = key(name);
    if (k) CURATED_CATALOG.set(k, id);
  }
}

// ─── 3. Household Unit Conversions & Densities (g/ml and g/count) ────────────

export const MASS_G = {
  mg: 0.001, g: 1, gm: 1, gms: 1, gram: 1, grams: 1,
  kg: 1000, kgs: 1000, kilo: 1000, kilos: 1000, kilogram: 1000, kilograms: 1000,
  oz: 28.3495, ounce: 28.3495, ounces: 28.3495,
  lb: 453.592, lbs: 453.592, pound: 453.592, pounds: 453.592,
};

export const VOLUME_ML = {
  tsp: 5, tspn: 5, teaspoon: 5, teaspoons: 5, 'tea spoon': 5, 'tea spoons': 5,
  dsp: 10, 'dessert spoon': 10, 'dessert spoons': 10,
  tbsp: 15, tbspn: 15, tbs: 15, tblsp: 15, tbl: 15, tablespoon: 15, tablespoons: 15, 'table spoon': 15, 'table spoons': 15, 'soup spoon': 15,
  'fl oz': 29.5735,
  katori: 150, bowl: 200, bowls: 200,
  cup: 240, cups: 240, glass: 240, glasses: 240,
  pint: 473.176, pints: 473.176, quart: 946.353, quarts: 946.353,
  ml: 1, mls: 1, milliliter: 1, milliliters: 1, millilitre: 1, millilitres: 1,
  l: 1000, ltr: 1000, ltrs: 1000, liter: 1000, liters: 1000, litre: 1000, litres: 1000,
};

// Verified gram densities (g per ml) and default piece/culinary unit weights for IFCT & common USDA staples
const PROFILE_UNIT_DEFAULTS = {
  // Oils & Fats
  'fdc:172336': { gPerMl: 0.91 },
  'fdc:171013': { gPerMl: 0.91 },
  'fdc:171017': { gPerMl: 0.91 },
  'fdc:171410': { gPerMl: 0.91 },
  'fdc:172337': { gPerMl: 0.91 },
  'fdc:171412': { gPerMl: 0.91 },
  'fdc:171016': { gPerMl: 0.91 },
  'fdc:171413': { gPerMl: 0.91 },
  'fdc:173412': { gPerMl: 0.86 },
  'fdc:173430': { gPerMl: 0.95, piece: 14, knob: 14, cube: 14, stick: 113 },
  'fdc:173410': { gPerMl: 0.95, piece: 14, knob: 14, cube: 14, stick: 113 },
  'ifct:T014': { gPerMl: 0.90 },

  // Flours, Grains, Rice, Dals
  'ifct:A019': { gPerMl: 0.50 }, // atta 120g/cup
  'fdc:169761': { gPerMl: 0.52 }, // maida 125g/cup
  'fdc:169714': { gPerMl: 0.66 }, // rice flour 158g/cup
  'fdc:174288': { gPerMl: 0.42 }, // besan 100g/cup
  'fdc:168933': { gPerMl: 0.70 }, // rava 168g/cup
  'ifct:A010': { gPerMl: 0.52 }, // ragi flour
  'ifct:A005': { gPerMl: 0.50 }, // jowar flour
  'ifct:A003': { gPerMl: 0.50 }, // bajra flour
  'ifct:A006': { gPerMl: 0.56 }, // maize flour
  'ifct:A011': { gPerMl: 0.36 }, // poha ~86g/cup
  'ifct:A012': { gPerMl: 0.09 }, // murmura ~22g/cup
  'ifct:A023': { gPerMl: 0.52 }, // vermicelli ~125g/cup
  'ifct:A021': { gPerMl: 0.70 }, // dalia
  'ifct:A004': { gPerMl: 0.80 },
  'ifct:A009': { gPerMl: 0.71 },
  'ifct:A002': { gPerMl: 0.54 },
  'ifct:A016': { gPerMl: 0.80 },
  'fdc:168877': { gPerMl: 0.80 }, // raw rice ~192g/cup
  'fdc:168935': { gPerMl: 0.66 }, // cooked rice ~158g/cup
  'fdc:169717': { gPerMl: 0.64 }, // sabudana ~152g/cup
  'fdc:174925': { gPerMl: 0.25, piece: 28, slice: 28, bun: 50, roll: 50, loaf: 400 },
  'fdc:172688': { gPerMl: 0.25, piece: 30, slice: 30, bun: 55 },
  'ifct:B021': { gPerMl: 0.83 }, // toor dal ~200g/cup
  'ifct:B010': { gPerMl: 0.83 }, // moong dal
  'ifct:B011': { gPerMl: 0.84 }, // whole moong
  'ifct:B001': { gPerMl: 0.83 }, // chana dal
  'ifct:B002': { gPerMl: 0.83 }, // kala chana
  'ifct:B003': { gPerMl: 0.83 }, // urad dal
  'ifct:B004': { gPerMl: 0.83 }, // whole urad
  'ifct:B013': { gPerMl: 0.83 }, // masoor dal
  'ifct:B014': { gPerMl: 0.83 }, // whole masoor
  'ifct:B020': { gPerMl: 0.78 }, // rajma
  'ifct:B006': { gPerMl: 0.72 }, // lobia
  'ifct:B012': { gPerMl: 0.80 }, // horse gram
  'ifct:B016': { gPerMl: 0.80 }, // matki
  'ifct:B017': { gPerMl: 0.82 }, // dried peas
  'ifct:B025': { gPerMl: 0.78 }, // soybeans
  'fdc:174275': { gPerMl: 0.35, piece: 4 }, // soya chunks ~85g/cup dry

  // Dairy & Sweeteners
  'ifct:L003': { gPerMl: 0.62, piece: 15, cube: 15, slice: 25, block: 200 }, // paneer ~150g/cup cubed
  'ifct:L004': { gPerMl: 0.75 }, // khoya ~180g/cup
  'fdc:172217': { gPerMl: 1.03 },
  'fdc:171284': { gPerMl: 1.02 },
  'fdc:170859': { gPerMl: 1.00 },
  'fdc:170845': { gPerMl: 0.48, slice: 20, cube: 20, piece: 20 },
  'ifct:I001': { gPerMl: 0.72, piece: 25, cube: 20 }, // grated/powdered jaggery ~173g/cup
  'fdc:169655': { gPerMl: 0.84, cube: 4 },

  // Vegetables & Fruits (IFCT needs explicit piece & cup weights!)
  'fdc:170000': { gPerMl: 0.66, piece: 110, small: 70, medium: 110, large: 150, slice: 14, ring: 10 },
  'fdc:170499': { gPerMl: 0.66, piece: 20, small: 15, medium: 20, large: 30 },
  'fdc:170005': { gPerMl: 0.42, piece: 15, stalk: 15, sprig: 15, bunch: 100 },
  'fdc:170457': { gPerMl: 0.75, piece: 120, small: 85, medium: 120, large: 170, slice: 20 },
  'fdc:170026': { gPerMl: 0.63, piece: 150, small: 100, medium: 150, large: 220 },
  'fdc:170440': { gPerMl: 0.75, piece: 140, small: 95, medium: 140, large: 200 },
  'fdc:168482': { gPerMl: 0.56, piece: 130, small: 90, medium: 130, large: 180 },
  'fdc:170393': { gPerMl: 0.53, piece: 61, small: 45, medium: 61, large: 75 },
  'fdc:169986': { gPerMl: 0.45, piece: 400, head: 500, floret: 20, small: 300, medium: 450, large: 650 },
  'fdc:169975': { gPerMl: 0.35, piece: 600, head: 700, leaf: 25, small: 450, medium: 700, large: 950 },
  'fdc:168462': { gPerMl: 0.14, bunch: 250, handful: 30, leaf: 3 },
  'fdc:170419': { gPerMl: 0.60 },
  'fdc:170427': { gPerMl: 0.62, piece: 120, small: 85, medium: 120, large: 165 },
  'fdc:170108': { gPerMl: 0.62, piece: 120, small: 85, medium: 120, large: 165 },
  'fdc:169228': { gPerMl: 0.36, piece: 180, small: 75, medium: 180, large: 350 },
  'fdc:169225': { gPerMl: 0.45, piece: 180, small: 120, medium: 180, large: 250 },
  'fdc:169260': { gPerMl: 0.42, piece: 12 },
  'ifct:D007': { gPerMl: 0.48, piece: 450, small: 300, medium: 450, large: 650 }, // bottle gourd
  'ifct:D068': { gPerMl: 0.45, piece: 150, small: 100, medium: 150, large: 220 }, // ridge gourd
  'ifct:D004': { gPerMl: 0.42, piece: 100, small: 70, medium: 100, large: 140 }, // bitter gourd
  'ifct:D070': { gPerMl: 0.45, piece: 250 }, // snake gourd
  'ifct:D001': { gPerMl: 0.50, piece: 500 }, // ash gourd
  'ifct:D054': { gPerMl: 0.46, piece: 15 }, // ivy gourd / tindora
  'ifct:D066': { gPerMl: 0.50, piece: 500 }, // pumpkin
  'ifct:D046': { gPerMl: 0.45, piece: 65, stick: 65 }, // drumstick
  'ifct:D063': { gPerMl: 0.62, piece: 120 }, // raw banana
  'ifct:F004': { gPerMl: 0.55, piece: 55 }, // arbi
  'ifct:F017': { gPerMl: 0.58, piece: 250 }, // yam
  'ifct:F012': { gPerMl: 0.48, piece: 150 }, // mooli
  'ifct:F001': { gPerMl: 0.57, piece: 120, small: 80, medium: 120, large: 170 }, // beetroot
  'fdc:169961': { gPerMl: 0.45, piece: 6 }, // french beans
  'ifct:D039': { gPerMl: 0.45, piece: 5 }, // cluster beans
  'ifct:D032': { gPerMl: 0.45, piece: 10 }, // broad beans
  'ifct:J001': { gPerMl: 0.30, piece: 18 }, // button mushroom
  'ifct:D042': { gPerMl: 0.55, piece: 12 }, // baby corn
  'ifct:D077': { gPerMl: 0.50, piece: 196 }, // zucchini
  'ifct:C020': { gPerMl: 0.14, bunch: 150, handful: 25, sprig: 3 }, // methi leaves
  'ifct:C002': { gPerMl: 0.14, bunch: 200, handful: 30 }, // amaranth
  'ifct:C019': { gPerMl: 0.14, bunch: 100, handful: 25, sprig: 3 }, // drumstick leaves
  'ifct:D059': { gPerMl: 0.58, piece: 400 }, // raw papaya
  'ifct:D051': { gPerMl: 0.65, piece: 500 }, // raw jackfruit

  // Aromatics, Herbs, Spices (critical for Indian recipes!)
  'fdc:169230': { gPerMl: 0.57, piece: 3.5, clove: 3.5, pod: 3.5, bulb: 40, head: 40 }, // garlic
  'fdc:169231': { gPerMl: 0.42, piece: 10, inch: 8, knob: 15, slice: 3 }, // ginger
  'reference:gingerGarlic': { gPerMl: 1.0 },
  'fdc:169395': { gPerMl: 0.50, piece: 6, small: 4, medium: 6, large: 10 }, // green chilli
  'fdc:170106': { gPerMl: 0.50, piece: 8 },
  'fdc:168570': { gPerMl: 0.35, piece: 1.5, pod: 1.5 }, // dry red chilli
  'fdc:169997': { gPerMl: 0.08, bunch: 40, handful: 10, sprig: 2, stalk: 2, leaf: 0.2, piece: 2 }, // coriander leaves
  'fdc:173475': { gPerMl: 0.10, bunch: 30, handful: 10, sprig: 2, stalk: 2, leaf: 0.2, piece: 2 }, // mint leaves
  'ifct:G010': { gPerMl: 0.08, sprig: 2.0, stalk: 2.0, leaf: 0.18, handful: 5, bunch: 20, piece: 0.18 }, // curry leaves
  'fdc:170416': { gPerMl: 0.12, bunch: 35, handful: 10, sprig: 2, stalk: 15, leaf: 0.5, piece: 1 },
  'ifct:G019': { gPerMl: 0.50, pinch: 0.25, piece: 0.5 }, // asafoetida/hing
  'ifct:G029': { gPerMl: 0.40, pinch: 0.25 }, // ajwain/kalonji
  'fdc:170923': { gPerMl: 0.42, pinch: 0.3, piece: 2.1 }, // cumin
  'fdc:170922': { gPerMl: 0.36, pinch: 0.3, piece: 1.8 }, // coriander powder/seeds
  'fdc:172231': { gPerMl: 0.60, pinch: 0.3, piece: 3.0 }, // turmeric
  'fdc:170932': { gPerMl: 0.38, pinch: 0.3, piece: 2.0 }, // red chilli powder
  'fdc:170929': { gPerMl: 0.65, pinch: 0.3, piece: 3.0 }, // mustard seeds
  'fdc:171324': { gPerMl: 0.60, pinch: 0.3, handful: 4, piece: 0.05 }, // fenugreek / kasuri methi
  'fdc:171323': { gPerMl: 0.40, pinch: 0.3 }, // fennel
  'fdc:171320': { gPerMl: 0.52, piece: 2.0, stick: 2.5, inch: 1.2, pinch: 0.3 }, // cinnamon
  'fdc:171321': { gPerMl: 0.44, piece: 0.15, clove: 0.15, bud: 0.15, pinch: 0.3 }, // cloves
  'fdc:170919': { gPerMl: 0.42, piece: 0.2, pod: 0.2, seed: 0.05, pinch: 0.3 }, // cardamom
  'fdc:170931': { gPerMl: 0.46, piece: 0.08, corn: 0.08, pinch: 0.3 }, // black pepper
  'fdc:170917': { gPerMl: 0.12, piece: 0.2, leaf: 0.2 }, // bay leaf
  'fdc:171330': { gPerMl: 0.56, pinch: 0.3 }, // poppy seeds
  'fdc:171326': { gPerMl: 0.46, piece: 5, strand: 0.5, pinch: 0.3 }, // nutmeg/mace
  'fdc:170934': { gPerMl: 0.14, piece: 0.01, strand: 0.01, thread: 0.01, pinch: 0.05 }, // saffron
  'reference:garamMasala': { gPerMl: 0.44, piece: 2.2, pinch: 0.3 },
  'reference:chaatMasala': { gPerMl: 0.60, piece: 3.0, pinch: 0.4 },
  'reference:sambarPowder': { gPerMl: 0.48, piece: 2.4, pinch: 0.3 },
  'reference:amchur': { gPerMl: 0.50, piece: 3.0, pinch: 0.3 },
  'fdc:173468': { gPerMl: 1.20, pinch: 0.4, piece: 3.0 }, // salt
  'fdc:172803': { gPerMl: 0.92, pinch: 0.4 }, // baking powder
  'fdc:175040': { gPerMl: 0.92, pinch: 0.4 }, // baking soda

  // Nuts, Coconut, Fruits, Tamarind
  'fdc:170169': { gPerMl: 0.35, piece: 150, half: 150, slice: 15 },
  'fdc:170170': { gPerMl: 0.38 },
  'fdc:170162': { gPerMl: 0.55, piece: 1.6, handful: 28 },
  'fdc:170567': { gPerMl: 0.59, piece: 1.2, handful: 28 },
  'fdc:172430': { gPerMl: 0.60, piece: 0.8, handful: 28 },
  'fdc:170184': { gPerMl: 0.52, piece: 0.7, handful: 28 },
  'fdc:170187': { gPerMl: 0.46, piece: 4, half: 2, handful: 28 },
  'fdc:168165': { gPerMl: 0.62, piece: 0.5, handful: 25 },
  'fdc:168191': { gPerMl: 0.72, piece: 18 },
  'fdc:174665': { gPerMl: 0.65, piece: 12 }, // dried figs / anjeer
  'fdc:169910': { gPerMl: 0.69, piece: 200, small: 140, medium: 200, large: 300 }, // mango
  'ifct:E021': { gPerMl: 0.60, piece: 25 }, // amla / gooseberry
  'ifct:E064': { gPerMl: 0.75, piece: 15, ball: 15, pod: 15, lemon: 20, gooseberry: 12 }, // tamarind!
  'fdc:167747': { gPerMl: 1.02, piece: 30, lemon: 30, half: 15, wedge: 8 }, // lemon juice / 1 lemon = ~30g juice
  'fdc:168156': { gPerMl: 1.02, piece: 25, lime: 25, half: 12, wedge: 6 },
  'ifct:E055': { gPerMl: 0.72, piece: 150 },
  'ifct:E053': { gPerMl: 0.68, piece: 500, slice: 80, ring: 80 },
  'ifct:E049': { gPerMl: 0.60, piece: 400 },
  'ifct:E028': { gPerMl: 0.68, piece: 90 },
  'ifct:E063': { gPerMl: 0.63, piece: 12 },
  'ifct:E023': { gPerMl: 0.63, piece: 5, bunch: 250 },
  'ifct:E007': { gPerMl: 0.62, piece: 150 },
  'ifct:K002': { gPerMl: 1.02 },

  // Meat/Egg/Seafood fallbacks
  'fdc:171287': { gPerMl: 1.00, piece: 50, small: 40, medium: 46, large: 50 },
  'fdc:173424': { gPerMl: 1.00, piece: 50 },
  'fdc:172183': { gPerMl: 1.00, piece: 33 },
  'fdc:172184': { gPerMl: 1.00, piece: 17 },
  'fdc:171052': { gPerMl: 0.65, piece: 60, breast: 170, thigh: 110, leg: 110, drumstick: 90, fillet: 150 },
  'fdc:171077': { gPerMl: 0.65, piece: 170, breast: 170, fillet: 150 },
  'fdc:173627': { gPerMl: 0.65, piece: 110, thigh: 110, leg: 110 },
  'ifct:O001': { gPerMl: 0.65, piece: 50, leg: 1500, shoulder: 1200 },
  'fdc:172545': { gPerMl: 0.65, piece: 50, leg: 1800, shoulder: 1500 },
  'fdc:174210': { gPerMl: 0.65, piece: 15, small: 8, medium: 15, large: 25 },
  'fdc:175176': { gPerMl: 0.65, piece: 120, fillet: 150, steak: 150 },
  'fdc:175167': { gPerMl: 0.65, piece: 170, fillet: 170, steak: 170 },
  'fdc:171796': { gPerMl: 0.65, piece: 115, patty: 115 },
  'fdc:171804': { gPerMl: 0.65, piece: 200, steak: 225, roast: 1200 },
  'fdc:167818': { gPerMl: 0.65, piece: 150, chop: 150, loin: 900, tenderloin: 450, rib: 120 },
  'fdc:168277': { gPerMl: 0.60, piece: 25, slice: 25, strip: 25, rasher: 25 },
  'fdc:173864': { gPerMl: 0.65, piece: 28, slice: 28, steak: 225 },
  'fdc:174603': { gPerMl: 0.65, piece: 18, slice: 18 },
  'fdc:172952': { gPerMl: 0.65, piece: 85, link: 85 },
  'fdc:173859': { gPerMl: 0.65, piece: 85, link: 85 },
  'fdc:174575': { gPerMl: 0.60, piece: 3, slice: 3 },
  'fdc:174183': { gPerMl: 0.70, piece: 4, fillet: 4 },
  'fdc:167535': { gPerMl: 0.35, piece: 45, small: 30, medium: 45, large: 65 },
  'fdc:175036': { gPerMl: 0.35, piece: 26, small: 22, medium: 26, large: 35 },
  'fdc:174915': { gPerMl: 0.30, piece: 60, small: 40, medium: 60, large: 80 },
  'fdc:172675': { gPerMl: 0.25, piece: 35, slice: 35, loaf: 450, roll: 60 },
  'fdc:175024': { gPerMl: 0.55, piece: 220, crust: 220, shell: 220 },
  'fdc:172790': { gPerMl: 0.50, piece: 250, sheet: 250 },
  'fdc:169295': { gPerMl: 0.52, piece: 200, small: 140, medium: 200, large: 320 },
  'fdc:168576': { gPerMl: 0.50, piece: 14, small: 10, medium: 14, large: 22 },
  'fdc:169246': { gPerMl: 0.40, piece: 90, small: 65, medium: 90, large: 130 },
  'fdc:169385': { gPerMl: 0.42, piece: 235, bulb: 235 },
  'fdc:169988': { gPerMl: 0.45, piece: 40, stalk: 40, rib: 40, bunch: 450 },
  'fdc:168546': { gPerMl: 0.60, piece: 50 },
  'fdc:168567': { gPerMl: 0.40, piece: 4, half: 4 },
  'fdc:173471': { gPerMl: 0.88, piece: 4, pod: 4, bean: 4 },
  'fdc:171705': { gPerMl: 0.62, piece: 150, half: 75 },
  'fdc:168566': { gPerMl: 0.58, piece: 35 },
  'fdc:168389': { gPerMl: 0.55, piece: 16, spear: 16, bunch: 350 },
  'fdc:169205': { gPerMl: 0.55, piece: 120, heart: 35 },
  'fdc:169094': { gPerMl: 0.55, piece: 4 },
  'fdc:168558': { gPerMl: 0.60, piece: 35, spear: 30, slice: 7 },
  'fdc:169247': { gPerMl: 0.15, piece: 350, head: 450, leaf: 15, bunch: 300 },
  'fdc:171186': { gPerMl: 0.70, piece: 15 },
  'fdc:172394': { gPerMl: 0.65, piece: 1400 },
  'fdc:173227': { gPerMl: 0.30, bag: 2, piece: 2 }, // tea leaves/bags (dry tea brewed has ~0 kcal!)
};

const IFCT_GROUP_DENSITY = {
  'Cereals and Millets': 0.62,
  'Grain Legumes': 0.80,
  'Green Leafy Vegetables': 0.15,
  'Other Vegetables': 0.50,
  'Fruits': 0.65,
  'Roots and Tubers': 0.58,
  'Condiments and Spices': 0.45,
  'Nuts and Oil Seeds': 0.56,
  'Sugars': 0.80,
  'Mushrooms': 0.32,
  'Miscellaneous Foods': 1.00,
  'Milk and Milk Products': 0.90,
  'Egg and Egg Products': 1.00,
  'Poultry': 0.65,
  'Animal Meat': 0.65,
  'Marine Fish': 0.65,
  'Marine Shellfish': 0.65,
  'Marine Mollusks': 0.65,
  'Fresh Water Fish and Shellfish': 0.65,
  'Edible Oils and Fats': 0.91,
};

function fallbackDensity(profile) {
  if (profile.group && IFCT_GROUP_DENSITY[profile.group]) return IFCT_GROUP_DENSITY[profile.group];
  const n = (profile.name || '').toLowerCase();
  if (/\b(?:oil|ghee)\b/.test(n)) return 0.91;
  if (/\b(?:milk|water|juice|broth|stock|vinegar|sauce|wine|beer|beverage|tea|coffee)\b/.test(n)) return 1.02;
  if (/\b(?:yogurt|cream|buttermilk|paste|puree|ketchup|catsup|mayonnaise)\b/.test(n)) return 1.00;
  if (/\b(?:honey|syrup|molasses|condensed)\b/.test(n)) return 1.38;
  if (/\b(?:salt)\b/.test(n)) return 1.20;
  if (/\b(?:sugar|jaggery)\b/.test(n)) return 0.82;
  if (/\b(?:flour|starch|cocoa|baking)\b/.test(n)) return 0.54;
  if (/\b(?:spice|spices|powder|ground|herb|seasoning)\b/.test(n)) return 0.44;
  if (/\b(?:leaves|leaf|spinach|cilantro|coriander|parsley|mint|lettuce|kale)\b/.test(n)) return 0.14;
  if (/\b(?:rice|lentil|bean|pea|chickpea|gram|dal|grain|wheat|oats|millet)\b/.test(n)) return 0.78;
  if (/\b(?:nut|almond|cashew|walnut|peanut|pistachio|seed|raisin|date)\b/.test(n)) return 0.58;
  if (/\b(?:cheese|paneer|tofu|chicken|beef|lamb|pork|goat|fish|shrimp|prawn)\b/.test(n)) return 0.65;
  return 0.58;
}

// ─── 4. Upgraded Indian Recipe Line Parser ───────────────────────────────────

const NUM_RE = '(?:\\d+\\s+\\d+\\s*/\\s*\\d+|\\d+\\s*/\\s*\\d+|\\d+(?:\\.\\d+)?|\\.\\d+)';
const COUNT_UNITS = [
  'cloves?', 'sticks?', 'sprigs?', 'slices?', 'pods?', 'leaf', 'leaves', 'nos?', 'pieces?', 'pcs?',
  'cans?', 'tins?', 'jars?', 'bottles?', 'packets?', 'pkts?', 'packages?', 'pkgs?', 'containers?',
  'boxes?', 'bags?', 'envelopes?', 'sachets?', 'cartons?', 'tubs?', 'tubes?',
  'inch(?:es)?', 'pinch(?:es)?', 'dash(?:es)?', 'drops?', 'handfuls?', 'fistfuls?', 'bunch(?:es)?',
  'stalks?', 'ribs?', 'bulbs?', 'heads?', 'ears?', 'cobs?', 'florets?', 'cubes?', 'wedges?', 'rings?', 'strips?', 'rashers?', 'links?',
  'fillets?', 'breasts?', 'thighs?', 'legs?', 'drumsticks?', 'steaks?', 'chops?', 'sheets?', 'buns?', 'rolls?',
  'loafs?', 'loaves?', 'knobs?', 'dollops?', 'scoops?', 'strands?', 'threads?', 'buds?', 'bags?', 'balls?', 'halves?', 'spears?', 'shells?', 'crusts?',
];
const ALL_UNITS = [
  ...Object.keys(MASS_G),
  ...Object.keys(VOLUME_ML),
  ...COUNT_UNITS,
].sort((a, b) => b.length - a.length);

// Build unit regex allowing optional space after number for common short units (1cup, 200g, 2tbsp)
const UNIT_ALT = ALL_UNITS.map(u => u.replace(/\s+/g, '\\s+')).join('|');
const LINE_QTY_RE = new RegExp(`^(${NUM_RE})(?:\\s*(?:-|to|–)\\s*(${NUM_RE}))?\\s*(?:(${UNIT_ALT})(?=\\s|$|\\.|,|\\)|/))?\\.?\\s*,?\\s*(.*)$`, 'i');
const REVERSED_RE = new RegExp(`^([^0-9]+?)\\s*(?:[-:–]\\s*|\\s+)(?=${NUM_RE}\\s*(?:${UNIT_ALT})(?:\\s|$|\\.|,|\\())`, 'i');
const PACK_RE = new RegExp(`^(${NUM_RE})\\s*\\(\\s*(${NUM_RE})\\s*(oz|ounces?|g|gm|gms|grams?|ml)\\s*\\)\\s*(?:cans?|tins?|jars?|packets?|pkts?|bottles?)\\s+(.+)$`, 'i');

const WORD_NUMS = new Map([
  ['a', 1], ['an', 1], ['one', 1], ['two', 2], ['three', 3], ['four', 4],
  ['five', 5], ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9], ['ten', 10],
  ['half', 0.5], ['quarter', 0.25],
]);

export function cleanText(raw) {
  let s = String(raw ?? '');
  if (/&\w|&#|<\/?[a-z]/i.test(s)) s = load(s, {}, false).text();
  s = s
    .replace(/(\d)([\u00bc-\u00be\u2150-\u215e])/g, '$1 $2')
    .normalize('NFKC')
    .replaceAll('\u2044', '/')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  // Normalize common Indian multi-word/abbreviated units early
  s = s
    .replace(/\btea\s+spoons?\b/gi, 'tsp')
    .replace(/\btable\s+spoons?\b/gi, 'tbsp')
    .replace(/\bdessert\s+spoons?\b/gi, 'dsp')
    .replace(/\bsoup\s+spoons?\b/gi, 'tbsp')
    .replace(/^(\d+\s+\d+\/\d+)\s+\d+\/\d+\s+/i, '$1 tsp ') // RecipeDB glitch like "1 1/2 1/2 cumin"
    .replace(/\b(\d+(?:\.\d+)?)(g|gm|gms|kg|ml|ltr|l|oz|lb|lbs|tsp|tbsp|cup|cups)\b/gi, '$1 $2');
  return s;
}

function parseNum(str) {
  const mixed = str.match(/^(?:(\d+)\s+)?(\d+)\s*\/\s*(\d+)$/);
  if (mixed) {
    const den = Number(mixed[3]);
    if (!den) return NaN;
    return Number(mixed[1] ?? 0) + Number(mixed[2]) / den;
  }
  return Number(str);
}

export function normalizeUnit(rawUnit) {
  const u = key(rawUnit || '');
  if (!u) return '';
  if (u === 'tspn' || u === 'tea spoon' || u === 'tea spoons' || u === 'teaspoon' || u === 'teaspoons') return 'tsp';
  if (u === 'tbspn' || u === 'tbs' || u === 'tblsp' || u === 'tbl' || u === 'table spoon' || u === 'table spoons' || u === 'tablespoon' || u === 'tablespoons' || u === 'soup spoon') return 'tbsp';
  if (u === 'dessert spoon' || u === 'dessert spoons') return 'dsp';
  if (u === 'gm' || u === 'gms' || u === 'gram' || u === 'grams') return 'g';
  if (u === 'kgs' || u === 'kilo' || u === 'kilos' || u === 'kilogram' || u === 'kilograms') return 'kg';
  if (u === 'mls' || u === 'milliliter' || u === 'milliliters' || u === 'millilitre' || u === 'millilitres') return 'ml';
  if (u === 'ltr' || u === 'ltrs' || u === 'liter' || u === 'liters' || u === 'litre' || u === 'litres') return 'l';
  if (u === 'cups') return 'cup';
  if (u === 'bowls') return 'bowl';
  if (u === 'glasses') return 'glass';
  if (u === 'nos' || u === 'no' || u === 'pcs' || u === 'pc' || u === 'pieces') return 'piece';
  if (u === 'leaves') return 'leaf';
  if (u === 'bunches') return 'bunch';
  if (u === 'pinches') return 'pinch';
  if (u === 'inches') return 'inch';
  if (u === 'dashes') return 'dash';
  if (u === 'halves') return 'half';
  if (u === 'loaves') return 'loaf';
  if (u.endsWith('s') && u.length > 3 && !MASS_G[u] && !VOLUME_ML[u]) return u.slice(0, -1);
  return u;
}

const COOKING_MEDIUM_RE = /\b(?:oil|ghee|butter|vanaspati|margarine|shortening|lard)\b.*(?:\b(?:for\s+(?:deep[- ]?|shallow[- ]?|pan[- ]?)?fry(?:ing)?|for\s+greasing|for\s+roasting|for\s+brushing|for\s+tempering|for\s+tadka|for\s+cooking|for\s+drizzling|for\s+serving|as\s+(?:needed|required|reqd?))\b)|^(?:(?:extra\s+virgin\s+|virgin\s+)?olive\s+|vegetable\s+|cooking\s+|refined\s+|sunflower\s+|groundnut\s+|peanut\s+|canola\s+|corn\s+|sesame\s+|mustard\s+|coconut\s+|unsalted\s+|salted\s+|melted\s+)?(?:oil|ghee|butter)(?:\s*[,;:\-–]\s*(?:as\s+(?:needed|required|reqd?)|for\s+.*|optional.*))?$/i;

const PREP_STRIP_RE = /\b(?:finely|roughly|thinly|thickly|freshly|lightly|gently|well|very|extra|small|medium|large|big|jumbo|tiny|whole|chopped|diced|minced|sliced|shredded|grated|cubed|peeled|crushed|trimmed|scrubbed|deveined|shelled|seeded|deseeded|slit|rinsed|washed|coarsely|sieved|sifted|beaten|whisked|beaten|melted|softened|chilled|cold|warm|hot|lukewarm|room temperature|soaked|drained|blanched|halved|quartered|julienned|cubed|pitted|stoned|hulled|trimmed|cleaned|scraped|torn|broken|crumbled|mashed|de-seeded|deseeded|skinned|boneless|skinless|lengthwise|diagonally|lightly toasted|dry roasted|toasted|lightly roasted|heaped|heaping|level|packed|loosely|tightly|optional|approx|approximately|about|around)\b/g;

export function cleanIngredientName(rawName) {
  let s = String(rawName || '');
  // Strip nested parentheses iteratively (e.g. "((laung) (optional))")
  for (let i = 0; i < 4 && /\([^()]*\)/.test(s); i++) s = s.replace(/\([^()]*\)/g, ' ');
  s = s
    .replace(/\b(?:cut into|thinly cut|sliced into|chopped into|diced into|for\s+(?:tempering|tadka|garnish(?:ing)?|serving|coating|dusting|rolling|greasing|roasting|frying|deep\s+frying|shallow\s+frying|marination|marinade|grinding|making|the\s+.*)|to\s+(?:taste|serve|garnish|fry|roast|grease)|as\s+(?:needed|required|reqd?|per\s+taste)|plus\s+(?:more|extra).*|or\s+(?:more|less|as\s+needed|to\s+taste).*|divided|optional|all\s+varieties)\b.*$/i, ' ')
    .replace(/(?:[,;:]|\s+[-–]\s+|\s+[-–]$).*$/, (m) => {
      // Preserve state words after comma/dash if they matter (boiled, cooked, roasted, powder, paste, puree, canned, dried, frozen)
      if (/\b(?:boiled|cooked|canned|dried|dry|frozen|powder|paste|puree|juice|flour|leaves|seeds|oil|milk|cream|butter|ghee)\b/i.test(m)) {
        return ' ' + m.replace(/[,;:\-–]+/g, ' ');
      }
      return ' ';
    });

  const fullKey = key(s);
  const size = fullKey.match(/\b(extra large|jumbo|large|big|medium|small|tiny)\b/)?.[1] || null;
  const preparation = fullKey.match(/\b(chopped|diced|minced|sliced|shredded|grated|cubed|whipped|powdered|ground|roasted|boiled|cooked|canned|dried|frozen)\b/)?.[1] || null;

  const normalized = fullKey
    .replace(PREP_STRIP_RE, ' ')
    .replace(/\b(?:seeds?\s+removed|skin\s+removed|peel\s+removed|tightly\s+packed|lightly\s+packed)\b/g, ' ')
    .replace(/\b(?:of|the|a|an|in|into|with|and|for|to|at|on|from|your|fresh|raw|homemade|store bought|organic|pure|plain|regular|good quality|fine|coarse|thick|thin|ripe|tender|piece|pieces|size|sized|nos|no|rolling|dusting)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    fullKey,
    normalized: normalized || fullKey,
    size: size === 'big' ? 'large' : size === 'tiny' ? 'small' : size,
    preparation,
  };
}

const PURE_MODIFIER_LINE_RE = /^(?:(?:finely|roughly|thinly|coarsely|freshly)?\s*(?:chopped|diced|minced|sliced|grated|shredded|crushed|slit|peeled|soaked|drained|boiled|mashed|cubed|beaten|whisked|melted|sifted|optional|to taste|as required|as needed|for garnish|for serving|for rolling|for dusting|divided|or to taste|or as needed)(?:\s+or\s+.*)?)$/i;

export function parseIngredientLineV2(raw) {
  let line = cleanText(raw)
    .replace(/^[•·▪▫●○◦*\-–—]+\s*/, '')
    .replace(/^(?:about|approximately|approx\.?|around|nearly|generous|scant|heaped|heaping|level)\s+/i, '')
    .trim();

  if (!line) return { ignored: 'Empty line' };

  // Strip parens for fragment/water check
  let noParens = line;
  for (let i = 0; i < 4 && /\([^()]*\)/.test(noParens); i++) noParens = noParens.replace(/\([^()]*\)/g, ' ');
  const plain = key(noParens);
  if (!plain || PURE_MODIFIER_LINE_RE.test(plain)) return { ignored: 'Modifier fragment' };

  // 1. Plain water, ice, or carbonated/club soda (not baking soda!)
  if (
    /^(?:(?:\d+[\d ./-]*\s*(?:cups?|ml|l|litres?|liters?|tbsp|tsp|g|gm|gms|grams?|kg|oz|glasses?|bowls?|katori|cubes?|cans?|bottles?)?\s*(?:of\s+)?)?(?:warm|cold|boiling|hot|lukewarm|chilled|plain|drinking|filtered|tap|ice|icy|club|sparkling|carbonated|aerated)?\s*(?:water|ice|ice cubes?|club soda|soda water|sparkling water|seltzer))(?:\s+(?:as\s+(?:needed|required|reqd?)|to\s+.*|for\s+.*|optional.*))?$/i.test(plain) &&
    !/\b(?:coconut|rose|kewra|tamarind|flower|orange|lemon|lime|sugar|salt|rice|stock|broth|chestnut|melon|cress|watercress|baking|cooking|bicarb)\b/i.test(plain)
  ) {
    return { ignored: 'Plain water or ice' };
  }
  // Liquid "soda" in beverage quantities (cups/ml/glasses/bottles/liters/cans) is club soda, NOT baking soda!
  if (
    /^\d+[\d ./-]*\s*(?:cups?|ml|mls|l|ltr|litres?|liters?|glasses?|bottles?|cans?)\s*(?:of\s+)?(?:chilled\s+|cold\s+|plain\s+|sweet\s+)?soda$/i.test(plain)
  ) {
    return { ignored: 'Plain water or ice' };
  }

  // 2. Unmeasured salt, salt & pepper, or nonstick cooking spray
  if (
    /^(?:(?:sea|kosher|table|black|rock|pink|himalayan|fine|coarse|sendha|kala)\s+)?salt(?:\s*(?:and)?\s*(?:fresh(?:ly)?\s+)?(?:ground\s+|cracked\s+)?(?:black\s+|white\s+)?pepper)?$/i.test(plain) ||
    /(?:^|\b)salt\b.*\b(?:to taste|as needed|as required|as reqd?|per taste)\b/i.test(plain) ||
    /^(?:to taste|as needed|as required)\s+salt$/i.test(plain)
  ) {
    return { ignored: 'Unmeasured salt', unmeasuredSalt: true };
  }
  if (/\b(?:non[- ]?stick\s+)?cooking\s+spray\b|\bvegetable\s+oil\s+spray\b|\bpam\s+spray\b/i.test(plain)) {
    return { ignored: 'Cooking spray (negligible)' };
  }

  // 2b. Unquantified optional/garnish/dusting/serving-only lines (never ignore quantified lines!)
  const hasAnyLeadingNumber = new RegExp(`^${NUM_RE}`, 'i').test(line);
  if (
    !hasAnyLeadingNumber &&
    /\b(?:optional|for\s+garnish(?:ing)?|to\s+garnish|for\s+dusting|for\s+rolling|for\s+serving|to\s+serve|to\s+sprinkle|as\s+garnish)\b/i.test(line) &&
    !/\b(?:oil|ghee|butter|fry(?:ing)?)\b/i.test(line)
  ) {
    return { ignored: 'Unquantified optional/garnish' };
  }

  // 3. Unquantified cooking medium (e.g., "Oil for deep frying", "Oil as required")
  const hasLeadingNumber = new RegExp(`^${NUM_RE}`, 'i').test(line);
  if (!hasLeadingNumber && COOKING_MEDIUM_RE.test(line)) {
    const isDeep = /\bdeep\s+fry/i.test(line);
    const isShallow = /\b(?:shallow\s+fry|pan\s+fry|fry(?:ing)?)\b/i.test(line) && !isDeep;
    const isGrease = /\b(?:greas|brush|drizzl|roast|tawa|griddle)\b/i.test(line);
    const fatId = /\bghee\b/i.test(line) ? 'fdc:173412' : /\bbutter\b/i.test(line) ? 'fdc:173430' : 'fdc:172336';
    return {
      cookingMedium: true,
      mediumKind: isDeep ? 'deep_fry' : isShallow ? 'shallow_fry' : isGrease ? 'grease' : 'general',
      profileId: fatId,
      raw: line,
    };
  }

  // Detect "+ oil for deep frying" suffix on an explicitly quantified oil line
  let extraDeepFry = false;
  if (/\b(?:plus|and|\+)\s+(?:more\s+|extra\s+)?(?:oil|ghee)\s+for\s+deep\s+fry/i.test(line)) {
    extraDeepFry = true;
    line = line.replace(/\s*(?:plus|and|\+)\s+(?:more\s+|extra\s+)?(?:oil|ghee)\s+for\s+deep\s+fry.*$/i, '').trim();
  }

  // 4. Handle "a pinch of ...", "few ...", "some ...", word numbers ("one onion", "half cup ...")
  line = line
    .replace(/^(?:a\s+)?(?:big\s+|large\s+|generous\s+)?pinch(?:es)?\s+(?:of\s+)?/i, '1 pinch ')
    .replace(/^(?:a\s+)?(?:dash|drop|sprinkle)\s+(?:of\s+)?/i, '1 dash ')
    .replace(/^(?:a\s+)?handful\s+(?:of\s+)?/i, '1 handful ')
    .replace(/^(?:a\s+)?(?:few|some|little|small\s+bunch\s+of|bunch\s+of)\s+/i, (m) => /bunch/i.test(m) ? '1 bunch ' : '1 ')
    .replace(/^(a|an|one|two|three|four|five|six|seven|eight|nine|ten|half|quarter)\s+(?:a\s+|an\s+|of\s+)?/i, (_, w) => `${WORD_NUMS.get(w.toLowerCase())} `);

  // 5. Reversed syntax ("Onion - 2 medium", "Turmeric powder: 1/2 tsp")
  const rev = REVERSED_RE.exec(line);
  if (rev && !hasLeadingNumber) {
    line = `${line.slice(rev[0].length).trim()} ${rev[1].trim()}`;
  }

  // 6. Pack syntax ("1 (15 oz) can chickpeas")
  const pack = PACK_RE.exec(line);
  if (pack) {
    const count = parseNum(pack[1]);
    const inner = parseNum(pack[2]);
    const innerUnit = normalizeUnit(pack[3]);
    const grams = MASS_G[innerUnit] ? count * inner * MASS_G[innerUnit] : count * inner;
    return { qty: grams, unit: 'g', name: pack[4].trim(), raw: line, extraDeepFry };
  }

  // 7. Standard "qty [to qty2] [unit] name"
  const m = LINE_QTY_RE.exec(line);
  if (!m) {
    // Check if it has a parenthetical gram/ml weight anywhere: "Paneer (200 g)"
    const paren = /\(\s*(\d+(?:\.\d+)?)\s*(g|gm|gms|grams?|kg|ml|oz|lb)\s*\)/i.exec(line);
    if (paren) {
      const u = normalizeUnit(paren[2]);
      return {
        qty: Number(paren[1]),
        unit: u,
        name: line.replace(paren[0], ' ').trim(),
        raw: line,
        extraDeepFry,
      };
    }
    return { qty: null, unit: '', name: line, raw: line, extraDeepFry };
  }

  let first = parseNum(m[1]);
  let last = m[2] ? parseNum(m[2]) : first;
  let unit = normalizeUnit(m[3] || '');
  let name = (m[4] || '').replace(/^of\s+/i, '').trim();

  // Fix food-noun units when the unit itself IS the ingredient ("2 cloves", "2 drumsticks", "4 buns", "2 chicken breasts")
  let nameNoParens = name;
  for (let i = 0; i < 4 && /\([^()]*\)/.test(nameNoParens); i++) nameNoParens = nameNoParens.replace(/\([^()]*\)/g, ' ');
  const restKey = key(nameNoParens);
  if (unit === 'clove' && (!restKey || /^(?:laung|lavang|lavangam|whole)$/i.test(restKey))) {
    unit = '';
    name = 'cloves';
  } else if (unit === 'drumstick' && (!restKey || /^(?:murungakkai|sahjan|moringa|fresh|raw|scraped|chopped|peeled|cut).*$/i.test(restKey))) {
    unit = '';
    name = 'drumstick';
  } else if (/^(?:bun|roll|loaf|fillet|breast|thigh|leg|steak)$/.test(unit) && (!restKey || /^(?:fresh|raw|toasted|sliced|chopped|boneless|skinless)$/i.test(restKey))) {
    name = unit;
    unit = '';
  }
  // Fix "3/4 to 1 cup water or add as required"
  if (/^(?:warm|cold|hot|boiling|plain|lukewarm|ice)?\s*(?:water|ice cubes?)(?:\s+or\s+.*|\s+as\s+.*|\s+for\s+.*)?$/i.test(restKey)) {
    return { ignored: 'Plain water or ice' };
  }
  // Fix "1/2 - 1 tsp ..." or "1 + 1/2 cup ..."
  if (/^\+\s*/.test(name)) {
    const extra = LINE_QTY_RE.exec(name.replace(/^\+\s*/, ''));
    if (extra) {
      const addVal = parseNum(extra[1]);
      if (Number.isFinite(addVal) && (!extra[3] || normalizeUnit(extra[3]) === unit || !unit)) {
        first += addVal;
        last += addVal;
        unit = unit || normalizeUnit(extra[3] || '');
        name = (extra[4] || '').replace(/^of\s+/i, '').trim();
      }
    }
  }

  // If line has an explicit parenthetical mass like "1 cup (150 g) flour" or "1 packet (200 gm) paneer", prefer exact stated mass!
  const parenMass = /\(\s*(?:approx\.?\s*|about\s*)?(\d+(?:\.\d+)?)\s*(g|gm|gms|grams?|kg|oz|lb|ml)\s*\)/i.exec(name);
  if (parenMass && !MASS_G[unit]) {
    const pu = normalizeUnit(parenMass[2]);
    const pv = Number(parenMass[1]);
    if (pv > 0 && (MASS_G[pu] || pu === 'ml')) {
      first = pv;
      last = pv;
      unit = pu;
      name = name.replace(parenMass[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  if (!Number.isFinite(first) || first <= 0) {
    return { qty: null, unit: '', name: name || line, raw: line, extraDeepFry };
  }
  if (!Number.isFinite(last) || last < first) last = first;

  return {
    qty: (first + last) / 2,
    lowQty: first,
    highQty: last,
    unit,
    name,
    raw: line,
    extraDeepFry,
  };
}

// ─── 5. Profile Lookup & Gram Conversion ─────────────────────────────────────

function volumeGramsFromUSDA(profile, unit, preparation) {
  const unitMl = VOLUME_ML[unit];
  if (!unitMl || !profile.units?.length) return null;
  let best = null;
  for (const portion of profile.units) {
    const m = /^(\d+(?:\.\d+)?)\s*(cup|cups|tbsp|tsp|fl oz|liter|ml)\b\s*(.*)$/i.exec(portion.label);
    if (!m || Number(m[1]) <= 0 || !portion.grams) continue;
    const srcUnit = normalizeUnit(m[2]);
    const srcMl = VOLUME_ML[srcUnit];
    if (!srcMl) continue;
    const form = (m[3] || '').replace(/\([^()]*\)/g, '').trim().toLowerCase();
    if (/\bwhipped\b/.test(form) !== (preparation === 'whipped')) continue;
    if (/\b(?:with refuse|whole eggs)\b/.test(form)) continue;
    const score = (preparation && form.includes(preparation) ? 10 : 0) + (srcMl === unitMl ? 3 : 0) + (!form ? 1 : 0);
    const factor = (portion.grams / (srcMl * Number(m[1]))) * unitMl;
    if (!best || score > best.score) best = { factor, score, label: portion.label };
  }
  return best;
}

function countGramsFromUSDA(profile, unit, size) {
  if (!profile.units?.length) return null;
  const standard = /^Egg,/.test(profile.name) ? 'large' : 'medium';
  const tokens = unit && unit !== 'piece'
    ? [unit]
    : [size ?? standard, ...(!size ? ['whole', 'clove', 'pepper', 'head', 'fruit', 'stalk', 'slice', 'small', 'large'] : [])];
  for (const tok of tokens) {
    for (const portion of profile.units) {
      if (!portion.grams) continue;
      const m = /^(\d+(?:\.\d+)?)\s+([a-z]+(?: [a-z]+)?)/i.exec(portion.label);
      if (!m || Number(m[1]) <= 0) continue;
      const words = m[2].toLowerCase().split(/\s+/);
      if (words.includes(tok) && !/\b(?:rings|refuse)\b/i.test(portion.label)) {
        return { factor: portion.grams / Number(m[1]), label: portion.label };
      }
    }
  }
  return null;
}

export function matchProfileId(nameText, ctx, externalDict = null) {
  const { fullKey, normalized } = cleanIngredientName(nameText);
  const candidates = [...new Set([fullKey, normalized])].filter(Boolean);

  // Also try removing trailing plural 's'/'es'
  const expanded = [];
  for (const c of candidates) {
    expanded.push(c);
    if (c.endsWith('es') && c.length > 4) expanded.push(c.slice(0, -2));
    if (c.endsWith('s') && c.length > 3) expanded.push(c.slice(0, -1));
  }

  // 1. Curated verified Indian staple catalog
  for (const c of expanded) {
    const id = CURATED_CATALOG.get(c);
    if (id && ctx.profiles.has(id)) return { id, source: 'curated', normName: normalized };
  }

  // 2. External DeepSeek-mapped dictionary (Step 3)
  if (externalDict) {
    for (const c of expanded) {
      const entry = externalDict.get(c);
      if (entry) {
        if (entry.is_trace_or_water) return { ignored: 'Mapped trace/water', normName: normalized };
        if (entry.profile_id && ctx.profiles.has(entry.profile_id)) {
          return { id: entry.profile_id, source: 'deepseek_dict', dictEntry: entry, normName: normalized };
        }
      }
    }
  }

  // 3. Exact IFCT 2017 name or regional alias
  for (const c of expanded) {
    const set = ctx.ifctExact.get(c);
    if (set?.size === 1) {
      const id = [...set][0];
      if (ctx.profiles.has(id)) return { id, source: 'ifct_exact', normName: normalized };
    }
  }

  // 4. Exact USDA SR Legacy name
  for (const c of expanded) {
    const list = ctx.fdcExact.get(c);
    if (list?.length === 1 && ctx.profiles.has(list[0])) {
      return { id: list[0], source: 'fdc_exact', normName: normalized };
    }
  }

  return { id: null, normName: normalized };
}

export function convertToGrams(qty, unit, profileId, profile, prepInfo, dictEntry = null) {
  // 1. Exact mass units (g, kg, oz, lb, mg)
  if (MASS_G[unit]) {
    return { grams: qty * MASS_G[unit], method: 'mass' };
  }

  const defaults = PROFILE_UNIT_DEFAULTS[profileId];

  // 2. Volume units (cup, tbsp, tsp, katori, bowl, glass, ml, l)
  if (VOLUME_ML[unit]) {
    const ml = VOLUME_ML[unit];
    // Prefer dictEntry explicit volume weights if provided
    if (dictEntry) {
      if (unit === 'cup' && dictEntry.grams_per_cup > 0) return { grams: qty * dictEntry.grams_per_cup, method: 'dict_cup' };
      if (unit === 'tbsp' && dictEntry.grams_per_tbsp > 0) return { grams: qty * dictEntry.grams_per_tbsp, method: 'dict_tbsp' };
      if (unit === 'tsp' && dictEntry.grams_per_tsp > 0) return { grams: qty * dictEntry.grams_per_tsp, method: 'dict_tsp' };
      if (dictEntry.grams_per_cup > 0) return { grams: qty * (dictEntry.grams_per_cup / 240) * ml, method: 'dict_density' };
    }
    // Check USDA household volume portions
    const usdaVol = volumeGramsFromUSDA(profile, unit, prepInfo?.preparation);
    if (usdaVol) return { grams: qty * usdaVol.factor, method: 'usda_vol' };
    // Check curated profile density
    if (defaults?.gPerMl) return { grams: qty * ml * defaults.gPerMl, method: 'curated_density' };
    // Group density fallback
    return { grams: qty * ml * fallbackDensity(profile), method: 'group_density' };
  }

  // 3. Count / Culinary units (piece, clove, sprig, inch, stick, slice, bunch, pinch, handful, etc.)
  const uKey = unit || 'piece';
  if (uKey === 'pinch' || uKey === 'dash') {
    const g = defaults?.pinch ?? 0.35;
    return { grams: qty * g, method: 'pinch' };
  }
  if (uKey === 'drop') {
    return { grams: qty * 0.05, method: 'drop' };
  }
  if (defaults && typeof defaults[uKey] === 'number') {
    return { grams: qty * defaults[uKey], method: 'curated_unit' };
  }
  if (!unit && prepInfo?.size && defaults && typeof defaults[prepInfo.size] === 'number') {
    return { grams: qty * defaults[prepInfo.size], method: 'curated_size' };
  }
  if (dictEntry && dictEntry.grams_per_piece > 0 && (!unit || uKey === 'piece' || uKey === 'slice' || uKey === 'clove' || uKey === 'pod')) {
    return { grams: qty * dictEntry.grams_per_piece, method: 'dict_piece' };
  }
  const usdaCnt = countGramsFromUSDA(profile, unit, prepInfo?.size);
  if (usdaCnt) return { grams: qty * usdaCnt.factor, method: 'usda_count' };

  // Sensible culinary fallbacks for common count units when USDA lacks the exact word
  if (uKey === 'handful' || uKey === 'fistful') {
    const d = defaults?.gPerMl ?? fallbackDensity(profile);
    return { grams: qty * Math.max(8, Math.round(50 * d)), method: 'handful_est' };
  }
  if (uKey === 'bunch') {
    const d = defaults?.gPerMl ?? fallbackDensity(profile);
    return { grams: qty * (d < 0.2 ? 60 : 180), method: 'bunch_est' };
  }
  if (uKey === 'sprig') return { grams: qty * 2.0, method: 'sprig_est' };
  if (uKey === 'leaf') return { grams: qty * 0.5, method: 'leaf_est' };
  if (uKey === 'inch') return { grams: qty * 8.0, method: 'inch_est' };
  if (uKey === 'stick') return { grams: qty * 2.5, method: 'stick_est' };
  if (uKey === 'clove') return { grams: qty * 3.5, method: 'clove_est' };
  if (uKey === 'pod') return { grams: qty * 0.5, method: 'pod_est' };
  if (uKey === 'slice') return { grams: qty * 25, method: 'slice_est' };
  if (uKey === 'cube') return { grams: qty * 18, method: 'cube_est' };
  if (uKey === 'can' || uKey === 'tin') return { grams: qty * 400, method: 'can_est' };
  if (uKey === 'jar') return { grams: qty * 450, method: 'jar_est' };
  if (uKey === 'bottle') return { grams: qty * 355, method: 'bottle_est' };
  if (uKey === 'container' || uKey === 'tub' || uKey === 'carton') return { grams: qty * 227, method: 'container_est' };
  if (uKey === 'box' || uKey === 'bag') return { grams: qty * 340, method: 'box_est' };
  if (uKey === 'package' || uKey === 'pkg' || uKey === 'packet' || uKey === 'pkt') {
    const isSeasoning = /\b(?:seasoning|spice|yeast|gelatin|mix|bouillon|pudding)\b/i.test(profile.name || '');
    return { grams: qty * (isSeasoning ? 28 : 225), method: 'pkt_est' };
  }
  if (uKey === 'envelope' || uKey === 'sachet') return { grams: qty * 7, method: 'sachet_est' };
  if (uKey === 'head') return { grams: qty * 400, method: 'head_est' };
  if (uKey === 'ear' || uKey === 'cob') return { grams: qty * 100, method: 'ear_est' };
  if (uKey === 'rib' || uKey === 'stalk') return { grams: qty * 40, method: 'stalk_est' };
  if (uKey === 'spear') return { grams: qty * 16, method: 'spear_est' };
  if (uKey === 'strip' || uKey === 'rasher') return { grams: qty * 25, method: 'strip_est' };
  if (uKey === 'link') return { grams: qty * 85, method: 'link_est' };
  if (uKey === 'chop') return { grams: qty * 150, method: 'chop_est' };
  if (uKey === 'sheet' || uKey === 'crust' || uKey === 'shell') return { grams: qty * 220, method: 'sheet_est' };
  if (uKey === 'loaf') return { grams: qty * 450, method: 'loaf_est' };
  if (uKey === 'piece' && defaults?.piece) return { grams: qty * defaults.piece, method: 'curated_piece' };

  return null;
}

/**
 * Resolves a single ingredient line into { id, grams, ... } or { ignored } or { cookingMedium } or { issue }.
 */
export function resolveIngredientV2(raw, ctx, externalDict = null, options = null) {
  const parsed = parseIngredientLineV2(raw);
  if (parsed.ignored || parsed.cookingMedium) return parsed;

  // Strip balanced nested parenthetical notes BEFORE splitting on "or" / "/"
  // so "(or 3/4 cup toor dal...)" inside parens never leaves an unclosed "(" fragment!
  let nameWithoutParens = String(parsed.name || raw);
  for (let i = 0; i < 4 && /\([^()]*\)/.test(nameWithoutParens); i++) {
    nameWithoutParens = nameWithoutParens.replace(/\([^()]*\)/g, ' ');
  }
  nameWithoutParens = nameWithoutParens.replace(/\s+/g, ' ').trim();
  const nameToTry = nameWithoutParens || parsed.name || raw;

  // Handle "A or B" and "A / B" alternatives cleanly: try first alternative, then second
  const altParts = /(?:\s+or\s+|\s+\/\s+)/i.test(nameToTry)
    ? nameToTry.split(/(?:\s+or\s+|\s+\/\s+)/i).map(s => s.trim()).filter(Boolean)
    : [nameToTry];

  // Handle "1 can chickpeas/beans/tomatoes/coconut milk" -> map to canned/cooked profile instead of dry!
  if (parsed.unit === 'can' || parsed.unit === 'tin') {
    const lc = nameToTry.toLowerCase();
    if (/\b(?:chickpea|garbanzo|chana|chole)\b/.test(lc)) {
      return { id: 'fdc:173800', grams: (parsed.qty || 1) * 250, method: 'canned_drained_est', source: 'curated', normName: 'canned chickpeas', extraDeepFry: parsed.extraDeepFry };
    }
    if (/\b(?:kidney|rajma)\b/.test(lc)) {
      return { id: 'fdc:175194', grams: (parsed.qty || 1) * 250, method: 'canned_drained_est', source: 'curated', normName: 'canned kidney beans', extraDeepFry: parsed.extraDeepFry };
    }
    if (/\b(?:pinto\s+bean)\b/.test(lc)) {
      return { id: 'fdc:175200', grams: (parsed.qty || 1) * 250, method: 'canned_drained_est', source: 'curated', normName: 'canned pinto beans', extraDeepFry: parsed.extraDeepFry };
    }
    if (/\b(?:white\s+bean|cannellini|navy\s+bean|great\s+northern)\b/.test(lc)) {
      return { id: 'fdc:175203', grams: (parsed.qty || 1) * 250, method: 'canned_drained_est', source: 'curated', normName: 'canned white beans', extraDeepFry: parsed.extraDeepFry };
    }
    if (/\b(?:black\s+bean)\b/.test(lc)) {
      return { id: 'fdc:173735', grams: (parsed.qty || 1) * 250, method: 'canned_drained_est', source: 'curated', normName: 'canned black beans', extraDeepFry: parsed.extraDeepFry };
    }
    if (/\b(?:coconut\s+milk|coconut\s+cream)\b/.test(lc)) {
      return { id: 'fdc:170173', grams: (parsed.qty || 1) * 400, method: 'can_est', source: 'curated', normName: 'canned coconut milk', extraDeepFry: parsed.extraDeepFry };
    }
    if (/\b(?:tomato|tomatoes)\b/.test(lc) && !/paste/.test(lc)) {
      return { id: 'fdc:170051', grams: (parsed.qty || 1) * 400, method: 'can_est', source: 'curated', normName: 'canned tomatoes', extraDeepFry: parsed.extraDeepFry };
    }
  }

  let match = null;
  let chosenName = nameToTry;
  for (const part of altParts) {
    const m = matchProfileId(part, ctx, externalDict);
    if (m.ignored) return { ignored: m.ignored };
    if (m.id) {
      match = m;
      chosenName = part;
      break;
    }
  }
  if (!match) {
    const firstClean = cleanIngredientName(altParts[0]);
    return {
      issue: 'profile_missing',
      normName: firstClean.normalized,
      unit: parsed.unit,
      qty: parsed.qty,
      raw,
    };
  }

  // Cuisine-aware cottage cheese disambiguation:
  // South Asian cuisines use "cottage cheese" to mean Paneer (ifct:L003); rest of the world means USDA Cottage Cheese (fdc:172179).
  if (match.id === 'ifct:L003' && /\bcottage cheese\b/i.test(raw) && !/\bpaneer|panir\b/i.test(raw)) {
    const cui = String(options?.cuisine || '').toLowerCase();
    if (cui && !/^(?:indian|pakistani|nepalese|bangladeshi|india)$/.test(cui)) {
      match = { ...match, id: 'fdc:172179' };
    }
  }

  // Disambiguate "3-4 tomatoes, paste" (whole tomatoes made into paste) when unit is count/empty
  if (match.id === 'fdc:170459' && !parsed.unit && /\btomatoes?\b/i.test(raw) && !/\bcan|tin|tbsp|tsp|cup|g\b/i.test(raw)) {
    match = { ...match, id: 'fdc:170457' };
  }

  // Disambiguate "1 tsp coriander" (spice) vs "1 tbsp chopped coriander" (fresh leaves)
  if (match.id === 'fdc:169997' && (parsed.unit === 'tsp' || parsed.unit === 'tbsp') && !/\b(?:leaf|leaves|fresh|chopped|cilantro|bunch|sprig|garnish)\b/i.test(raw)) {
    match = { ...match, id: 'fdc:170922' };
  }

  const profile = ctx.profiles.get(match.id);
  const prepInfo = cleanIngredientName(chosenName);

  // Guard for omitted metric unit (e.g. RecipeDB "500 panir cubed", "450 plain flour", "150 milk"):
  // Any unitless quantity >= 30 for bulk/non-tiny items is grams (or ml ~ grams), NEVER 500 individual pieces!
  const TINY_COUNTABLE_IDS = new Set([
    'fdc:170931', 'fdc:171321', 'fdc:170919', 'fdc:170934', 'ifct:G010', 'fdc:170917',
    'fdc:170162', 'fdc:170567', 'fdc:172430', 'fdc:170184', 'fdc:168165', 'fdc:169230',
    'fdc:171324', 'fdc:170929', 'fdc:170923',
  ]);
  if (!parsed.unit && parsed.qty >= 30 && !TINY_COUNTABLE_IDS.has(match.id)) {
    return {
      id: match.id,
      grams: parsed.qty,
      method: 'inferred_metric_g',
      source: match.source,
      normName: match.normName,
      extraDeepFry: parsed.extraDeepFry,
    };
  }

  // Guard for "1 chicken" (whole chicken ~ 950g edible meat) vs "6 pieces chicken" (6 * 60g)
  if (match.id === 'fdc:171052' && !parsed.unit && parsed.qty > 0 && parsed.qty <= 2 && !/\b(?:piece|cube|chunk|breast|thigh|leg|drumstick|wing|fillet)\b/i.test(raw)) {
    return {
      id: match.id,
      grams: parsed.qty * 950,
      method: 'whole_chicken_est',
      source: match.source,
      normName: match.normName,
      extraDeepFry: parsed.extraDeepFry,
    };
  }

  // Unquantified small herbs/spices/garnishes -> bounded culinary default
  if (!(parsed.qty > 0)) {
    if (/\b(?:curry leaves|coriander|cilantro|mint|parsley|bay leaf|saffron|asafoetida|hing|pepper|garam masala|chaat masala|turmeric|cinnamon|cloves|cardamom|mustard|cumin|lemon|lime)\b/i.test(chosenName) ||
        profile.group === 'Condiments and Spices' ||
        /^Spices,/i.test(profile.name)) {
      return {
        id: match.id,
        grams: 2.0,
        method: 'unquantified_spice_est',
        source: match.source,
        normName: match.normName,
        extraDeepFry: parsed.extraDeepFry,
      };
    }
    return {
      issue: 'qty_missing',
      id: match.id,
      normName: match.normName,
      raw,
    };
  }

  const conv = convertToGrams(parsed.qty, parsed.unit, match.id, profile, prepInfo, match.dictEntry);
  if (!conv || !(conv.grams > 0)) {
    return {
      issue: 'unit_missing',
      id: match.id,
      normName: match.normName,
      unit: parsed.unit || 'piece',
      qty: parsed.qty,
      raw,
    };
  }

  const edibleFactor = match.dictEntry?.edible_factor > 0 && match.dictEntry.edible_factor <= 1
    ? match.dictEntry.edible_factor
    : 1.0;

  return {
    id: match.id,
    grams: conv.grams * edibleFactor,
    method: conv.method,
    source: match.source,
    normName: match.normName,
    extraDeepFry: parsed.extraDeepFry,
  };
}

// ─── 6. BM25 Candidate Retriever for Step 3 DeepSeek Mapping ─────────────────

const SEARCH_STOP = new Set('of and the ground fresh finely large small medium whole pieces with food raw in to for a an or'.split(' '));

function searchTokens(text) {
  return new Set(
    key(text)
      .split(' ')
      .filter(w => w.length > 1 && !SEARCH_STOP.has(w))
      .map(w => w.replace(/ies$/, 'y').replace(/(?:ches|shes)$/, m => m.slice(0, -2)).replace(/s$/, '')),
  );
}

export function buildCandidateRetriever(profiles) {
  const docs = [];
  const df = new Map();
  for (const [id, p] of profiles) {
    if (!REQUIRED_NUTRIENTS.every(n => Number.isFinite(p.values?.[n]))) continue;
    const text = [p.name, ...(p.aliases || [])].join(' ');
    const words = searchTokens(text);
    docs.push({ id, name: p.name, sourceKind: p.sourceKind, words, kcal: Math.round(p.values.kcal) });
    for (const w of words) df.set(w, (df.get(w) ?? 0) + 1);
  }
  const N = docs.length;
  return (query, limit = 12) => {
    const qWords = searchTokens(query);
    if (!qWords.size) return [];
    const scored = [];
    for (const d of docs) {
      let score = 0;
      let hits = 0;
      for (const w of qWords) {
        if (d.words.has(w)) {
          hits++;
          score += Math.log2(1 + N / (df.get(w) || 1));
        }
      }
      if (hits === 0) continue;
      // Boost IFCT slightly for authentic Indian foods & penalize verbose branded/babyfood USDA entries
      let mult = 1.0;
      if (d.sourceKind === 'ifct') mult *= 1.15;
      if (/^Babyfood,|^Fast foods,|^Restaurant,|^McDONALD/i.test(d.name)) mult *= 0.45;
      score = (score / Math.sqrt(d.words.size + 1)) * mult;
      scored.push({ id: d.id, name: d.name, kcal: d.kcal, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map(({ id, name, kcal }) => ({ id, name, kcal }));
  };
}
