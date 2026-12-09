import gc
import gzip
import json
import os
import re
import time
from collections import Counter, defaultdict

import numpy as np
import torch
import torch.nn.functional as F
from transformers import AutoModelForCausalLM, AutoTokenizer
from transformers.cache_utils import DynamicCache

WORK_DIR = "/content/work"
IN_CLUSTERS = f"{WORK_DIR}/stage1_clusters.jsonl"
CKPT_PASS1 = f"{WORK_DIR}/stage2_pass1_keep.jsonl"
CKPT_PASS2 = f"{WORK_DIR}/stage2_pass2_category.jsonl"
CKPT_PASS3 = f"{WORK_DIR}/stage2_pass3_method.jsonl"
CKPT_PASS4 = f"{WORK_DIR}/stage2_pass4_region.jsonl"

OUT_CURATED_GZ = f"{WORK_DIR}/curated_india_recipes.jsonl.gz"
OUT_NEEDS_FETCH_GZ = f"{WORK_DIR}/curated_needs_fetch.jsonl.gz"
OUT_DROPPED_SAMPLE = f"{WORK_DIR}/curated_dropped_sample.jsonl"
OUT_SUMMARY = f"{WORK_DIR}/curated_summary.json"

MODEL_ID = "Qwen/Qwen2.5-7B-Instruct"
BATCH_SIZE = 32
SUF_MAX_LEN = 56
KEEP_THRESHOLD = 0.55

CORE_INDIAN_SITES = {
    "clearcals", "vegrecipesofindia", "archanaskitchen", "hebbarskitchen",
    "TarlaDalal_Dataset", "tarladalal", "pachakam", "rakskitchen",
    "sharmispassions", "yummytummyaarthi", "sanjeevkapoor", "ndtvfood",
    "awesomecuisine", "simpleindianrecipes", "indianhealthyrecipes",
    "dassanasvegrecipes", "cookwithmanali", "ministryofcurry", "pipingpotcurry",
    "whiskaffair", "myfoodstory", "padhuskitchen", "subbuskitchen",
    "sailusfood", "madhurasrecipe", "bong_eats", "bongeats", "chakali",
    "nishamadhulika", "jeyashriskitchen", "slurrp", "recipeingujarati",
    "sinamontales", "saffrontrail", "recipedb",
}
EXTRA_INDIAN_SITES = {"cookpad", "timesofindia"}

# -----------------------------------------------------------------------------
# Prompts & Label Schemas
# -----------------------------------------------------------------------------
PASS1_SYSTEM = (
    "You curate dishes for an Indian calorie tracker app. Reply with ONE letter only:\n"
    "A = Classic pan-Indian dish (Dal Tadka, Bhindi Ki Sabji, Paneer Butter Masala, Biryani, Dosa, Idli, Samosa, Paratha, Kheer, Chai)\n"
    "B = Authentic regional Indian dish from any Indian state (Vatha Kulambu, Avial, Puran Poli, Unnakaya, Dakor Na Gota, Kosambari, Thoran, Pachadi, Ragi Pakoda, Ilish Jhol, Litti Chokha, Undhiyu, Vaeth Chaman)\n"
    "C = Popular Indo-Chinese, Indian street food, or everyday food commonly eaten in Indian homes/cafes (Veg Manchurian, Chilli Paneer, Pav Bhaji, Vada Pav, Masala Maggi, Bread Omelette, Veg Sandwich, Cold Coffee, Oats Porridge, Fruit Chaat, Momos)\n"
    "D = DROP: Non-Indian/Western/foreign dish (Irish Soda Bread, Caesar Dressing, Kale Chips, Everything Bagels, Chocolate Cake Pops, Enchiladas, Tiramisu, Beef Bourguignon, Ramen, Somen, Sushi), multi-dish meal combo/thali (e.g. 'Biryani With Lassi', 'Lunch Box Menu'), or non-recipe/how-to guide."
)
PASS1_LABELS = [
    ("A", "core_indian"),
    ("B", "regional_indian"),
    ("C", "everyday_india"),
    ("D", "non_indian"),
]

