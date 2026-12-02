import argparse, gzip, hashlib, json, os, re, time
from collections import Counter, defaultdict
from typing import Literal
import torch
from pydantic import BaseModel, Field
from shared_variants import extract_variant_sig, check_nutrition_readiness

CFG = json.load(open("/content/curate_config.json"))
WORK_DIR = CFG["WORK_DIR"]
IN_CLUSTERS = CFG["STAGE1_CLUSTERS_PATH"]
MODEL_ID = CFG["STAGE2_MODEL"]
CANDIDATE_MODE = CFG["CANDIDATE_MODE"]
CHUNK_SIZE = CFG.get("VLLM_CHUNK_SIZE", 1000)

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


class CurationDecision(BaseModel):
    keep: bool
    indian_tier: Literal["core_indian", "regional_indian", "everyday_india", "non_indian"]
    canonical_name: str = Field(max_length=90)
    canonical_key: str = Field(max_length=90)
    dish_category: Literal[
        "curry", "dal", "sabzi", "rice", "flatbread", "breakfast", "snack",
        "sweet", "chutney_pickle", "raita_salad", "soup_rasam", "beverage", "other",
    ]
    cuisine_region: Literal[
        "pan_indian", "north_indian", "south_indian", "maharashtrian", "gujarati",
        "bengali_eastern", "rajasthani", "kerala_tamil", "andhra_karnataka",
        "goan_kashmiri_hyderabadi", "indo_chinese", "everyday_international", "non_indian",
    ]
    cooking_method: Literal[
        "simmered_curry", "dry_sauteed", "steamed", "boiled", "griddle_tawa",
        "shallow_fried", "deep_fried", "baked_roasted", "raw_or_blended", "unknown",
    ]
    recipe_complete: bool


SYSTEM_PROMPT = """You are an expert Indian culinary nutrition curator building a clean, deduplicated Indian food database for a calorie tracker app in India.

Evaluate the candidate recipe and output STRICT JSON matching the schema:

1. keep (boolean):
   - TRUE ONLY for real, recognizable single dishes worth tracking in an Indian calorie app:
     * core_indian: Classic pan-Indian dishes (Dal Tadka, Paneer Butter Masala, Chole, Rajma, Palak Paneer, Biryani, Roti, Paratha, Idli, Masala Dosa, Sambar, Poha, Upma, Samosa, Gulab Jamun, Jalebi, Masala Chai).
     * regional_indian: Authentic regional dishes from any Indian state (Vatha Kulambu, Avial, Puran Poli, Patolya, Undhiyu, Litti Chokha, Dal Baati, Bisi Bele Bath, Akki Roti, Pesarattu, Kothimbir Vadi, Rogan Josh, Ilish Jhol, Unnakaya, Dakor Na Gota, Kosambari, Thoran, Pachadi).
     * everyday_india: Popular Indo-Chinese, Indian street food, and everyday foods commonly eaten in India (Veg Manchurian, Chilli Paneer, Hakka Noodles, Pav Bhaji, Vada Pav, Masala Maggi, Bread Omelette, Veg Sandwich, Cold Coffee, Oats Porridge, Fruit Chaat, Momos).
   - FALSE (DROP) for:
     * non_indian: Western/foreign dishes not commonly tracked in India (Irish Soda Bread, Caesar Dressing, Kale Chips, Everything Bagels, Enchiladas, Tiramisu, Beef Bourguignon, Somen, Sushi, Creme Brulee, Chocolate Cake Pops).
     * Bizarre/gimmicky one-off blog inventions (e.g. "Kachumber with Vanilla Syrup", "Carrot Juice Chicken", "Hawaiian Sevai Kachumber").
     * Multi-dish meal combos or thalis (e.g. "Vegetable Biryani With Spiced Lassi", "Kids Lunch Box Menu"). Note: classic paired dishes like Chole Bhature, Rajma Chawal, Dal Baati, Pav Bhaji, Vada Pav ARE single dishes (keep=true).
     * Non-recipes, household tips, or broken/incomplete ingredient lists.

2. canonical_name: Clean, standard English/Romanized Indian dish name with ZERO SEO fluff, blog taglines, or redundant parentheticals.
   - Fix messy titles: "Paneer (Palak Paneer)" -> "Palak Paneer"; "Pea Paneer" -> "Matar Paneer"; "Gatte Ki Sabzi Recipe (Rajasthani Gatte Ki Sabji)" -> "Gatte Ki Sabzi"; "Thoran Cabbage, Kerala Special side dish..." -> "Cabbage Thoran".
   - Preserve ALL nutritionally meaningful variants: NEVER collapse "Ragi Dosa" or "Rava Dosa" into generic "Dosa", and NEVER drop "Baked", "Air Fryer", "Jain", "Eggless", "Oats", "Quinoa", etc.

3. canonical_key: Lowercase ASCII normalized base name including the variant qualifier (e.g. "ragi dosa", "rava dosa", "palak paneer", "matar paneer", "baked samosa").

4. dish_category: Pick accurately (Rajma Masala -> dal, Dum Aloo -> curry, Chana Dal Pakora -> snack, Paneer Bhurji -> sabzi, Samosa -> snack).

5. cooking_method: Be VERY accurate and conservative — this informs oil retention during calorie calculation!
   - Use "deep_fried" ONLY when the dish/ingredients clearly indicate deep frying (samosa, pakora, vada, puri, bhatura, jalebi, gulab jamun, kachori, bonda, murukku, "oil for deep frying").
   - Use "griddle_tawa" for roti, chapati, paratha, dosa, uttapam, cheela, thepla, bhakri, pesarattu.
   - Use "simmered_curry" for curries, dals, sambar, rasam, biryani, pulao, khichdi, kheer, payasam, soup.
   - Use "dry_sauteed" for sabzi, poriyal, thoran, poha, upma, bhurji, fried rice, noodles, halwa.
   - Use "shallow_fried" for tikki, cutlet, fish fry, omelette, tawa fry.
   - Use "steamed" for idli, dhokla, modak, momos, puttu, patolya, idiyappam.
   - Use "baked_roasted" for tandoori chicken, paneer tikka, naan, oven/air-fryer baked dishes, cakes.
   - Use "raw_or_blended" for raita, salad, kosambari, kachumber, raw chutney, lassi, smoothie, juice, pickle.
   - Use "unknown" whenever the title, cook time, and ingredients do NOT clearly establish the cooking method — DO NOT guess!

6. cuisine_region: Match the true Indian state/region (e.g. Patolya -> maharashtrian, Vatha Kulambu -> kerala_tamil, Jalebi -> north_indian or pan_indian, Gatte Ki Sabzi -> rajasthani, Undhiyu -> gujarati).

Output ONLY a single raw JSON object (no markdown fences) with these exact keys and allowed values:
{
  "keep": true/false,
  "indian_tier": "core_indian"|"regional_indian"|"everyday_india"|"non_indian",
  "canonical_name": "Clean Dish Name",
  "canonical_key": "lowercase normalized key",
  "dish_category": "curry"|"dal"|"sabzi"|"rice"|"flatbread"|"breakfast"|"snack"|"sweet"|"chutney_pickle"|"raita_salad"|"soup_rasam"|"beverage"|"other",
  "cuisine_region": "pan_indian"|"north_indian"|"south_indian"|"maharashtrian"|"gujarati"|"bengali_eastern"|"rajasthani"|"kerala_tamil"|"andhra_karnataka"|"goan_kashmiri_hyderabadi"|"indo_chinese"|"everyday_international"|"non_indian",
  "cooking_method": "simmered_curry"|"dry_sauteed"|"steamed"|"boiled"|"griddle_tawa"|"shallow_fried"|"deep_fried"|"baked_roasted"|"raw_or_blended"|"unknown",
  "recipe_complete": true/false
}"""


