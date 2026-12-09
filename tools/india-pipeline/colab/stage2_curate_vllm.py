import gzip
import json
import os
import re
import time
from collections import Counter, defaultdict
from typing import Literal

import torch
from pydantic import BaseModel, Field

WORK_DIR = "/content/work"
IN_CLUSTERS = f"{WORK_DIR}/stage1_clusters.jsonl"
CHECKPOINT_PATH = f"{WORK_DIR}/stage2_checkpoint.jsonl"
OUT_CURATED_GZ = f"{WORK_DIR}/curated_india_recipes.jsonl.gz"
OUT_DROPPED_SAMPLE = f"{WORK_DIR}/curated_dropped_sample.jsonl"
OUT_SUMMARY = f"{WORK_DIR}/curated_summary.json"

BATCH_SIZE = 2000
LOW_PRIORITY_SITES = {"thehappyfoodie", "3a2m_indian", "foodcom", "allrecipes"}


class CurationDecision(BaseModel):
    keep: bool
    indian_tier: Literal["core_indian", "regional_indian", "everyday_india", "non_indian"]
    canonical_name: str = Field(max_length=100)
    canonical_key: str = Field(max_length=100)
    dish_category: Literal[
        "curry",
        "dal",
        "sabzi",
        "rice",
        "flatbread",
        "breakfast",
        "snack",
        "sweet",
        "chutney_pickle",
        "raita_salad",
        "soup_rasam",
        "beverage",
        "egg_meat_seafood",
        "baking_dessert",
        "condiment_spice",
        "other",
    ]
    cuisine_region: Literal[
        "pan_indian",
        "north_indian",
        "south_indian",
        "maharashtrian",
        "gujarati",
        "bengali",
        "punjabi",
        "rajasthani",
        "kerala",
        "tamil",
        "andhra_telangana",
        "karnataka",
        "goan_konkani",
        "kashmiri",
        "hyderabadi",
        "eastern_northeast",
        "indo_chinese",
        "international_in_india",
        "non_indian",
    ]
    cooking_method: Literal[
        "simmered_curry",
        "dry_sauteed",
        "steamed",
        "boiled",
        "griddle_tawa",
        "shallow_fried",
        "deep_fried",
        "baked_roasted",
        "raw_mixed",
        "blended_drink",
        "fermented_other",
    ]
    recipe_complete: bool
    reason: str = Field(max_length=80)


SYSTEM_PROMPT = """You are an expert Indian culinary nutrition curator building a clean, deduplicated Indian food & recipe database for a calorie tracker app in India.

Given a candidate recipe cluster (title, source site, servings, aliases, and sample ingredients), output a strict JSON decision:

1. keep (boolean):
   - TRUE if it is a real, distinct single dish that belongs in an Indian calorie tracker:
     * core_indian: Classic pan-Indian dishes (Dal Tadka, Paneer Butter Masala, Chole, Rajma, Roti, Paratha, Biryani, Idli, Dosa, Sambar, Poha, Upma, Khichdi, Samosa, Gulab Jamun, Masala Chai, etc.)
     * regional_indian: Authentic regional Indian dishes from any Indian state (Maharashtrian, Gujarati, Bengali, Kerala, Tamil, Andhra/Telangana, Karnataka, Goan/Konkani, Rajasthani, Punjabi, Kashmiri, Hyderabadi, Bihari, Odia, Assamese/NE, Sindhi, Parsi, etc.)
     * everyday_india: Popular Indo-Chinese, Indian street food, and everyday foods commonly eaten in Indian homes/cafes (Veg Manchurian, Chilli Paneer, Hakka Noodles, Pav Bhaji, Vada Pav, Masala Maggi, Bread Omelette, Veg Sandwich, Cold Coffee, Oats Porridge, Fruit Chaat, Sprouts Salad, Momos, etc.)
   - FALSE if:
     * non_indian: Western, European, East Asian, Mexican, or foreign recipes not commonly tracked as Indian food (e.g., Caesar Dressing, Chocolate Monkey Bread, Jalapeno Popper Cheese Ball, Beef Bourguignon, Enchiladas, Shepherd's Pie, Pumpkin Pie, Clam Chowder, Guacamole, Tiramisu, Cranberry Sauce, Crockpot Pulled Pork).
     * Multi-dish meal combos or menus (e.g., "Vegetable Biryani With Spiced Lassi", "Kids Lunch Box Menu", "Festival Thali").
     * Non-recipes, blog tips, or severely garbled/broken entries.

2. canonical_name: Clean, concise, standard English/Romanized Indian dish name with NO SEO fluff (strip "Easy", "Quick", "Best", "Restaurant Style", "How to Make", "Recipe", blog names, parenthetical translations unless disambiguating). Keep meaningful variants (e.g., "Rava Dosa", "Jain Pav Bhaji", "Eggless Banana Cake", "Baked Samosa").

3. canonical_key: Lowercase alphanumeric normalized form of the core dish name (e.g. "paneer butter masala", "aloo gobi", "masala dosa", "poha sheera"). Use the most standard Indian name so regional synonyms converge when appropriate.

4. dish_category, cuisine_region, cooking_method: Pick the single best enum value. Be accurate about deep_fried vs shallow_fried vs simmered_curry vs griddle_tawa since this informs oil retention during calorie calculation.

5. recipe_complete: TRUE if the ingredient list looks like a real usable recipe with main ingredients present; FALSE if ingredients are empty, truncated garbage, or missing the main dish components.

Return ONLY valid JSON matching the schema."""