PASS2_SYSTEM = (
    "Classify the Indian dish into ONE food category. Reply with ONE letter only:\n"
    "A = curry (gravy curries, masala, korma, butter chicken, paneer gravy, egg/meat/fish curry)\n"
    "B = dal (lentil dals, sambar, kadhi, rajma, chole, chickpea/bean gravies)\n"
    "C = sabzi (dry or semi-dry vegetable stir-fry, bhaji, poriyal, thoran, bharta, subzi)\n"
    "D = rice (biryani, pulao, khichdi, fried rice, lemon rice, curd rice, pongal, tahri)\n"
    "E = flatbread (roti, chapati, paratha, naan, puri, bhatura, kulcha, thepla, bhakri, appam)\n"
    "F = breakfast (idli, dosa, upma, poha, uttapam, cheela, pongal, oats, omelette, sandwich, bread toast)\n"
    "G = snack (samosa, pakora, vada, cutlet, tikki, chaat, pav bhaji, dhokla, kachori, kebab, tikka, momos, manchurian)\n"
    "H = sweet (halwa, kheer, payasam, ladoo, barfi, gulab jamun, jalebi, rasmalai, peda, cake, pudding, dessert)\n"
    "I = chutney_pickle (chutney, pachadi, achar, pickle, podi, spice mix, sauce, dip)\n"
    "J = raita_salad (raita, kachumber, kosambari, sprouts salad, koshimbir, salad)\n"
    "K = soup_rasam (soup, shorba, rasam, saaru, broth)\n"
    "L = beverage (chai, coffee, lassi, chaas, buttermilk, sharbat, juice, smoothie, milkshake, cooler)"
)
PASS2_LABELS = [
    ("A", "curry"),
    ("B", "dal"),
    ("C", "sabzi"),
    ("D", "rice"),
    ("E", "flatbread"),
    ("F", "breakfast"),
    ("G", "snack"),
    ("H", "sweet"),
    ("I", "chutney_pickle"),
    ("J", "raita_salad"),
    ("K", "soup_rasam"),
    ("L", "beverage"),
]

PASS3_SYSTEM = (
    "Classify the primary cooking method of this dish (critical for oil retention and calorie calculation). Reply with ONE letter only:\n"
    "A = simmered_curry (simmered in gravy, sauce, milk, dal, sambar, rasam, soup, kheer)\n"
    "B = dry_sauteed (stir-fried or sauteed in pan/kadhai with moderate oil: sabzi, poha, upma, bhaji, fried rice, manchurian, halwa)\n"
    "C = steamed (steamed in steamer/idli mould: idli, dhokla, modak, momos, puttu, idiyappam)\n"
    "D = boiled (boiled or pressure-cooked in water: plain rice, boiled egg, boiled chana, chai)\n"
    "E = griddle_tawa (cooked on flat tawa/griddle with light oil/ghee: roti, chapati, paratha, dosa, uttapam, cheela, thepla, toast)\n"
    "F = shallow_fried (pan-fried or shallow-fried in noticeable oil: tikki, cutlet, fish fry, aloo fry, omelette, crispy bhindi)\n"
    "G = deep_fried (deep-fried in oil/ghee: samosa, pakora, vada, puri, bhatura, jalebi, gulab jamun, kachori, bonda, murukku, chips)\n"
    "H = baked_roasted (baked in oven, tandoor, grill, air fryer, or dry roasted: tandoori chicken, paneer tikka, naan, cake, cookie, roasted makhana)\n"
    "I = raw_or_blended (no cooking or blended raw: raita, salad, kosambari, raw chutney, lassi, smoothie, cold coffee, juice, pickle)"
)
PASS3_LABELS = [
    ("A", "simmered_curry"),
    ("B", "dry_sauteed"),
    ("C", "steamed"),
    ("D", "boiled"),
    ("E", "griddle_tawa"),
    ("F", "shallow_fried"),
    ("G", "deep_fried"),
    ("H", "baked_roasted"),
    ("I", "raw_or_blended"),
]

