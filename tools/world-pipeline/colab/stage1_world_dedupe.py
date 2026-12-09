#!/usr/bin/env python3
"""
Stage 1A — Semantic Deduplication of Global RecipeDB (118,160 recipes across 75 cuisines)
Target hardware: Google Colab T4 (16 GB VRAM)

Pipeline:
  1. Load enriched `world_raw.jsonl.gz` (from `src/exportRawWorld.mjs`).
  2. Encode dish identity + core ingredients with `Qwen/Qwen3-Embedding-0.6B` (FP16 on T4).
  3. Per-cuisine GPU cosine similarity search (top-K neighbors >= 0.84).
  4. Apply hard variant-signature guards (primary protein, dietary claims, dish form)
     so distinct culinary variants NEVER merge.
  5. Cross-encoder rerank candidate pairs with `Qwen/Qwen3-Reranker-0.6B`
     (2-row [no, yes] lm_head stripping, FP16, threshold p_yes >= 0.78).
  6. Diameter-guarded Union-Find clustering; pick highest `quality_score` representative
     per cluster and preserve alternate dish names as `aliases`.
  7. Write `world_stage1_clusters.jsonl.gz` + `stage1_dedupe_summary.json`.
"""

import argparse
import gc
import gzip
import json
import math
import os
import re
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from tqdm.auto import tqdm
from transformers import AutoModel, AutoModelForCausalLM, AutoTokenizer

EMBED_MODEL = "Qwen/Qwen3-Embedding-0.6B"
RERANK_MODEL = "Qwen/Qwen3-Reranker-0.6B"

# Variant-signature extractors — two recipes with conflicting signatures NEVER merge.
PROTEIN_PATTERNS = [
    ("chicken", re.compile(r"\b(chicken|poultry|hen)\b", re.I)),
    ("turkey", re.compile(r"\b(turkey)\b", re.I)),
    ("beef", re.compile(r"\b(beef|steak|brisket|veal|sirloin|ribeye|chuck roast|ground chuck)\b", re.I)),
    ("pork", re.compile(r"\b(pork|bacon|ham|prosciutto|pancetta|sausage|chorizo|carnitas)\b", re.I)),
    ("lamb", re.compile(r"\b(lamb|mutton|goat|keema)\b", re.I)),
    ("fish", re.compile(r"\b(salmon|tuna|cod|tilapia|halibut|trout|mackerel|sardine|anchovy|snapper|mahi|catfish|haddock|fish)\b", re.I)),
    ("shellfish", re.compile(r"\b(shrimp|prawn|crab|lobster|scallop|clam|mussel|oyster|squid|calamari|octopus)\b", re.I)),
    ("tofu", re.compile(r"\b(tofu|tempeh|seitan)\b", re.I)),
    ("paneer", re.compile(r"\b(paneer|halloumi)\b", re.I)),
    ("duck", re.compile(r"\b(duck|goose)\b", re.I)),
]

DIETARY_PATTERNS = [
    ("vegan", re.compile(r"\b(vegan|plant[- ]based)\b", re.I)),
    ("vegetarian", re.compile(r"\b(vegetarian|veggie|meatless)\b", re.I)),
    ("gluten_free", re.compile(r"\b(gluten[- ]free|gf)\b", re.I)),
    ("dairy_free", re.compile(r"\b(dairy[- ]free|non[- ]dairy)\b", re.I)),
    ("keto", re.compile(r"\b(keto|low[- ]carb)\b", re.I)),
    ("sugar_free", re.compile(r"\b(sugar[- ]free|no[- ]sugar)\b", re.I)),
    ("eggless", re.compile(r"\b(eggless|egg[- ]free)\b", re.I)),
    ("low_fat", re.compile(r"\b(low[- ]fat|fat[- ]free|light|skinny)\b", re.I)),
]