def select_model():
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA GPU required for Stage 2 vLLM curation.")
    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    gpu_name = torch.cuda.get_device_name(0)
    print(f"[Stage 2] GPU: {gpu_name}, VRAM: {vram_gb:.1f} GB")
    override = os.environ.get("CURATE_MODEL")
    if override:
        quant = "awq_marlin" if "awq" in override.lower() else None
        return override, quant
    if vram_gb >= 38:
        return "Qwen/Qwen2.5-32B-Instruct-AWQ", "awq_marlin"
    elif vram_gb >= 20:
        return "Qwen/Qwen2.5-14B-Instruct-AWQ", "awq_marlin"
    else:
        return "Qwen/Qwen2.5-7B-Instruct-AWQ", "awq_marlin"


def is_stage2_candidate(c: dict) -> bool:
    # Always evaluate any multi-recipe cluster (popularity >= 2)
    if c["cluster_size"] >= 2:
        return True
    # For singletons, require at least usable quantified ingredients (since we compute nutrition from ingredients)
    # and drop low-priority western/unquantified sources
    if c["rep_site"] in LOW_PRIORITY_SITES:
        return False
    if not c.get("is_latin", True):
        return False
    if c["ingredient_count"] >= 2 and c["qty_ratio"] >= 0.4:
        return True
    return False


def build_user_message(c: dict) -> str:
    ings = c.get("ingredients", [])[:12]
    ing_str = "; ".join(x[:65] for x in ings) if ings else "(none)"
    aliases = c.get("aliases", [])[:4]
    alias_str = ", ".join(aliases) if aliases else "none"
    serv = c.get("servings")
    return (
        f"Title: {c['clean_title']}\n"
        f"RawTitle: {c['rep_name'][:110]}\n"
        f"Site: {c['rep_site']} | ClusterSize: {c['cluster_size']} | Servings: {serv} | QtyRatio: {c['qty_ratio']}\n"
        f"Aliases: {alias_str}\n"
        f"Ingredients ({c['ingredient_count']}): {ing_str}"
    )