def compute_run_paths():
    s1_hash = hashlib.sha256(open(IN_CLUSTERS, "rb").read(65536) + str(os.path.getsize(IN_CLUSTERS)).encode()).hexdigest()[:8] if os.path.exists(IN_CLUSTERS) else "nostage1"
    p_hash = hashlib.sha256((SYSTEM_PROMPT + json.dumps(CurationDecision.model_json_schema(), sort_keys=True)).encode()).hexdigest()[:8]
    m_slug = re.sub(r"[^a-zA-Z0-9._-]+", "_", MODEL_ID)
    tag = f"{m_slug}__{CANDIDATE_MODE}__s1-{s1_hash}__p-{p_hash}"
    return {
        "tag": tag,
        "checkpoint": f"{WORK_DIR}/stage2_ckpt__{tag}.jsonl",
        "unresolved": f"{WORK_DIR}/stage2_unresolved__{tag}.jsonl",
        "ready_gz": f"{WORK_DIR}/curated_ready__{tag}.jsonl.gz",
        "enrichment_gz": f"{WORK_DIR}/curated_needs_enrichment__{tag}.jsonl.gz",
        "dropped_sample": f"{WORK_DIR}/curated_dropped_sample__{tag}.jsonl",
        "summary": f"{WORK_DIR}/curated_summary__{tag}.json",
    }


