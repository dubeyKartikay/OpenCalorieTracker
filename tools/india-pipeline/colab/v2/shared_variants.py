# Shared variant-protection rules used in BOTH Stage 1 AND Stage 3 so
# nutritionally distinct variants (e.g. Ragi Dosa vs Rava Dosa, Baked vs Fried Samosa,
# Paneer Tikka vs Chicken Tikka) can NEVER collapse at any stage.
import re

PROTEIN_GROUPS = {
    "chicken": ["chicken", "murgh", "murg", "kodi", "kozhi"],
    "mutton": ["mutton", "lamb", "goat", "keema", "kheema", "gosht", "nalli", "nihari"],
    "fish": ["fish", "machli", "machher", "macher", "meen", "salmon", "pomfret", "rohu", "hilsa", "ilish", "sardine", "mackerel", "tuna", "surmai", "seer", "bhetki", "katla", "anchovy", "netholi"],
    "prawn": ["prawn", "prawns", "shrimp", "jhinga", "chingri", "chemmeen", "kolambi"],
    "crab": ["crab", "kekda", "nandu"],
    "egg": ["egg", "eggs", "anda", "ande", "mutta", "muttai", "dim"],
    "pork": ["pork", "bacon", "ham"],
    "beef": ["beef", "buff"],
    "paneer": ["paneer", "cottage cheese", "chenna", "chhena"],
    "tofu": ["tofu"],
    "mushroom": ["mushroom", "mushrooms", "khumb"],
    "soya": ["soya", "soybean", "soyabean", "meal maker", "nutrela"],
}

GRAIN_GROUPS = {
    "rava": ["rava", "rawa", "sooji", "suji", "semolina"],
    "ragi": ["ragi", "finger millet", "nachni", "kezhvaragu"],
    "oats": ["oats", "oatmeal", "oat"],
    "besan": ["besan", "gram flour", "chickpea flour", "kadala mavu"],
    "jowar": ["jowar", "sorghum", "cholam"],
    "bajra": ["bajra", "pearl millet", "kambu"],
    "quinoa": ["quinoa"],
    "sabudana": ["sabudana", "sago", "tapioca", "javvarisi"],
    "poha": ["poha", "aval", "atukulu", "chivda", "flattened rice", "beaten rice"],
    "wheat": ["whole wheat", "atta", "gehu", "godhuma"],
    "rice_flour": ["rice flour", "akki", "arisi mavu"],
    "moong": ["moong", "mung", "pesara", "pasi paruppu"],
    "urad": ["urad", "ulundu", "black gram"],
    "toor": ["toor", "tuvar", "arhar"],
    "masoor": ["masoor", "red lentil"],
    "chana": ["chana", "chole", "chickpea", "kabuli", "kala chana"],
    "rajma": ["rajma", "kidney bean"],
    "makhana": ["makhana", "fox nut", "lotus seed"],
    "barnyard": ["barnyard", "sama", "samak", "kuthiraivali"],
    "foxtail": ["foxtail", "thinai", "kangni"],
    "brown_rice": ["brown rice"],
}

FORM_GROUPS = {
    "vada": ["vada", "vadai", "wada", "bonda"],
    "upma": ["upma", "uppuma", "uppittu"],
    "khichdi": ["khichdi", "khichri", "kichadi", "pongal"],
    "dosa": ["dosa", "dosai", "dose"],
    "idli": ["idli", "idly"],
    "uttapam": ["uttapam", "uthappam", "oothappam"],
    "appam": ["appam", "paniyaram", "paddu"],
    "paratha": ["paratha", "parotta", "parantha"],
    "roti": ["roti", "chapati", "chapathi", "phulka", "bhakri", "thepla"],
    "puri": ["puri", "poori", "bhatura", "luchi"],
    "naan": ["naan", "kulcha"],
    "halwa": ["halwa", "sheera", "kesari", "shira"],
    "kheer": ["kheer", "payasam", "payesh", "phirni", "firni"],
    "ladoo": ["ladoo", "laddu", "laddoo", "undae"],
    "barfi": ["barfi", "burfi", "kalakand", "peda", "palkova"],
    "pakora": ["pakora", "pakoda", "bhajiya", "bhajji", "bajji", "fritter"],
    "cutlet": ["cutlet", "tikki", "kabab", "kebab", "patty", "patties", "kofta"],
    "biryani": ["biryani", "biriyani"],
    "pulao": ["pulao", "pulav", "pilaf", "fried rice"],
    "chutney": ["chutney", "pachadi", "thogayal"],
    "pickle": ["pickle", "achar", "achaar", "oorugai", "thokku"],
    "raita": ["raita", "kosambari", "salad", "kachumber"],
    "soup": ["soup", "shorba", "rasam", "saaru"],
    "lassi": ["lassi", "chaas", "buttermilk", "smoothie", "milkshake", "shake"],
    "cake": ["cake", "cupcake", "muffin", "brownie", "tart", "pie"],
    "cookie": ["cookie", "cookies", "biscuit", "biscuits", "nankhatai"],
    "cheela": ["cheela", "chilla", "adai", "pancake"],
}