CONFLICT_GROUPS = {
    "chicken": ["chicken", "murgh", "murg", "kodi", "kozhi"],
    "mutton": ["mutton", "lamb", "goat", "keema", "kheema", "gosht", "nihari"],
    "fish": ["fish", "machli", "machher", "macher", "meen", "salmon", "pomfret", "rohu", "hilsa", "ilish", "sardine", "mackerel", "surmai", "seer", "bhetki", "katla", "netholi"],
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
CONFLICT_PATTERNS = {
    g: re.compile(r"\b(?:" + "|".join(re.escape(w) for w in ws) + r")\b", re.IGNORECASE)
    for g, ws in CONFLICT_GROUPS.items()
}


def protein_sig(text: str) -> str:
    found = sorted(g for g, p in CONFLICT_PATTERNS.items() if p.search(text))
    return "+".join(found)


def norm_canonical_key(s: str) -> str:
    s = re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()
    return s


def finalize_and_merge(candidates: list[dict], decisions: dict[int, dict]):
    t0 = time.time()
    kept_raw = []
    dropped = []
    tier_counts = Counter()
    cat_counts = Counter()
    region_counts = Counter()
    method_counts = Counter()
    parse_errors = 0

    for c in candidates:
        cid = c["cluster_id"]
        dec = decisions.get(cid)
        if not dec:
            parse_errors += 1
            continue
        tier_counts[dec["indian_tier"]] += 1
        if dec["keep"] and dec["indian_tier"] != "non_indian" and dec["recipe_complete"]:
            kept_raw.append((c, dec))
        else:
            dropped.append((c, dec))

    # Post-LLM canonical merge by (canonical_key, protein_sig)
    merged_groups = defaultdict(list)
    for c, dec in kept_raw:
        ck = norm_canonical_key(dec["canonical_key"] or dec["canonical_name"])
        if not ck:
            ck = norm_canonical_key(c["clean_title"])
        psig = protein_sig(dec["canonical_name"])
        merged_groups[(ck, psig)].append((c, dec))

    tier_rank = {"core_indian": 3, "regional_indian": 2, "everyday_india": 1, "non_indian": 0}
    final_dishes = []

    for (ck, psig), items in merged_groups.items():
        # Pick best canonical recipe representative across merged clusters:
        # Must prefer quantified + servings + high quality_score
        def rep_rank(pair):
            c, dec = pair
            has_usable = int(c["is_latin"] and c["ingredient_count"] >= 2 and c["qty_ratio"] >= 0.4)
            has_serv = int(bool(c.get("servings") and c["servings"] > 0))
            return (has_usable, has_serv, c["quality_score"], c["cluster_size"])

        items.sort(key=rep_rank, reverse=True)
        best_c, best_dec = items[0]

        # Pick best canonical_name & metadata from highest-cluster-size / highest-tier decision
        meta_items = sorted(items, key=lambda p: (tier_rank.get(p[1]["indian_tier"], 0), p[0]["cluster_size"]), reverse=True)
        meta_dec = meta_items[0][1]

        total_cluster_size = sum(c["cluster_size"] for c, _ in items)
        all_sources = sorted({s for c, _ in items for s in c.get("sources", [])})

        # Merge aliases cleanly
        canon_name = meta_dec["canonical_name"].strip()
        seen_aliases = {canon_name.lower()}
        merged_aliases = []
        for c, dec in meta_items:
            for candidate_alias in [dec["canonical_name"], c["clean_title"], *c.get("aliases", [])]:
                a = str(candidate_alias or "").strip()
                al = a.lower()
                if not a or al in seen_aliases:
                    continue
                seen_aliases.add(al)
                merged_aliases.append(a)
                if len(merged_aliases) >= 20:
                    break
            if len(merged_aliases) >= 20:
                break

        # Merge backup recipe IDs
        backups = []
        seen_ids = {best_c["rep_id"]}
        for c, _ in items:
            if c["rep_id"] not in seen_ids and c["ingredient_count"] >= 2 and c["qty_ratio"] >= 0.4:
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
            "canonical_key": ck,
            "canonical_name": canon_name,
            "indian_tier": meta_dec["indian_tier"],
            "dish_category": meta_dec["dish_category"],
            "cuisine_region": meta_dec["cuisine_region"],
            "cooking_method": meta_dec["cooking_method"],
            "cluster_size": total_cluster_size,
            "merged_stage1_clusters": len(items),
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
            "aliases": merged_aliases,
            "backups": backups[:3],
            "sources": all_sources,
        }
        final_dishes.append(dish)
        cat_counts[dish["dish_category"]] += 1
        region_counts[dish["cuisine_region"]] += 1
        method_counts[dish["cooking_method"]] += 1

    # Sort final curated dishes by popularity & tier
    final_dishes.sort(
        key=lambda d: (tier_rank.get(d["indian_tier"], 0), d["cluster_size"], d["quality_score"]),
        reverse=True,
    )

    with gzip.open(OUT_CURATED_GZ, "wt", encoding="utf-8") as f:
        for d in final_dishes:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")

    # Save a sample of 200 dropped items for inspection
    step = max(1, len(dropped) // 200)
    with open(OUT_DROPPED_SAMPLE, "w", encoding="utf-8") as f:
        for c, dec in dropped[::step][:200]:
            f.write(json.dumps({
                "clean_title": c["clean_title"],
                "rep_site": c["rep_site"],
                "cluster_size": c["cluster_size"],
                "decision": dec,
            }, ensure_ascii=False) + "\n")

    usable_qty_serv = sum(
        1 for d in final_dishes
        if d["ingredient_count"] >= 2 and d["qty_ratio"] >= 0.4 and d["servings"] and d["servings"] > 0
    )
    usable_qty = sum(
        1 for d in final_dishes
        if d["ingredient_count"] >= 2 and d["qty_ratio"] >= 0.4
    )
    final_tier_counts = Counter(d["indian_tier"] for d in final_dishes)
    site_counts = Counter(d["rep_site"] for d in final_dishes)

    summary = {
        "stage2_candidates": len(candidates),
        "parse_errors": parse_errors,
        "kept_before_canonical_merge": len(kept_raw),
        "dropped_count": len(dropped),
        "final_curated_dishes": len(final_dishes),
        "final_with_qty_and_servings": usable_qty_serv,
        "final_with_qty": usable_qty,
        "stage2_tier_counts": dict(tier_counts),
        "final_tier_counts": dict(final_tier_counts),
        "dish_category_counts": dict(cat_counts.most_common()),
        "cuisine_region_counts": dict(region_counts.most_common()),
        "cooking_method_counts": dict(method_counts.most_common()),
        "top_rep_sites": dict(site_counts.most_common(20)),
        "top_30_dishes": [
            {
                "canonical_name": d["canonical_name"],
                "tier": d["indian_tier"],
                "region": d["cuisine_region"],
                "category": d["dish_category"],
                "method": d["cooking_method"],
                "cluster_size": d["cluster_size"],
                "site": d["rep_site"],
                "servings": d["servings"],
                "aliases": d["aliases"][:4],
            }
            for d in final_dishes[:30]
        ],
        "finalize_sec": round(time.time() - t0, 1),
    }

    with open(OUT_SUMMARY, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)

    print("\n=== STAGE 2 + 3 FINAL CURATION SUMMARY ===")
    print(json.dumps({k: v for k, v in summary.items() if k != "top_30_dishes"}, indent=2))
    print("\nTop 30 curated Indian dishes:")
    for d in summary["top_30_dishes"]:
        print(
            f"  [{d['cluster_size']:4d}] {d['canonical_name']} ({d['tier']}, {d['region']}, {d['category']}, {d['method']}, site={d['site']}, serv={d['servings']})"
        )


def main():
    t0 = time.time()
    all_clusters = []
    with open(IN_CLUSTERS, "r", encoding="utf-8") as f:
        for line in f:
            all_clusters.append(json.loads(line))

    candidates = [c for c in all_clusters if is_stage2_candidate(c)]
    print(f"[Stage 2] Loaded {len(all_clusters):,} Stage 1 clusters -> {len(candidates):,} Stage 2 candidates")

    # Load existing checkpoint if present
    decisions = {}
    if os.path.exists(CHECKPOINT_PATH):
        with open(CHECKPOINT_PATH, "r", encoding="utf-8") as f:
            for line in f:
                row = json.loads(line)
                decisions[row["cluster_id"]] = row["decision"]
        print(f"[Stage 2] Resumed {len(decisions):,} cached decisions from checkpoint.")

    remaining = [c for c in candidates if c["cluster_id"] not in decisions]
    print(f"[Stage 2] Remaining to classify: {len(remaining):,}")

    if remaining:
        from vllm import LLM, SamplingParams
        import vllm.sampling_params as sp_mod

        model_name, quant = select_model()
        print(f"[Stage 2] Initializing vLLM with model={model_name}, quantization={quant} ...")
        llm_kwargs = dict(
            model=model_name,
            dtype="half",
            max_model_len=1536,
            gpu_memory_utilization=0.92,
            enable_prefix_caching=True,
            max_num_seqs=256,
            disable_log_stats=True,
        )
        if quant:
            llm_kwargs["quantization"] = quant

        llm = LLM(**llm_kwargs)
        tokenizer = llm.get_tokenizer()

        json_schema = CurationDecision.model_json_schema()
        if hasattr(sp_mod, "StructuredOutputsParams"):
            sampling_params = SamplingParams(
                temperature=0.0,
                max_tokens=220,
                structured_outputs=sp_mod.StructuredOutputsParams(json=json_schema),
            )
        elif hasattr(sp_mod, "GuidedDecodingParams"):
            sampling_params = SamplingParams(
                temperature=0.0,
                max_tokens=220,
                guided_decoding=sp_mod.GuidedDecodingParams(json=json_schema),
            )
        else:
            sampling_params = SamplingParams(temperature=0.0, max_tokens=220)

        t_inf = time.time()
        done_now = 0
        with open(CHECKPOINT_PATH, "a", encoding="utf-8") as ckpt_f:
            for start in range(0, len(remaining), BATCH_SIZE):
                batch = remaining[start : start + BATCH_SIZE]
                prompts = [
                    tokenizer.apply_chat_template(
                        [
                            {"role": "system", "content": SYSTEM_PROMPT},
                            {"role": "user", "content": build_user_message(c)},
                        ],
                        tokenize=False,
                        add_generation_prompt=True,
                    )
                    for c in batch
                ]

                outputs = llm.generate(prompts, sampling_params, use_tqdm=False)
                batch_ok = 0
                for c, out in zip(batch, outputs):
                    txt = out.outputs[0].text.strip()
                    try:
                        parsed = CurationDecision.model_validate_json(txt).model_dump()
                        decisions[c["cluster_id"]] = parsed
                        ckpt_f.write(
                            json.dumps({"cluster_id": c["cluster_id"], "decision": parsed}, ensure_ascii=False) + "\n"
                        )
                        batch_ok += 1
                    except Exception:
                        # Retry-safe fallback parse if minor json trailing text
                        m = re.search(r"\{.*\}", txt, re.DOTALL)
                        if m:
                            try:
                                parsed = CurationDecision.model_validate_json(m.group(0)).model_dump()
                                decisions[c["cluster_id"]] = parsed
                                ckpt_f.write(
                                    json.dumps({"cluster_id": c["cluster_id"], "decision": parsed}, ensure_ascii=False) + "\n"
                                )
                                batch_ok += 1
                            except Exception:
                                pass
                ckpt_f.flush()
                done_now += len(batch)
                elapsed = time.time() - t_inf
                rate = done_now / max(elapsed, 0.1)
                eta_min = (len(remaining) - done_now) / max(rate, 0.1) / 60.0
                print(
                    f"[Stage 2] Progress: {len(decisions):,}/{len(candidates):,} "
                    f"(batch ok {batch_ok}/{len(batch)}) | {rate:.1f} items/s | ETA: {eta_min:.1f} min",
                    flush=True,
                )

    finalize_and_merge(candidates, decisions)
    print(f"[Stage 2] Total elapsed: {(time.time() - t0)/60:.1f} min")


if __name__ == "__main__":
    main()