PASS4_SYSTEM = (
    "Classify the cuisine region of this Indian dish. Reply with ONE letter only:\n"
    "A = pan_indian (eaten across India: dal, roti, khichdi, pulao, samosa, chai, raita, kheer)\n"
    "B = north_indian (North/Punjabi/Mughlai: paneer butter masala, chole, rajma, naan, paratha, butter chicken)\n"
    "C = south_indian (general South Indian: idli, dosa, sambar, rasam, upma, coconut chutney, pongal)\n"
    "D = maharashtrian (Maharashtra/Konkan: poha, misal, puran poli, thalipeeth, sabudana vada, modak)\n"
    "E = gujarati (Gujarat: dhokla, thepla, khandvi, undhiyu, handvo, fafda, gota)\n"
    "F = bengali_eastern (Bengali/Odia/Bihari/NE: macher jhol, luchi, rasgulla, litti chokha, dalma, pitha)\n"
    "G = rajasthani (Rajasthan: dal baati, gatte ki sabzi, ker sangri, ghewar, kachori)\n"
    "H = kerala_tamil (Kerala/Tamil/Chettinad: appam, avial, thoran, puttu, payasam, kulambu, kootu)\n"
    "I = andhra_karnataka (Andhra/Telangana/Karnataka: pesarattu, gongura, bisi bele bath, akki roti, kosambari)\n"
    "J = goan_kashmiri_hyderabadi (Goan/Kashmiri/Hyderabadi/Sindhi/Parsi: vindaloo, rogan josh, haleem, dhansak)\n"
    "K = indo_chinese (Indo-Chinese: manchurian, chilli paneer, hakka noodles, schezwan rice, momos)\n"
    "L = everyday_international (cafe/everyday in India: omelette, maggi, sandwich, pasta, pizza, oats, smoothie)"
)
PASS4_LABELS = [
    ("A", "pan_indian"),
    ("B", "north_indian"),
    ("C", "south_indian"),
    ("D", "maharashtrian"),
    ("E", "gujarati"),
    ("F", "bengali_eastern"),
    ("G", "rajasthani"),
    ("H", "kerala_tamil"),
    ("I", "andhra_karnataka"),
    ("J", "goan_kashmiri_hyderabadi"),
    ("K", "indo_chinese"),
    ("L", "everyday_international"),
]


def select_candidates(all_clusters: list[dict]) -> list[dict]:
    out = []
    for c in all_clusters:
        if c["cluster_size"] >= 2:
            out.append(c)
            continue
        if not c.get("is_latin", True):
            continue
        site = c["rep_site"]
        if site in CORE_INDIAN_SITES:
            if c["ingredient_count"] >= 2 and c["qty_ratio"] >= 0.4 and c.get("servings"):
                out.append(c)
        elif site in EXTRA_INDIAN_SITES:
            if c["ingredient_count"] >= 3 and c["qty_ratio"] >= 0.5 and c.get("servings"):
                out.append(c)
    return out


def get_model_and_tok():
    t0 = time.time()
    print(f"[Stage 2] Loading {MODEL_ID} (backbone + letter head only to save ~1.1 GB HBM) ...", flush=True)
    tok_local = AutoTokenizer.from_pretrained(MODEL_ID, padding_side="right")
    if tok_local.pad_token is None:
        tok_local.pad_token = tok_local.eos_token
    device = "cuda" if torch.cuda.is_available() else "tpu"
    dtype = torch.float16 if device == "cuda" else torch.bfloat16

    full_model = AutoModelForCausalLM.from_pretrained(MODEL_ID, dtype=dtype)
    full_model.eval()
    # Extract ONLY the rows of lm_head for letters A..L (~86 KB instead of 1.09 GB!)
    letter_rows = {}
    for ch in "ABCDEFGHIJKL":
        tid = tok_local.encode(ch, add_special_tokens=False)[0]
        letter_rows[ch] = full_model.lm_head.weight[tid].detach().clone().to(device=device, dtype=dtype)
    backbone = full_model.model
    del full_model.lm_head
    del full_model
    gc.collect()
    backbone.to(device)
    print(f"[Stage 2] Loaded {MODEL_ID} backbone onto {device} in {time.time()-t0:.1f}s", flush=True)
    return backbone, letter_rows, tok_local