def select_candidates(all_clusters):
    selected, excluded = [], []
    exclude_reasons = Counter()
    for c in all_clusters:
        if c["cluster_size"] >= 2:
            selected.append(c)
            continue
        if CANDIDATE_MODE == "multi_only":
            excluded.append(c); exclude_reasons["singleton_in_multi_only"] += 1
            continue
        if not c.get("is_latin", True):
            excluded.append(c); exclude_reasons["non_latin_singleton"] += 1
            continue
        is_ready, gaps = check_nutrition_readiness(c)
        if CANDIDATE_MODE == "all_nutrition_ready":
            if is_ready:
                selected.append(c)
            else:
                excluded.append(c); exclude_reasons["singleton_not_nutrition_ready"] += 1
            continue
        site = c["rep_site"]
        if site in CORE_INDIAN_SITES:
            if is_ready:
                selected.append(c)
            else:
                excluded.append(c); exclude_reasons["core_site_singleton_not_ready"] += 1
        elif CANDIDATE_MODE == "multi_plus_indian_singles" and site in EXTRA_INDIAN_SITES:
            if is_ready and c["ingredient_count"] >= 3:
                selected.append(c)
            else:
                excluded.append(c); exclude_reasons["extra_site_singleton_not_ready"] += 1
        else:
            excluded.append(c); exclude_reasons["other_site_singleton"] += 1
    return selected, excluded, dict(exclude_reasons)


def build_user_msg(c):
    ings = "; ".join(x[:65] for x in c.get("ingredients", [])[:14]) or "(none)"
    aliases = ", ".join(c.get("aliases", [])[:4]) or "none"
    prep_t = c.get("prep_time_mins")
    cook_t = c.get("cook_time_mins")
    timing = f"Prep={prep_t}m, Cook={cook_t}m, Steps={c.get('step_count', 0)}"
    return (
        f"Title: {c['clean_title']}\n"
        f"RawTitle: {c['rep_name'][:110]}\n"
        f"Site: {c['rep_site']} | ClusterSize: {c['cluster_size']} | Servings: {c.get('servings')} ({c.get('servings_raw', '')})\n"
        f"CookingEvidence: {timing} | DietHint: {c.get('diet_hint') or 'none'} | CaloricQtyRatio: {c.get('caloric_qty_ratio')}\n"
        f"Aliases: {aliases}\n"
        f"Ingredients ({c.get('ingredient_count', 0)}): {ings}"
    )


def build_prompt(tokenizer, user_msg):
    msgs = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": user_msg},
    ]
    mid_low = MODEL_ID.lower()
    effort = CFG.get("REASONING_EFFORT", "high")
    if "inkling" in mid_low:
        try:
            return tokenizer.apply_chat_template(
                msgs, tokenize=False, add_generation_prompt=True, reasoning_effort=effort
            )
        except TypeError:
            return tokenizer.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
    # Qwen3 / Qwen3.5 / Qwen3.8: respect REASONING_EFFORT (high/medium/low -> enable_thinking=True; none -> False)
    want_think = str(effort).lower() not in ("none", "off", "0", "false")
    try:
        return tokenizer.apply_chat_template(
            msgs, tokenize=False, add_generation_prompt=True, enable_thinking=want_think
        )
    except TypeError:
        return tokenizer.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)


def init_llm():
    from vllm import LLM, SamplingParams
    import vllm.sampling_params as sp_mod

    cc = torch.cuda.get_device_capability(0)
    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    mid_low = MODEL_ID.lower()
    effort = str(CFG.get("REASONING_EFFORT", "high")).lower()
    want_reasoning = effort not in ("none", "off", "0", "false")
    needs_remote_code = ("sarvam" in mid_low) or ("inkling" in mid_low)
    llm_kwargs = dict(
        model=MODEL_ID,
        max_model_len=3072 if want_reasoning else (1536 if vram_gb < 20 else 2048),
        gpu_memory_utilization=0.90,
        enable_prefix_caching=True,
        max_num_seqs=64 if vram_gb < 20 else 192,
        trust_remote_code=needs_remote_code,
        disable_log_stats=True,
    )
    if "inkling" in mid_low and CFG.get("USE_DSPARK", True):
        llm_kwargs["speculative_config"] = {
            "method": "dspark",
            "num_speculative_tokens": 7,
            "draft_sample_method": "probabilistic",
        }
    # Let vLLM auto-detect quantization (modelopt FP8, compressed-tensors INT4, AWQ) from config.json!
    if "awq" in mid_low:
        llm_kwargs["dtype"] = "half"
    else:
        llm_kwargs["dtype"] = "bfloat16" if cc >= (8, 0) else "half"

    print(f"[Stage 2] Loading vLLM (reasoning_effort={effort}): {llm_kwargs}", flush=True)
    llm = LLM(**llm_kwargs)
    tokenizer = llm.get_tokenizer()

    # IMPORTANT: When reasoning is enabled, do NOT apply token-0 JSON grammar masking in offline LLM.generate()
    # because forcing '{' at token 0 breaks <think> / <|content_thought|> reasoning blocks!
    if want_reasoning:
        sp = SamplingParams(temperature=0.0, max_tokens=1536)
    else:
        schema = CurationDecision.model_json_schema()
        if hasattr(sp_mod, "StructuredOutputsParams"):
            sp = SamplingParams(
                temperature=0.0, max_tokens=260,
                structured_outputs=sp_mod.StructuredOutputsParams(json=schema),
            )
        elif hasattr(sp_mod, "GuidedDecodingParams"):
            sp = SamplingParams(
                temperature=0.0, max_tokens=260,
                guided_decoding=sp_mod.GuidedDecodingParams(json=schema),
            )
        else:
            sp = SamplingParams(temperature=0.0, max_tokens=260)
    return llm, tokenizer, sp