FLAVOR_AND_PREP_GROUPS = {
    "chocolate": ["chocolate", "cocoa", "choco"],
    "vanilla": ["vanilla"],
    "mango": ["mango", "aam", "manga"],
    "orange": ["orange", "santra"],
    "strawberry": ["strawberry"],
    "banana": ["banana", "kela", "vazhakkai", "nendran"],
    "apple": ["apple", "seb"],
    "coconut": ["coconut", "nariyal", "thengai", "kopra"],
    "peanut": ["peanut", "groundnut", "moongfali", "shengdana"],
    "sesame": ["sesame", "til", "ellu"],
    "aloo": ["aloo", "alu", "potato", "batata", "urulai"],
    "gobi": ["gobi", "gobhi", "cauliflower"],
    "palak": ["palak", "spinach", "keerai"],
    "methi": ["methi", "fenugreek"],
    "bhindi": ["bhindi", "okra", "ladyfinger", "vendakkai"],
    "baingan": ["baingan", "brinjal", "eggplant", "aubergine", "vankaya", "kathirikai"],
    "lauki": ["lauki", "doodhi", "bottle gourd", "sorakaya"],
    "karela": ["karela", "bitter gourd", "pavakkai"],
    "cabbage": ["cabbage", "patta gobi", "muttaikose"],
    "carrot": ["carrot", "gajar"],
    "beetroot": ["beetroot", "beet"],
    "broccoli": ["broccoli"],
    "corn": ["corn", "makai", "bhutta", "sweetcorn"],
    "capsicum": ["capsicum", "bell pepper", "shimla mirch"],
    "kaju": ["kaju", "cashew"],
    "badam": ["badam", "almond"],
    "pista": ["pista", "pistachio"],
    "kesar": ["kesar", "saffron"],
    "mawa": ["mawa", "khoya", "khoa"],
    "malai": ["malai"],
    "matar": ["matar", "mutter", "green peas", "peas"],
    "cheese": ["cheese", "cheesy"],
    "butter": ["butter", "makhani"],
    "masala_dosa": ["masala dosa", "mysore dosa", "set dosa", "neer dosa", "paper dosa"],
    "baked": ["baked", "air fryer", "air fried", "no fry", "non fried", "oil free"],
    "deep_fried": ["deep fried"],
    "eggless": ["eggless"],
    "vegan": ["vegan"],
    "keto": ["keto", "low carb"],
    "jain": ["jain", "no onion no garlic"],
    "sugar_free": ["sugar free", "no sugar"],
}

def _compile(d):
    return {k: re.compile(r"\b(?:" + "|".join(re.escape(w) for w in ws) + r")\b", re.IGNORECASE) for k, ws in d.items()}

_PATS = [_compile(PROTEIN_GROUPS), _compile(GRAIN_GROUPS), _compile(FORM_GROUPS), _compile(FLAVOR_AND_PREP_GROUPS)]

def extract_variant_sig(text: str) -> str:
    """Returns a deterministic canonical signature of protein|grain|form|flavor+prep tokens.
    Scans the full title (including parentheticals!) so 'Dosa (Ragi)' != 'Dosa (Rava)'."""
    norm_text = re.sub(r"\bcottage\s+cheese\b", "paneer", text or "", flags=re.IGNORECASE)
    parts = []
    for pat in _PATS:
        hits = sorted(k for k, p in pat.items() if p.search(norm_text))
        parts.append("+".join(hits))
    return "|".join(parts)

def check_nutrition_readiness(rec: dict) -> tuple[bool, list[str]]:
    """Strict nutrition-readiness gate: NEVER allows missing servings or unquantified caloric mains into ready export."""
    gaps = []
    if not rec.get("is_latin", True):
        gaps.append("non_latin")
    serv = rec.get("servings")
    if not (isinstance(serv, (int, float)) and 0 < serv <= 30):
        gaps.append("missing_or_invalid_servings")
    ing_count = rec.get("ingredient_count", 0)
    if ing_count < 2:
        gaps.append("too_few_ingredients")
    qty_ratio = rec.get("qty_ratio", 0.0)
    if qty_ratio < 0.50:
        gaps.append("low_qty_ratio")
    cal_ratio = rec.get("caloric_qty_ratio", qty_ratio)
    if cal_ratio < 0.70:
        gaps.append("unquantified_caloric_ingredients")
    return (len(gaps) == 0), gaps