def run_prefix_cached_pass(
    pass_name: str,
    items: list[dict],
    sys_prompt: str,
    labels: list[tuple[str, str]],
    ckpt_path: str,
    backbone,
    letter_rows: dict,
    tok,
):
    results = {}
    if os.path.exists(ckpt_path):
        with open(ckpt_path, "r", encoding="utf-8") as f:
            for line in f:
                row = json.loads(line)
                results[row["cluster_id"]] = row
        print(f"[{pass_name}] Resumed {len(results):,}/{len(items):,} from {ckpt_path}", flush=True)

    remaining = [c for c in items if c["cluster_id"] not in results]
    if not remaining:
        print(f"[{pass_name}] Already complete ({len(results):,} items).", flush=True)
        return results

    device = next(backbone.parameters()).device
    tok.padding_side = "right"
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token

    label_names = [name for _, name in labels]
    lm_sub = torch.stack([letter_rows[ch] for ch, _ in labels], dim=0)  # [num_labels, H]

    # Build prefix KV cache ONCE
    prefix_text = "<|im_start|>system\n" + sys_prompt + "<|im_end|>\n<|im_start|>user\n"
    prefix_ids = tok(prefix_text, return_tensors="pt", add_special_tokens=False)["input_ids"].to(device)
    prefix_len = int(prefix_ids.shape[1])

    with torch.no_grad():
        p_out = backbone(input_ids=prefix_ids, use_cache=True)
        base_kv = p_out.past_key_values

    if hasattr(base_kv, "layers"):
        exp_ks = [layer.keys.expand(BATCH_SIZE, -1, -1, -1).contiguous() for layer in base_kv.layers]
        exp_vs = [layer.values.expand(BATCH_SIZE, -1, -1, -1).contiguous() for layer in base_kv.layers]
    else:
        exp_ks = [k.expand(BATCH_SIZE, -1, -1, -1).contiguous() for k in base_kv.key_cache]
        exp_vs = [v.expand(BATCH_SIZE, -1, -1, -1).contiguous() for v in base_kv.value_cache]

    prefix_mask = torch.ones((BATCH_SIZE, prefix_len), dtype=torch.long, device=device)
    base_pos = torch.arange(prefix_len, prefix_len + SUF_MAX_LEN, dtype=torch.long, device=device).unsqueeze(0).expand(BATCH_SIZE, -1)
    batch_arange = torch.arange(BATCH_SIZE, dtype=torch.long, device=device)

    print(
        f"[{pass_name}] Running {len(remaining):,} items (prefix_len={prefix_len}, bs={BATCH_SIZE}, suf_max={SUF_MAX_LEN}) ...",
        flush=True,
    )

    def make_suffix(c: dict) -> str:
        ings = ", ".join(c["core_ingredients"][:5]) if c.get("core_ingredients") else "unknown"
        title = c["clean_title"][:76]
        return f"Dish: {title}\nIngredients: {ings}\nLetter:<|im_end|>\n<|im_start|>assistant\n"

    t0 = time.time()
    done_now = 0
    buf_lines = []

    with open(ckpt_path, "a", encoding="utf-8") as ckpt_f:
        for start in range(0, len(remaining), BATCH_SIZE):
            batch = remaining[start : start + BATCH_SIZE]
            real_len = len(batch)
            suffixes = [make_suffix(c) for c in batch]
            if real_len < BATCH_SIZE:
                suffixes.extend([suffixes[-1]] * (BATCH_SIZE - real_len))

            enc = tok(
                suffixes,
                return_tensors="pt",
                padding="max_length",
                max_length=SUF_MAX_LEN,
                truncation=True,
                add_special_tokens=False,
            )
            suf_ids = enc["input_ids"].to(device)
            suf_mask = enc["attention_mask"].to(device)
            # With right-padding, last non-pad index is suf_mask.sum(dim=1) - 1
            last_idx = (suf_mask.sum(dim=1) - 1).clamp(min=0)
            full_mask = torch.cat([prefix_mask, suf_mask], dim=1)

            cache = DynamicCache()
            for idx, (k, v) in enumerate(zip(exp_ks, exp_vs)):
                cache.update(k, v, idx)

            with torch.no_grad():
                h_all = backbone(
                    input_ids=suf_ids,
                    attention_mask=full_mask,
                    position_ids=base_pos,
                    past_key_values=cache,
                    use_cache=False,
                ).last_hidden_state  # [B, SUF_MAX_LEN, H]
                h_last = h_all[batch_arange, last_idx]  # [B, H]
                logits = torch.matmul(h_last, lm_sub.T).float()
                probs = F.softmax(logits, dim=-1).cpu().numpy()

            for c, p in zip(batch, probs[:real_len]):
                p_list = [round(float(x), 4) for x in p]
                top_i = int(np.argmax(p))
                row = {
                    "cluster_id": c["cluster_id"],
                    "label": label_names[top_i],
                    "conf": round(float(p[top_i]), 4),
                    "probs": p_list,
                }
                if pass_name == "Pass1_Keep":
                    p_keep = float(p[0] + p[1] + p[2])
                    tier_i = int(np.argmax(p[:3]))
                    row["p_keep"] = round(p_keep, 4)
                    row["keep"] = bool(p_keep >= KEEP_THRESHOLD)
                    row["indian_tier"] = label_names[tier_i] if row["keep"] else "non_indian"

                results[c["cluster_id"]] = row
                buf_lines.append(json.dumps(row) + "\n")

            done_now += real_len
            if len(buf_lines) >= 1600 or done_now == len(remaining):
                ckpt_f.writelines(buf_lines)
                ckpt_f.flush()
                buf_lines.clear()
                elapsed = time.time() - t0
                rate = done_now / max(elapsed, 0.1)
                eta = (len(remaining) - done_now) / max(rate, 0.1) / 60.0
                print(
                    f"[{pass_name}] {len(results):,}/{len(items):,} ({rate:.1f} items/s, elapsed {elapsed/60:.1f}m, ETA {eta:.1f}m)",
                    flush=True,
                )

    del exp_ks, exp_vs, base_kv, p_out, prefix_mask, base_pos, batch_arange, lm_sub
    gc.collect()
    return results