def parse_json_out(txt):
    txt = txt.strip()
    # Strip <think>...</think> or Inkling thought segments if any reasoning-capable checkpoint emitted them
    txt = re.sub(r"<think>.*?</think>", "", txt, flags=re.DOTALL).strip()
    if "<|content_text|>" in txt:
        txt = txt.split("<|content_text|>")[-1].strip()
    try:
        return CurationDecision.model_validate_json(txt).model_dump()
    except Exception:
        m = re.search(r"\{.*\}", txt, re.DOTALL)
        if m:
            return CurationDecision.model_validate_json(m.group(0)).model_dump()
        raise


def run_validation(llm, tokenizer, sp):
    tests = [
        ("KEEP", "palak paneer", "simmered_curry", {"clean_title": "Paneer (Palak Paneer)", "rep_name": "Palak Paneer Recipe", "rep_site": "indianhealthyrecipes", "cluster_size": 84, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 10, "cook_time_mins": 25, "ingredient_count": 10, "aliases": ["Palak Paneer"], "ingredients": ["250g paneer", "2 cups spinach", "1 onion", "2 tomatoes", "2 tbsp cream"]}),
        ("KEEP", "ragi dosa", "griddle_tawa", {"clean_title": "Ragi Dosa", "rep_name": "Instant Ragi Dosa", "rep_site": "vegrecipesofindia", "cluster_size": 24, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 8, "cook_time_mins": 15, "ingredient_count": 8, "aliases": ["Finger Millet Dosa"], "ingredients": ["1 cup ragi flour", "1/2 cup rice flour", "1/4 cup curd", "1 tbsp oil"]}),
        ("KEEP", "rava dosa", "griddle_tawa", {"clean_title": "Rava Dosa", "rep_name": "Crispy Rava Dosa", "rep_site": "hebbarskitchen", "cluster_size": 45, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 9, "cook_time_mins": 20, "ingredient_count": 9, "aliases": ["Semolina Dosa"], "ingredients": ["1/2 cup rava", "1/2 cup rice flour", "1/4 cup maida", "2 tbsp oil"]}),
        ("KEEP", "samosa", "deep_fried", {"clean_title": "Samosa", "rep_name": "Punjabi Samosa Recipe", "rep_site": "whiskaffair", "cluster_size": 96, "servings": 8, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 12, "cook_time_mins": 30, "ingredient_count": 10, "aliases": ["Potato Samosa"], "ingredients": ["2 cups maida", "4 boiled potatoes", "1/2 cup peas", "oil for deep frying"]}),
        ("KEEP", "baked samosa", "baked_roasted", {"clean_title": "Baked Samosa", "rep_name": "Baked Whole Wheat Samosa", "rep_site": "archanaskitchen", "cluster_size": 8, "servings": 6, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 10, "cook_time_mins": 35, "ingredient_count": 9, "aliases": [], "ingredients": ["2 cups whole wheat flour", "3 boiled potatoes", "2 tbsp oil"]}),
        ("KEEP", "rajma masala", "simmered_curry", {"clean_title": "Rajma masala", "rep_name": "Rajma Masala", "rep_site": "cookpad", "cluster_size": 55, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 9, "cook_time_mins": 40, "ingredient_count": 9, "aliases": ["Rajma"], "ingredients": ["1 cup kidney beans", "2 onions", "3 tomatoes", "2 tbsp ghee"]}),
        ("KEEP", "vatha kulambu", "simmered_curry", {"clean_title": "Vatha Kulambu", "rep_name": "Vatha Kulambu", "rep_site": "vegrecipesofindia", "cluster_size": 5, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 10, "cook_time_mins": 25, "ingredient_count": 10, "aliases": [], "ingredients": ["1 lemon sized tamarind", "2 tbsp sundakkai vathal", "15 shallots", "3 tbsp sesame oil"]}),
        ("KEEP", "patolya", "steamed", {"clean_title": "Patolya- For Ganesh Chaturthi from Maharashtra and Konkan", "rep_name": "Patolya", "rep_site": "cookpad", "cluster_size": 1, "servings": 6, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 8, "cook_time_mins": 20, "ingredient_count": 6, "aliases": [], "ingredients": ["1 cup rice flour", "1 cup grated coconut", "1/2 cup jaggery", "turmeric leaves"]}),
        ("KEEP", "gatte ki sabzi", "simmered_curry", {"clean_title": "Gatte Ki Sabzi Recipe (Rajasthani Gatte Ki Sabji)", "rep_name": "Gatte Ki Sabzi", "rep_site": "TarlaDalal_Dataset", "cluster_size": 1, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 11, "cook_time_mins": 30, "ingredient_count": 10, "aliases": [], "ingredients": ["1 cup besan", "1 cup curd", "2 tbsp ghee", "ajwain"]}),
        ("KEEP", "urulaikkizhangu vendhaya kari", "dry_sauteed", {"clean_title": "Urulaikkizhangu Vendhaya Kari", "rep_name": "Urulaikkizhangu Vendhaya Kari", "rep_site": "clearcals", "cluster_size": 1, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 7, "cook_time_mins": 20, "ingredient_count": 8, "aliases": [], "ingredients": ["300g potato", "1 tsp fenugreek seeds", "2 tbsp sesame oil", "1 tbsp sambar powder"]}),
        ("KEEP", "matar paneer", "simmered_curry", {"clean_title": "Pea Paneer", "rep_name": "Pea Paneer", "rep_site": "hebbarskitchen", "cluster_size": 3, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 8, "cook_time_mins": 25, "ingredient_count": 9, "aliases": [], "ingredients": ["200g paneer", "1 cup green peas", "2 onions", "2 tomatoes"]}),
        ("KEEP", "chana dal pakora", "deep_fried", {"clean_title": "Chana Dal Pakora (Lentil Fritters)", "rep_name": "Chana Dal Pakora", "rep_site": "vegrecipesofindia", "cluster_size": 1, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 8, "cook_time_mins": 20, "ingredient_count": 8, "aliases": [], "ingredients": ["1 cup chana dal", "1 onion", "green chillies", "oil for deep frying"]}),
        ("KEEP", "ambiguous_method_test", "unknown", {"clean_title": "Spiced Chicken Bites", "rep_name": "Indian Spiced Chicken Bites", "rep_site": "cookpad", "cluster_size": 2, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 0, "cook_time_mins": None, "ingredient_count": 5, "aliases": [], "ingredients": ["500g chicken breast", "1 tsp garam masala", "1 tsp turmeric", "1 tsp chilli powder", "1 tsp salt"]}),
        ("KEEP", "veg manchurian", "dry_sauteed", {"clean_title": "Veg Manchurian Dry", "rep_name": "Veg Manchurian Dry", "rep_site": "TarlaDalal_Dataset", "cluster_size": 12, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 12, "cook_time_mins": 25, "ingredient_count": 12, "aliases": [], "ingredients": ["2 cups cabbage", "1/2 cup carrot", "4 tbsp cornflour", "2 tbsp soy sauce", "oil for frying"]}),
        ("DROP", "", "", {"clean_title": "Irish Soda Bread", "rep_name": "Irish Soda Bread", "rep_site": "cookingwithsapana", "cluster_size": 7, "servings": 8, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 6, "cook_time_mins": 40, "ingredient_count": 5, "aliases": [], "ingredients": ["3 cups flour", "1.5 cups buttermilk", "1 tsp baking soda"]}),
        ("DROP", "", "", {"clean_title": "Kachumber with Vanilla Syrup", "rep_name": "Kachumber with Vanilla Syrup", "rep_site": "timesofindia", "cluster_size": 1, "servings": 2, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 3, "cook_time_mins": 0, "ingredient_count": 4, "aliases": [], "ingredients": ["1 cucumber", "1 tomato", "2 tbsp vanilla syrup"]}),
        ("DROP", "", "", {"clean_title": "Carrot Juice Chicken", "rep_name": "Carrot Juice Chicken", "rep_site": "timesofindia", "cluster_size": 1, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 5, "cook_time_mins": 30, "ingredient_count": 5, "aliases": [], "ingredients": ["500g chicken", "2 cups carrot juice"]}),
        ("DROP", "", "", {"clean_title": "Vegetable Biryani With Spiced Lassi", "rep_name": "Vegetable Biryani With Spiced Lassi", "rep_site": "archanaskitchen", "cluster_size": 1, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 12, "cook_time_mins": 45, "ingredient_count": 14, "aliases": [], "ingredients": ["1 cup basmati rice", "mixed vegetables", "2 cups yogurt for lassi"]}),
        ("DROP", "", "", {"clean_title": "Caesar dressing light", "rep_name": "Caesar dressing light", "rep_site": "plattershare", "cluster_size": 2, "servings": 4, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 3, "cook_time_mins": 0, "ingredient_count": 6, "aliases": [], "ingredients": ["1/2 cup mayo", "parmesan", "anchovy paste", "worcestershire sauce"]}),
        ("DROP", "", "", {"clean_title": "Tiramisu", "rep_name": "Classic Tiramisu", "rep_site": "timesofindia", "cluster_size": 4, "servings": 6, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0, "step_count": 7, "cook_time_mins": 0, "ingredient_count": 6, "aliases": [], "ingredients": ["ladyfingers", "250g mascarpone", "espresso", "cocoa powder"]}),
    ]
    prompts = [build_prompt(tokenizer, build_user_msg(t)) for _, _, _, t in tests]
    t0 = time.time()
    outs = llm.generate(prompts, sp, use_tqdm=False)
    dt = time.time() - t0
    print(f"\n=== 20-CASE VALIDATION ({MODEL_ID}, {dt:.1f}s = {len(tests)/max(dt,0.1):.1f} items/s) ===")
    keep_ok = 0
    for (exp_act, _, _, t), o in zip(tests, outs):
        try:
            d = parse_json_out(o.outputs[0].text)
            act = "KEEP" if (d["keep"] and d["indian_tier"] != "non_indian" and d["recipe_complete"]) else "DROP"
            mark = "OK  " if act == exp_act else "MISS"
            if act == exp_act:
                keep_ok += 1
            print(
                f"  {mark} {act} | {t['clean_title'][:32]:32s} -> {d['canonical_name'][:24]:24s} "
                f"| {d['indian_tier']:15s} | {d['dish_category']:10s} | {d['cooking_method']:14s} | {d['cuisine_region']}"
            )
        except Exception as e:
            print(f"  ERR       | {t['clean_title'][:32]:32s} -> PARSE FAIL: {e}")

    # Unit self-tests for Stage 3 variant protection & nutrition readiness gate
    assert extract_variant_sig("Ragi Dosa") != extract_variant_sig("Rava Dosa"), "Variant guard failed!"
    assert extract_variant_sig("Dosa (Ragi)") != extract_variant_sig("Dosa (Rava)"), "Parenthetical variant guard failed!"
    assert extract_variant_sig("Baked Samosa") != extract_variant_sig("Samosa"), "Prep variant guard failed!"
    ok_missing_serv, gaps = check_nutrition_readiness({"is_latin": True, "servings": None, "ingredient_count": 8, "qty_ratio": 1.0, "caloric_qty_ratio": 1.0})
    assert not ok_missing_serv and "missing_or_invalid_servings" in gaps, "Missing servings gate failed!"
    print(f"\nKeep/Drop score: {keep_ok}/{len(tests)} ({keep_ok*100/len(tests):.1f}%) | Variant-guard & nutrition-readiness self-tests: PASSED")