FORM_PATTERNS = [
    ("soup", re.compile(r"\b(soup|broth|bisque|chowder|pho|ramen|consomme|gazpacho)\b", re.I)),
    ("salad", re.compile(r"\b(salad|slaw|coleslaw|tabbouleh|fattoush)\b", re.I)),
    ("drink", re.compile(r"\b(smoothie|shake|latte|tea|coffee|cocktail|martini|margarita|lemonade|juice|punch|lassi|chai|cider)\b", re.I)),
    ("sauce", re.compile(r"\b(sauce|salsa|chutney|dip|dressing|marinade|gravy|pesto|vinaigrette|glaze|relish)\b", re.I)),
    ("deep_fried", re.compile(r"\b(deep[- ]fried|fried|tempura|pakora|fritter|samosa|beignet|churro|donut|doughnut)\b", re.I)),
    ("grilled", re.compile(r"\b(grilled|bbq|barbecue|tandoori|tikka|kebab|kabob|satay|yakitori)\b", re.I)),
    ("baked", re.compile(r"\b(baked|roasted|casserole|gratin|pie|tart|cake|muffin|brownie|cookie|bread|loaf|scone|biscuit)\b", re.I)),
]

QTY_STRIP_RE = re.compile(
    r"^[\s\d/.,-]+(?:cups?|tbsp|tablespoons?|tsp|teaspoons?|oz|ounces?|lbs?|pounds?|g|grams?|kg|ml|l|liters?|cans?|jars?|pkgs?|packages?|cloves?|slices?|pieces?|medium|large|small|fresh|chopped|diced|minced|sliced|ground|dried|whole|raw|cooked|optional|\([^)]*\))*\s*",
    re.I,
)


def strip_ingredient_name(line: str) -> str:
    s = re.sub(r"\([^)]*\)", " ", line)
    s = QTY_STRIP_RE.sub("", s).strip(" ,;-")
    s = re.sub(r",.*$", "", s).strip()
    return s[:48]


def extract_signature(rec: dict) -> tuple:
    title = rec.get("canonical_name", "")
    ing_text = " ".join(rec.get("ingredients", [])[:10])
    # Primary proteins from title first, fallback to ingredient list
    title_proteins = tuple(sorted(name for name, pat in PROTEIN_PATTERNS if pat.search(title)))
    if not title_proteins:
        ing_proteins = tuple(sorted(name for name, pat in PROTEIN_PATTERNS if pat.search(ing_text)))
        # Keep up to 2 dominant proteins to avoid minor garnishes like anchovy/bacon bits breaking everything
        proteins = ing_proteins[:2]
    else:
        proteins = title_proteins
    dietary = tuple(sorted(name for name, pat in DIETARY_PATTERNS if pat.search(title)))
    forms = tuple(sorted(name for name, pat in FORM_PATTERNS if pat.search(title)))
    return (proteins, dietary, forms)


def signatures_compatible(sig_a: tuple, sig_b: tuple) -> bool:
    prot_a, diet_a, form_a = sig_a
    prot_b, diet_b, form_b = sig_b
    # Never merge differing dietary claims (e.g. vegan vs regular)
    if diet_a != diet_b:
        return False
    # Never merge different primary proteins
    if prot_a != prot_b:
        return False
    # Never merge conflicting dish forms (e.g. soup vs salad, fried vs grilled)
    if form_a and form_b and not (set(form_a) & set(form_b)):
        return False
    return True


def format_embed_text(rec: dict) -> str:
    title = rec.get("canonical_name", "")
    cuisine = rec.get("cuisine", "")
    ings = [strip_ingredient_name(x) for x in rec.get("ingredients", [])[:8]]
    ings = [x for x in ings if x]
    return f"Cuisine: {cuisine} | Dish: {title} | Ingredients: {', '.join(ings)}"


def format_rerank_doc(rec: dict) -> str:
    title = rec.get("canonical_name", "")
    cuisine = rec.get("cuisine", "")
    serv = rec.get("effective_servings")
    ings = ", ".join(rec.get("ingredients", [])[:10])
    return f"{title} ({cuisine}, servings={serv}) — {ings}"