# -----------------------------------------------------------------------------
# Stage 3: Clean Canonical Naming & Second-Pass Exact Merge
# -----------------------------------------------------------------------------
PAREN_FLUFF_RE = re.compile(
    r"\s*\((?:[^)]*(?:recipe|easy|quick|instant\s*pot|stovetop|stove\s*top|video|step\s*by\s*step|restaurant|dhaba|hotel|home\s*made|homemade|indian|style|special|tiffin|kids|lunch|dinner|breakfast|snack|monsoon|summer|winter|fasting|vrat|festival|holi|diwali|navratri|healthy|weight\s*loss|oil\s*free|10\s*min|15\s*min|20\s*min|30\s*min|in\s+hindi|in\s+tamil)[^)]*)\)",
    re.IGNORECASE,
)
LEADING_JUNK_RE = re.compile(
    r"^(?:(?:and|the|my|our|how\s+to\s+make|make|making|indian|authentic|traditional|classic|easy|quick|simple|best|perfect|yummy|tasty|delicious|healthy|super|instant|homemade|home\s+made|restaurant\s+style|dhaba\s+style|hotel\s+style|street\s+style|street\s+food)\s+)+",
    re.IGNORECASE,
)
TRAILING_BRAND_RE = re.compile(
    r"\s*(?:-|–|—|:|\|)\s*(?:roz\s+ka\s+khana.*|with\s+figaro.*|recipe.*|how\s+to.*|indian\s+.*|easy\s+.*|quick\s+.*|south\s+indian\s+style.*|north\s+indian\s+style.*)$",
    re.IGNORECASE,
)