def norm_key(s):
    return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()


def finalize(all_clusters, candidates, excluded, exclude_reasons, decisions, unresolved_rows, paths):
    t0 = time.time()
    kept_raw, dropped = [], []
    for c in candidates:
        dec = decisions.get(c["cluster_id"])
        if not dec:
            continue
        if dec["keep"] and dec["indian_tier"] != "non_indian" and dec["recipe_complete"]:
            kept_raw.append((c, dec))
        else:
            dropped.append((c, dec))

    # Stage 3 Variant-Protected Merge: carry FULL variant_sig (protein + grain + form + flavor + prep)
    # from BOTH the original recipe AND the LLM canonical name!
    merged_groups = defaultdict(list)
    for c, dec in kept_raw:
        ck = norm_key(dec["canonical_key"] or dec["canonical_name"] or c["clean_title"])
        vsig = c.get("variant_sig") or extract_variant_sig(c["rep_name"])
        llm_vsig = extract_variant_sig(dec["canonical_name"])
        # Preserve original variant_sig so even if LLM returns generic canonical_key="dosa"
        # for both Ragi Dosa and Rava Dosa, they stay strictly separate!
        merged_groups[(ck, vsig, llm_vsig)].append((c, dec))

    tier_rank = {"core_indian": 3, "regional_indian": 2, "everyday_india": 1, "non_indian": 0}
    curated_ready, curated_needs_enrichment = [], []
    kept_ready_clusters = 0
    kept_enrich_clusters = 0
    enrichment_gap_counts = Counter()

    for (ck, vsig, _), items in merged_groups.items():
        rep_items = sorted(
            items,
            key=lambda p: (
                int(check_nutrition_readiness(p[0])[0]),
                p[0]["quality_score"],
                p[0].get("caloric_qty_ratio", p[0]["qty_ratio"]),
                p[0]["cluster_size"],
            ),
            reverse=True,
        )
        best_c = rep_items[0][0]
        is_ready, readiness_gaps = check_nutrition_readiness(best_c)

        meta_items = sorted(items, key=lambda p: (p[0]["cluster_size"], tier_rank.get(p[1]["indian_tier"], 0), p[0]["quality_score"]), reverse=True)
        meta_dec = meta_items[0][1]
        canon_name = meta_dec["canonical_name"].strip()

        seen_aliases = {canon_name.lower()}
        aliases = []
        for c, dec in meta_items:
            for a in [dec["canonical_name"], c["clean_title"], *c.get("aliases", [])]:
                a = str(a or "").strip()
                if a and a.lower() not in seen_aliases:
                    seen_aliases.add(a.lower())
                    aliases.append(a)
                    if len(aliases) >= 20:
                        break
            if len(aliases) >= 20:
                break

        backups, seen_ids = [], {best_c["rep_id"]}
        for c, _ in rep_items:
            if c["rep_id"] not in seen_ids and check_nutrition_readiness(c)[0]:
                seen_ids.add(c["rep_id"])
                backups.append({"id": c["rep_id"], "site": c["rep_site"], "name": c["rep_name"], "servings": c["servings"], "quality_score": c["quality_score"]})
            for b in c.get("backups", []):
                if b["id"] not in seen_ids:
                    seen_ids.add(b["id"])
                    backups.append(b)
        backups.sort(key=lambda b: b.get("quality_score", 0), reverse=True)

        dish = {
            "canonical_key": ck,
            "variant_sig": vsig,
            "canonical_name": canon_name,
            "indian_tier": meta_dec["indian_tier"],
            "dish_category": meta_dec["dish_category"],
            "cuisine_region": meta_dec["cuisine_region"],
            "cooking_method": meta_dec["cooking_method"],
            "cluster_size": sum(c["cluster_size"] for c, _ in items),
            "merged_stage1_clusters": len(items),
            "nutrition_ready": is_ready,
            "readiness_gaps": readiness_gaps,
            "rep_id": best_c["rep_id"],
            "rep_source": best_c["rep_source"],
            "rep_site": best_c["rep_site"],
            "rep_url": best_c["rep_url"],
            "rep_name": best_c["rep_name"],
            "servings": best_c["servings"],
            "prep_time_mins": best_c.get("prep_time_mins"),
            "cook_time_mins": best_c.get("cook_time_mins"),
            "step_count": best_c["step_count"],
            "ingredient_count": best_c["ingredient_count"],
            "qty_ratio": best_c["qty_ratio"],
            "caloric_qty_ratio": best_c.get("caloric_qty_ratio", best_c["qty_ratio"]),
            "has_gram_ml": best_c["has_gram_ml"],
            "quality_score": best_c["quality_score"],
            "ingredients": best_c["ingredients"],
            "aliases": aliases,
            "backups": backups[:3],
            "sources": sorted({s for c, _ in items for s in c.get("sources", [])}),
        }
        if is_ready:
            curated_ready.append(dish)
            kept_ready_clusters += len(items)
        else:
            curated_needs_enrichment.append(dish)
            kept_enrich_clusters += len(items)
            for g in readiness_gaps:
                enrichment_gap_counts[g] += 1

    sort_key = lambda d: (tier_rank.get(d["indian_tier"], 0), d["cluster_size"], d["quality_score"])
    curated_ready.sort(key=sort_key, reverse=True)
    curated_needs_enrichment.sort(key=sort_key, reverse=True)

    with gzip.open(paths["ready_gz"], "wt", encoding="utf-8") as f:
        for d in curated_ready:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")
    with gzip.open(paths["enrichment_gz"], "wt", encoding="utf-8") as f:
        for d in curated_needs_enrichment:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")

    step = max(1, len(dropped) // 250)
    with open(paths["dropped_sample"], "w", encoding="utf-8") as f:
        for c, dec in dropped[::step][:250]:
            f.write(json.dumps({"clean_title": c["clean_title"], "rep_site": c["rep_site"], "cluster_size": c["cluster_size"], "decision": dec}, ensure_ascii=False) + "\n")

    accounted = len(excluded) + kept_ready_clusters + kept_enrich_clusters + len(dropped) + len(unresolved_rows)
    summary = {
        "run_tag": paths["tag"],
        "model_id": MODEL_ID,
        "embedder_id": CFG["STAGE1_EMBEDDER"],
        "reranker_id": CFG["STAGE1_RERANKER"],
        "candidate_mode": CANDIDATE_MODE,
        "accounting": {
            "total_stage1_clusters": len(all_clusters),
            "excluded_before_llm": len(excluded),
            "sent_to_llm": len(candidates),
            "kept_ready_clusters": kept_ready_clusters,
            "kept_needs_enrichment_clusters": kept_enrich_clusters,
            "dropped_by_llm": len(dropped),
            "unresolved_parse_errors": len(unresolved_rows),
            "total_accounted": accounted,
            "accounting_exact_match": accounted == len(all_clusters),
            "exclude_reasons": exclude_reasons,
        },
        "final_ready_curated_dishes": len(curated_ready),
        "final_ready_multi_cluster": sum(1 for d in curated_ready if d["cluster_size"] >= 2),
        "final_needs_enrichment_dishes": len(curated_needs_enrichment),
        "enrichment_gap_counts": dict(enrichment_gap_counts),
        "tier_counts": dict(Counter(d["indian_tier"] for d in curated_ready)),
        "category_counts": dict(Counter(d["dish_category"] for d in curated_ready).most_common()),
        "cooking_method_counts": dict(Counter(d["cooking_method"] for d in curated_ready).most_common()),
        "cuisine_region_counts": dict(Counter(d["cuisine_region"] for d in curated_ready).most_common()),
        "top_rep_sites": dict(Counter(d["rep_site"] for d in curated_ready).most_common(15)),
        "outputs": paths,
        "finalize_sec": round(time.time() - t0, 1),
    }
    json.dump(summary, open(paths["summary"], "w"), indent=2)
    print("\n=== FINAL CURATION SUMMARY (100% ACCOUNTED) ===")
    print(json.dumps(summary, indent=2))
    print("\nTop 25 nutrition-ready curated dishes:")
    for d in curated_ready[:25]:
        print(f"  [{d['cluster_size']:4d}] {d['canonical_name']:28s} | {d['indian_tier']:15s} | {d['dish_category']:10s} | {d['cooking_method']:14s} | {d['cuisine_region']:18s} | serv={d['servings']} | {d['rep_site']}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--validate-only", action="store_true")
    args = parser.parse_args()

    llm, tokenizer, sp = init_llm()
    if args.validate_only:
        run_validation(llm, tokenizer, sp)
        return

    paths = compute_run_paths()
    all_clusters = [json.loads(l) for l in open(IN_CLUSTERS, encoding="utf-8")]
    candidates, excluded, exclude_reasons = select_candidates(all_clusters)
    print(
        f"[Stage 2] RunTag={paths['tag']}\n"
        f"[Stage 2] Total Stage 1 clusters={len(all_clusters):,} | Selected={len(candidates):,} | Excluded={len(excluded):,} {exclude_reasons}",
        flush=True,
    )

    decisions = {}
    if os.path.exists(paths["checkpoint"]):
        with open(paths["checkpoint"], encoding="utf-8") as f:
            for line in f:
                row = json.loads(line)
                decisions[row["cluster_id"]] = row["decision"]
        print(f"[Stage 2] Resumed {len(decisions):,} cached decisions from versioned checkpoint.", flush=True)

    unresolved_ids = set()
    unresolved_rows = []
    if os.path.exists(paths["unresolved"]):
        with open(paths["unresolved"], encoding="utf-8") as f:
            for line in f:
                row = json.loads(line)
                unresolved_ids.add(row["cluster_id"])
                unresolved_rows.append(row)

    remaining = [c for c in candidates if c["cluster_id"] not in decisions and c["cluster_id"] not in unresolved_ids]
    print(f"[Stage 2] Remaining to classify: {len(remaining):,}", flush=True)

    t0 = time.time()
    done_now = 0
    with open(paths["checkpoint"], "a", encoding="utf-8") as ckpt_f, open(paths["unresolved"], "a", encoding="utf-8") as err_f:
        for start in range(0, len(remaining), CHUNK_SIZE):
            batch = remaining[start:start + CHUNK_SIZE]
            prompts = [build_prompt(tokenizer, build_user_msg(c)) for c in batch]
            outputs = llm.generate(prompts, sp, use_tqdm=False)
            ok = 0
            for c, out in zip(batch, outputs):
                raw_txt = out.outputs[0].text
                try:
                    parsed = parse_json_out(raw_txt)
                    decisions[c["cluster_id"]] = parsed
                    ckpt_f.write(json.dumps({"cluster_id": c["cluster_id"], "decision": parsed}, ensure_ascii=False) + "\n")
                    ok += 1
                except Exception as e:
                    err_row = {"cluster_id": c["cluster_id"], "clean_title": c["clean_title"], "error": str(e)[:180], "raw_output": raw_txt[:400]}
                    unresolved_rows.append(err_row)
                    err_f.write(json.dumps(err_row, ensure_ascii=False) + "\n")
            ckpt_f.flush()
            err_f.flush()
            done_now += len(batch)
            elapsed = time.time() - t0
            rate = done_now / max(elapsed, 0.1)
            eta = (len(remaining) - done_now) / max(rate, 0.1) / 60.0
            print(
                f"[Stage 2] {len(decisions)+len(unresolved_rows):,}/{len(candidates):,} (chunk ok {ok}/{len(batch)}, unresolved total {len(unresolved_rows)}) "
                f"| {rate:.1f} items/s | elapsed {elapsed/60:.1f}m | ETA {eta:.1f}m",
                flush=True,
            )

    finalize(all_clusters, candidates, excluded, exclude_reasons, decisions, unresolved_rows, paths)


if __name__ == "__main__":
    main()