def last_token_pool(last_hidden_states: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
    left_padding = (attention_mask[:, -1].sum() == attention_mask.shape[0])
    if left_padding:
        return last_hidden_states[:, -1]
    sequence_lengths = attention_mask.sum(dim=1) - 1
    batch_size = last_hidden_states.shape[0]
    return last_hidden_states[torch.arange(batch_size, device=last_hidden_states.device), sequence_lengths]


@torch.inference_mode()
def compute_embeddings(records: list[dict], model_name: str, batch_size: int, device: str) -> np.ndarray:
    print(f"[1/4] Loading embedding model {model_name} on {device}...")
    tokenizer = AutoTokenizer.from_pretrained(model_name, padding_side="left")
    model = AutoModel.from_pretrained(
        model_name,
        torch_dtype=torch.float16 if device == "cuda" else torch.float32,
    ).to(device)
    model.eval()

    texts = [format_embed_text(r) for r in records]
    # Sort by length for faster padded batches, then unsort
    order = np.argsort([len(t) for t in texts])
    embeddings = None

    for step, start in enumerate(range(0, len(order), batch_size), 1):
        idxs = order[start : start + batch_size]
        batch_texts = [texts[i] for i in idxs]
        enc = tokenizer(
            batch_texts,
            padding=True,
            truncation=True,
            max_length=160,
            return_tensors="pt",
        ).to(device)
        out = model(**enc)
        pooled = last_token_pool(out.last_hidden_state, enc["attention_mask"])
        pooled = F.normalize(pooled.float(), p=2, dim=1).cpu().numpy().astype(np.float16)
        if embeddings is None:
            embeddings = np.empty((len(records), pooled.shape[1]), dtype=np.float16)
        embeddings[idxs] = pooled
        if step % 100 == 0 or start + batch_size >= len(order):
            print(f"  Embedded {min(start + batch_size, len(order)):,}/{len(order):,}", flush=True)

    del model, tokenizer
    gc.collect()
    if device == "cuda":
        torch.cuda.empty_cache()
    return embeddings


@torch.inference_mode()
def find_candidate_pairs(
    records: list[dict],
    embeddings: np.ndarray,
    signatures: list[tuple],
    min_cos: float,
    auto_cos: float,
    top_k: int,
    device: str,
) -> tuple[list[tuple[int, int, float]], list[tuple[int, int, float]]]:
    print(f"[2/4] Finding cuisine-grouped candidate pairs (min_cos={min_cos}, auto_cos={auto_cos})...")
    by_cuisine = defaultdict(list)
    for i, r in enumerate(records):
        by_cuisine[r.get("cuisine", "Other")].append(i)

    auto_pairs = []
    rerank_pairs = []
    seen = set()

    for cuisine, idxs in tqdm(sorted(by_cuisine.items(), key=lambda kv: -len(kv[1])), desc="Cuisine KNN"):
        n = len(idxs)
        if n < 2:
            continue
        k = min(top_k + 1, n)
        mat = torch.from_numpy(embeddings[idxs]).to(device=device, dtype=torch.float16)
        chunk = 1024
        for s in range(0, n, chunk):
            e = min(n, s + chunk)
            sims = torch.matmul(mat[s:e], mat.T)  # [chunk, n]
            vals, inds = torch.topk(sims, k=k, dim=1)
            vals_np = vals.float().cpu().numpy()
            inds_np = inds.cpu().numpy()
            for row_i in range(e - s):
                gi = idxs[s + row_i]
                for col_j in range(k):
                    sim = float(vals_np[row_i, col_j])
                    if sim < min_cos:
                        break
                    gj = idxs[int(inds_np[row_i, col_j])]
                    if gi == gj:
                        continue
                    a, b = (gi, gj) if gi < gj else (gj, gi)
                    if (a, b) in seen:
                        continue
                    if not signatures_compatible(signatures[a], signatures[b]):
                        continue
                    seen.add((a, b))
                    if sim >= auto_cos:
                        auto_pairs.append((a, b, sim))
                    else:
                        rerank_pairs.append((a, b, sim))
        del mat
        if device == "cuda":
            torch.cuda.empty_cache()

    print(f"Found {len(auto_pairs):,} auto-merge pairs and {len(rerank_pairs):,} pairs for cross-encoder reranking.")
    return auto_pairs, rerank_pairs


@torch.inference_mode()
def rerank_pairs_qwen(
    records: list[dict],
    pairs: list[tuple[int, int, float]],
    model_name: str,
    threshold: float,
    batch_size: int,
    device: str,
) -> list[tuple[int, int, float]]:
    if not pairs:
        return []
    print(f"[3/4] Loading cross-encoder reranker {model_name} on {device} for {len(pairs):,} pairs...")
    tokenizer = AutoTokenizer.from_pretrained(model_name, padding_side="left")
    model = AutoModelForCausalLM.from_pretrained(
        model_name,
        torch_dtype=torch.float16 if device == "cuda" else torch.float32,
    ).to(device)
    model.eval()

    token_false_id = tokenizer.convert_tokens_to_ids("no")
    token_true_id = tokenizer.convert_tokens_to_ids("yes")

    # Strip lm_head to just 2 rows [no, yes] for fast, low-VRAM scoring
    lm_weight = model.lm_head.weight.data[[token_false_id, token_true_id]].clone()
    new_head = torch.nn.Linear(lm_weight.shape[1], 2, bias=False, device=device, dtype=lm_weight.dtype)
    new_head.weight.data.copy_(lm_weight)
    model.lm_head = new_head
    del lm_weight
    if device == "cuda":
        torch.cuda.empty_cache()

    system_prompt = (
        "Judge whether Recipe A and Recipe B are duplicate recipes for the EXACT same dish "
        "(same core dish, main protein, dietary style, and preparation) where one can cleanly "
        "serve as an alias of the other. Answer only \"yes\" or \"no\"."
    )
    prefix = f"<|im_start|>system\n{system_prompt}<|im_end|>\n<|im_start|>user\n"
    suffix = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"

    docs = [format_rerank_doc(r) for r in records]
    prompts_all = [
        (
            i,
            f"{prefix}<Instruct>: Decide if these two recipes are duplicates of the exact same dish.\n"
            f"<Query>: {docs[a]}\n<Document>: {docs[b]}{suffix}",
        )
        for i, (a, b, _) in enumerate(pairs)
    ]
    # Sort by prompt length to minimize padding overhead (2-3x faster on T4!)
    prompts_all.sort(key=lambda t: len(t[1]))
    accepted = []

    t_rr = time.time()
    for step, start in enumerate(range(0, len(prompts_all), batch_size), 1):
        chunk = prompts_all[start : start + batch_size]
        prompts = [p for _, p in chunk]
        enc = tokenizer(
            prompts,
            padding=True,
            truncation=True,
            max_length=256,
            return_tensors="pt",
        ).to(device)
        logits = model(**enc).logits[:, -1, :].float()  # [B, 2] -> [no, yes]
        probs = F.softmax(logits, dim=-1)[:, 1].cpu().numpy()
        for (orig_idx, _), p_yes in zip(chunk, probs):
            if float(p_yes) >= threshold:
                a, b, _sim = pairs[orig_idx]
                accepted.append((a, b, float(p_yes)))
        if step % 100 == 0 or start + batch_size >= len(prompts_all):
            done = min(start + batch_size, len(prompts_all))
            el = max(0.1, time.time() - t_rr)
            rate = done / el
            eta = (len(prompts_all) - done) / max(1.0, rate)
            print(f"  Reranked {done:,}/{len(prompts_all):,} ({rate:.0f} pairs/s, ETA {eta/60:.1f}m, accepted={len(accepted):,})", flush=True)

    del model, tokenizer
    gc.collect()
    if device == "cuda":
        torch.cuda.empty_cache()
    print(f"Cross-encoder accepted {len(accepted):,} / {len(pairs):,} borderline pairs (threshold={threshold}).")
    return accepted


def cluster_and_select(
    records: list[dict],
    embeddings: np.ndarray,
    signatures: list[tuple],
    accepted_edges: list[tuple[int, int, float]],
    diameter_min_cos: float = 0.80,
) -> tuple[list[dict], dict]:
    print(f"[4/4] Clustering {len(records):,} recipes with {len(accepted_edges):,} verified duplicate edges...")
    n = len(records)
    parent = list(range(n))
    members = {i: [i] for i in range(n)}
    emb_f32 = embeddings.astype(np.float32)

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    # Sort strongest edges first so tight clusters form before weaker bridges
    accepted_edges.sort(key=lambda t: -t[2])
    merged_edges = 0
    blocked_diameter = 0

    for a, b, _score in accepted_edges:
        ra, rb = find(a), find(b)
        if ra == rb:
            continue
        # Ensure cluster root signatures remain compatible and diameter does not collapse
        if not signatures_compatible(signatures[ra], signatures[rb]):
            continue
        # Keep the higher quality_score root as cluster anchor
        if records[rb].get("quality_score", 0) > records[ra].get("quality_score", 0):
            ra, rb = rb, ra
        # True complete-linkage diameter check: EVERY pair across the merged cluster must have cos >= diameter_min_cos!
        existing_vecs = emb_f32[members[ra]]
        inc_vecs = emb_f32[members[rb]]
        if float(np.min(inc_vecs @ existing_vecs.T)) < diameter_min_cos:
            blocked_diameter += 1
            continue
        parent[rb] = ra
        members[ra].extend(members[rb])
        del members[rb]
        merged_edges += 1

    clusters_out = []
    cluster_sizes = []
    for root, mems in members.items():
        # Pick best representative by quality_score, tie-breaking by reviews then rep_id
        mems.sort(
            key=lambda i: (
                records[i].get("quality_score", 0),
                records[i].get("reviews", 0) or 0,
                1 if records[i].get("instructions") else 0,
                -i,
            ),
            reverse=True,
        )
        rep = dict(records[mems[0]])
        rep_norm = rep["canonical_name"].strip().lower()
        aliases = []
        seen_alias = {rep_norm}
        for idx in mems[1:]:
            nm = records[idx].get("canonical_name", "").strip()
            low = nm.lower()
            if nm and low not in seen_alias and len(aliases) < 8:
                seen_alias.add(low)
                aliases.append(nm)
        rep["aliases"] = aliases
        rep["cluster_size"] = len(mems)
        rep["merged_rep_ids"] = [records[i]["rep_id"] for i in mems[1:12]]
        clusters_out.append(rep)
        cluster_sizes.append(len(mems))

    summary = {
        "input_recipes": n,
        "output_clusters": len(clusters_out),
        "deduped_removed": n - len(clusters_out),
        "reduction_pct": round((1 - len(clusters_out) / max(1, n)) * 100, 2),
        "merged_edges": merged_edges,
        "blocked_diameter_edges": blocked_diameter,
        "max_cluster_size": max(cluster_sizes) if cluster_sizes else 0,
        "multi_member_clusters": sum(1 for s in cluster_sizes if s > 1),
    }
    return clusters_out, summary


def main():
    ap = argparse.ArgumentParser(description="Stage 1A HF Semantic Deduplication (Colab T4)")
    ap.add_argument("--input", required=True, help="Path to world_raw.jsonl.gz")
    ap.add_argument("--output", required=True, help="Path to world_stage1_clusters.jsonl.gz")
    ap.add_argument("--summary", default=None, help="Optional summary JSON path")
    ap.add_argument("--embed-model", default=EMBED_MODEL)
    ap.add_argument("--rerank-model", default=RERANK_MODEL)
    ap.add_argument("--embed-batch", type=int, default=128)
    ap.add_argument("--rerank-batch", type=int, default=64)
    ap.add_argument("--min-cos", type=float, default=0.84)
    ap.add_argument("--auto-cos", type=float, default=0.965)
    ap.add_argument("--rerank-threshold", type=float, default=0.78)
    ap.add_argument("--top-k", type=int, default=15)
    ap.add_argument("--limit", type=int, default=0, help="Optional limit for quick smoke test")
    args = ap.parse_args()

    t0 = time.time()
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"Device: {device}" + (f" ({torch.cuda.get_device_name(0)})" if device == "cuda" else ""))

    records = []
    opener = gzip.open if args.input.endswith(".gz") else open
    with opener(args.input, "rt", encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            records.append(json.loads(line))
            if args.limit and len(records) >= args.limit:
                break
    print(f"Loaded {len(records):,} recipes from {args.input}")

    # Step 0: Deterministic exact publisher-URL deduplication (merges identical Food.com/Allrecipes URLs first)
    url_groups = defaultdict(list)
    no_url = []
    for r in records:
        pub = str(r.get("publisher") or "")
        m_ar = re.search(r"allrecipes\.com/recipe/(\d+)", pub, re.I)
        m_fc = re.search(r"(?:food|geniuskitchen)\.com/recipe/[^?\s#]*?-(\d+)(?:[/?#]|$)", pub, re.I)
        uk = f"ar:{m_ar.group(1)}" if m_ar else (f"fc:{m_fc.group(1)}" if m_fc else None)
        if uk:
            url_groups[uk].append(r)
        else:
            no_url.append(r)
    deduped_records = list(no_url)
    exact_url_removed = 0
    for uk, grp in url_groups.items():
        grp.sort(key=lambda r: (r.get("quality_score", 0), r.get("reviews", 0) or 0, 1 if r.get("instructions") else 0), reverse=True)
        rep = dict(grp[0])
        if len(grp) > 1:
            exact_url_removed += len(grp) - 1
            rep_norm = rep["canonical_name"].strip().lower()
            aliases = list(rep.get("aliases") or [])
            seen_a = {rep_norm, *(a.lower() for a in aliases)}
            for other in grp[1:]:
                nm = other.get("canonical_name", "").strip()
                if nm and nm.lower() not in seen_a and len(aliases) < 8:
                    seen_a.add(nm.lower())
                    aliases.append(nm)
            rep["aliases"] = aliases
            rep["merged_rep_ids"] = [o["rep_id"] for o in grp[1:12]]
        deduped_records.append(rep)
    print(f"Exact publisher-URL pre-dedupe removed {exact_url_removed:,} exact duplicates -> {len(deduped_records):,} recipes.")
    records = deduped_records

    signatures = [extract_signature(r) for r in records]
    embeddings = compute_embeddings(records, args.embed_model, args.embed_batch, device)
    auto_pairs, rerank_pairs = find_candidate_pairs(
        records, embeddings, signatures, args.min_cos, args.auto_cos, args.top_k, device
    )
    verified_rerank = rerank_pairs_qwen(
        records, rerank_pairs, args.rerank_model, args.rerank_threshold, args.rerank_batch, device
    )
    all_edges = [(a, b, 1.0) for a, b, _ in auto_pairs] + verified_rerank
    clusters, summary = cluster_and_select(records, embeddings, signatures, all_edges)
    summary["elapsed_sec"] = round(time.time() - t0, 1)
    summary["auto_pairs"] = len(auto_pairs)
    summary["reranked_candidates"] = len(rerank_pairs)
    summary["reranked_accepted"] = len(verified_rerank)

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(out_path, "wt", encoding="utf-8", compresslevel=6) as f:
        for row in clusters:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    sum_path = Path(args.summary) if args.summary else out_path.with_name("stage1_dedupe_summary.json")
    sum_path.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print("Stage 1A complete:", json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