PROTEIN_GROUPS = {
    "chicken": ["chicken", "murgh", "murg", "kodi", "kozhi"],
    "mutton": ["mutton", "lamb", "goat", "keema", "kheema", "gosht", "nihari"],
    "fish": ["fish", "machli", "machher", "macher", "meen", "salmon", "pomfret", "rohu", "hilsa", "ilish", "sardine", "mackerel", "surmai", "bhetki", "katla", "netholi"],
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
PROTEIN_PATS = {
    g: re.compile(r"\b(?:" + "|".join(re.escape(w) for w in ws) + r")\b", re.IGNORECASE)
    for g, ws in PROTEIN_GROUPS.items()
}


def protein_sig(text: str) -> str:
    return "+".join(sorted(g for g, p in PROTEIN_PATS.items() if p.search(text)))


def clean_canonical_name(raw: str) -> str:
    s = str(raw or "").strip()
    s = PAREN_FLUFF_RE.sub("", s)
    s = TRAILING_BRAND_RE.sub("", s)
    # Drop trailing unclosed parenthesis like "Coconut Chutney ("
    s = re.sub(r"\s*\([^)]*$", "", s)
    s = LEADING_JUNK_RE.sub("", s)
    s = re.sub(r"\s*\brecipes?\b\s*$", "", s, flags=re.IGNORECASE)
    s = re.sub(r"[!]+$", "", s)
    s = re.sub(r"\s+", " ", s).strip(" -:,/|")
    if not s:
        s = str(raw or "").strip()
    # Smart title-case if all-lowercase or ALL-CAPS
    if s == s.lower() or s == s.upper():
        small = {"of", "in", "with", "and", "or", "ka", "ki", "ke", "na", "ni", "nu", "no", "la", "a", "the", "for", "on"}
        words = s.lower().split()
        s = " ".join(w if (i > 0 and w in small) else w.capitalize() for i, w in enumerate(words))
    return s


def canonical_merge_key(name: str) -> str:
    s = re.sub(r"\([^)]*\)", " ", name).lower()
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    # Normalize common Indian spelling variants so duplicates collapse cleanly
    repls = [
        (r"\bveg\b", "vegetable"),
        (r"\bsabji\b", "sabzi"),
        (r"\bbhaji\b", "bhaji"),
        (r"\bbiriyani\b", "biryani"),
        (r"\bpulav\b", "pulao"),
        (r"\bchapathi\b", "chapati"),
        (r"\bparantha\b", "paratha"),
        (r"\bpooris?\b", "puri"),
        (r"\bpuris\b", "puri"),
        (r"\bvadai\b", "vada"),
        (r"\bwada\b", "vada"),
        (r"\bpakoda\b", "pakora"),
        (r"\bchilla\b", "cheela"),
        (r"\bkhichri\b", "khichdi"),
        (r"\brawa\b", "rava"),
        (r"\bsuji\b", "sooji"),
        (r"\bmutter\b", "matar"),
        (r"\bgobhi\b", "gobi"),
        (r"\bladdoo\b", "ladoo"),
        (r"\bladdu\b", "ladoo"),
        (r"\bburfi\b", "barfi"),
        (r"\bachaar\b", "achar"),
        (r"\bsubzi\b", "sabzi"),
        (r"\bdahl\b", "dal"),
        (r"\bdaal\b", "dal"),
    ]
    for pat, rep in repls:
        s = re.sub(pat, rep, s)
    return re.sub(r"\s+", " ", s).strip()


def is_usable_quantified(c: dict) -> bool:
    return bool(c.get("is_latin") and c.get("ingredient_count", 0) >= 2 and c.get("qty_ratio", 0) >= 0.35)


def finalize(candidates, p1, p2, p3, p4):
    t0 = time.time()
    kept_items = []
    dropped_items = []

    for c in candidates:
        cid = c["cluster_id"]
        d1 = p1.get(cid)
        if not d1:
            continue
        if d1["keep"]:
            kept_items.append((c, d1, p2.get(cid, {}), p3.get(cid, {}), p4.get(cid, {})))
        else:
            dropped_items.append((c, d1))

    # Merge by (canonical_merge_key, protein_sig)
    groups = defaultdict(list)
    for row in kept_items:
        c = row[0]
        cname = clean_canonical_name(c["clean_title"])
        mkey = canonical_merge_key(cname)
        psig = protein_sig(cname)
        groups[(mkey, psig)].append((cname, row))

    tier_rank = {"core_indian": 3, "regional_indian": 2, "everyday_india": 1, "non_indian": 0}
    curated_ready = []
    curated_needs_fetch = []

    for (mkey, psig), entries in groups.items():
        # Pick best metadata leader (highest cluster_size, highest p_keep)
        entries.sort(key=lambda e: (e[1][0]["cluster_size"], e[1][1]["p_keep"], e[1][0]["quality_score"]), reverse=True)
        leader_name, (leader_c, leader_d1, leader_d2, leader_d3, leader_d4) = entries[0]

        # Pick best recipe representative (prefer usable quantified + servings + high quality_score)
        rep_sorted = sorted(
            entries,
            key=lambda e: (
                int(is_usable_quantified(e[1][0]) and bool(e[1][0].get("servings"))),
                int(is_usable_quantified(e[1][0])),
                e[1][0]["quality_score"],
                e[1][0]["cluster_size"],
            ),
            reverse=True,
        )
        best_c = rep_sorted[0][1][0]

        total_size = sum(e[1][0]["cluster_size"] for e in entries)
        all_sources = sorted({s for e in entries for s in e[1][0].get("sources", [])})

        seen_aliases = {leader_name.lower()}
        aliases = []
        for cname, (c, _, _, _, _) in entries:
            for cand in [cname, c["clean_title"], *c.get("aliases", [])]:
                a = str(cand or "").strip()
                al = a.lower()
                if not a or al in seen_aliases:
                    continue
                seen_aliases.add(al)
                aliases.append(a)
                if len(aliases) >= 20:
                    break
            if len(aliases) >= 20:
                break

        backups = []
        seen_ids = {best_c["rep_id"]}
        for _, (c, _, _, _, _) in rep_sorted:
            if c["rep_id"] not in seen_ids and is_usable_quantified(c):
                seen_ids.add(c["rep_id"])
                backups.append({
                    "id": c["rep_id"],
                    "site": c["rep_site"],
                    "name": c["rep_name"],
                    "servings": c["servings"],
                    "quality_score": c["quality_score"],
                })
            for b in c.get("backups", []):
                if b["id"] not in seen_ids:
                    seen_ids.add(b["id"])
                    backups.append(b)
        backups.sort(key=lambda b: b.get("quality_score", 0), reverse=True)

        dish = {
            "canonical_key": mkey,
            "canonical_name": leader_name,
            "indian_tier": leader_d1["indian_tier"],
            "p_keep": leader_d1["p_keep"],
            "dish_category": leader_d2.get("label", "other"),
            "category_conf": leader_d2.get("conf", 0.0),
            "cooking_method": leader_d3.get("label", "simmered_curry"),
            "method_conf": leader_d3.get("conf", 0.0),
            "cuisine_region": leader_d4.get("label", "pan_indian"),
            "region_conf": leader_d4.get("conf", 0.0),
            "cluster_size": total_size,
            "merged_stage1_clusters": len(entries),
            "rep_id": best_c["rep_id"],
            "rep_source": best_c["rep_source"],
            "rep_site": best_c["rep_site"],
            "rep_url": best_c["rep_url"],
            "rep_name": best_c["rep_name"],
            "servings": best_c["servings"],
            "step_count": best_c["step_count"],
            "ingredient_count": best_c["ingredient_count"],
            "qty_ratio": best_c["qty_ratio"],
            "has_gram_ml": best_c["has_gram_ml"],
            "quality_score": best_c["quality_score"],
            "ingredients": best_c["ingredients"],
            "aliases": aliases,
            "backups": backups[:3],
            "sources": all_sources,
        }

        if is_usable_quantified(best_c):
            curated_ready.append(dish)
        else:
            curated_needs_fetch.append(dish)

    sort_key = lambda d: (tier_rank.get(d["indian_tier"], 0), d["cluster_size"], d["p_keep"], d["quality_score"])
    curated_ready.sort(key=sort_key, reverse=True)
    curated_needs_fetch.sort(key=sort_key, reverse=True)

    with gzip.open(OUT_CURATED_GZ, "wt", encoding="utf-8") as f:
        for d in curated_ready:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")

    with gzip.open(OUT_NEEDS_FETCH_GZ, "wt", encoding="utf-8") as f:
        for d in curated_needs_fetch:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")

    step = max(1, len(dropped_items) // 250)
    with open(OUT_DROPPED_SAMPLE, "w", encoding="utf-8") as f:
        for c, d1 in dropped_items[::step][:250]:
            f.write(json.dumps({
                "clean_title": c["clean_title"],
                "rep_site": c["rep_site"],
                "cluster_size": c["cluster_size"],
                "p_keep": d1["p_keep"],
                "probs": d1["probs"],
            }, ensure_ascii=False) + "\n")

    summary = {
        "stage2_candidates": len(candidates),
        "kept_stage1_clusters": len(kept_items),
        "dropped_stage1_clusters": len(dropped_items),
        "final_ready_curated_dishes": len(curated_ready),
        "final_ready_with_servings": sum(1 for d in curated_ready if d["servings"] and d["servings"] > 0),
        "final_ready_multi_cluster": sum(1 for d in curated_ready if d["cluster_size"] >= 2),
        "final_needs_web_fetch": len(curated_needs_fetch),
        "tier_counts": dict(Counter(d["indian_tier"] for d in curated_ready)),
        "category_counts": dict(Counter(d["dish_category"] for d in curated_ready).most_common()),
        "cooking_method_counts": dict(Counter(d["cooking_method"] for d in curated_ready).most_common()),
        "cuisine_region_counts": dict(Counter(d["cuisine_region"] for d in curated_ready).most_common()),
        "top_rep_sites": dict(Counter(d["rep_site"] for d in curated_ready).most_common(20)),
        "top_30_dishes": [
            {
                "name": d["canonical_name"],
                "tier": d["indian_tier"],
                "cat": d["dish_category"],
                "method": d["cooking_method"],
                "region": d["cuisine_region"],
                "size": d["cluster_size"],
                "site": d["rep_site"],
                "servings": d["servings"],
            }
            for d in curated_ready[:30]
        ],
        "finalize_sec": round(time.time() - t0, 1),
    }

    with open(OUT_SUMMARY, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)

    print("\n=== STAGE 2 + 3 FINAL CURATION SUMMARY ===", flush=True)
    print(json.dumps({k: v for k, v in summary.items() if k != "top_30_dishes"}, indent=2), flush=True)
    print("\nTop 30 curated dishes:", flush=True)
    for d in summary["top_30_dishes"]:
        print(
            f"  [{d['size']:4d}] {d['name']} | {d['tier']} | {d['cat']} | {d['method']} | {d['region']} | {d['site']} (serv={d['servings']})",
            flush=True,
        )


def main():
    t0 = time.time()
    all_clusters = [json.loads(l) for l in open(IN_CLUSTERS, "r", encoding="utf-8")]
    candidates = select_candidates(all_clusters)
    print(
        f"[Stage 2] Selected {len(candidates):,} candidates from {len(all_clusters):,} Stage 1 clusters",
        flush=True,
    )

    backbone, letter_rows, tok = get_model_and_tok()

    # Pass 1: Keep / Drop + Indian Tier across all candidates
    p1 = run_prefix_cached_pass("Pass1_Keep", candidates, PASS1_SYSTEM, PASS1_LABELS, CKPT_PASS1, backbone, letter_rows, tok)
    kept_candidates = [c for c in candidates if p1.get(c["cluster_id"], {}).get("keep")]
    print(
        f"[Stage 2] Pass 1 done: {len(kept_candidates):,} / {len(candidates):,} kept ({len(kept_candidates)*100/len(candidates):.1f}%)",
        flush=True,
    )

    # Pass 2: Dish Category (kept only)
    p2 = run_prefix_cached_pass("Pass2_Category", kept_candidates, PASS2_SYSTEM, PASS2_LABELS, CKPT_PASS2, backbone, letter_rows, tok)

    # Pass 3: Cooking Method (kept only)
    p3 = run_prefix_cached_pass("Pass3_Method", kept_candidates, PASS3_SYSTEM, PASS3_LABELS, CKPT_PASS3, backbone, letter_rows, tok)

    # Pass 4: Cuisine Region (kept only)
    p4 = run_prefix_cached_pass("Pass4_Region", kept_candidates, PASS4_SYSTEM, PASS4_LABELS, CKPT_PASS4, backbone, letter_rows, tok)

    finalize(candidates, p1, p2, p3, p4)
    print(f"[Stage 2] ALL PASSES COMPLETE in {(time.time()-t0)/60:.1f} min!", flush=True)


if __name__ == "__main__":
    main()
