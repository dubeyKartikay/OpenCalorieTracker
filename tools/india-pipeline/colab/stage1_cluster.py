import gzip
import json
import os
import re
import time
from collections import Counter, defaultdict

import numpy as np
import torch
import torch.nn.functional as F
from transformers import AutoModel, AutoTokenizer

INPUT_PATH = "/content/corpus.jsonl.gz"
WORK_DIR = "/content/work"
EMB_CACHE = f"{WORK_DIR}/bge_m3_embs.npy"
OUT_CLUSTERS = f"{WORK_DIR}/stage1_clusters.jsonl"
OUT_STATS = f"{WORK_DIR}/stage1_stats.json"

MODEL_NAME = "BAAI/bge-m3"
TOP_K = 32
HIGH_SIM_THRESHOLD = 0.925
MED_SIM_THRESHOLD = 0.885
MIN_ING_OVERLAP = 0.45
MAX_SEQ_LEN = 64

# Canonical conflict groups so genuinely distinct dishes NEVER merge in Stage 1:
# 1. Proteins / major mains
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

# 2. Distinct base grains / flours / pulses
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
}

# 3. Distinct dish forms / cooking styles (vada != upma != khichdi != dosa != idli)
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

# 4. Distinct hero flavors / vegetables / sweets modifiers
FLAVOR_GROUPS = {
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
    "baked": ["baked", "air fryer", "air fried", "no fry"],
    "eggless": ["eggless"],
    "vegan": ["vegan"],
    "jain": ["jain", "no onion no garlic"],
}


def compile_groups(d):
    return {
        k: re.compile(r"\b(?:" + "|".join(re.escape(w) for w in ws) + r")\b", re.IGNORECASE)
        for k, ws in d.items()
    }


PAT_PROTEIN = compile_groups(PROTEIN_GROUPS)
PAT_GRAIN = compile_groups(GRAIN_GROUPS)
PAT_FORM = compile_groups(FORM_GROUPS)
PAT_FLAVOR = compile_groups(FLAVOR_GROUPS)


def extract_sig(text: str):
    # Strip parenthetical translations/notes when computing conflict signature
    # so "Palak Paneer (Spinach Curry)" matches "Palak Paneer"
    core = re.sub(r"\([^)]*\)", " ", text)
    return (
        frozenset(k for k, p in PAT_PROTEIN.items() if p.search(core)),
        frozenset(k for k, p in PAT_GRAIN.items() if p.search(core)),
        frozenset(k for k, p in PAT_FORM.items() if p.search(core)),
        frozenset(k for k, p in PAT_FLAVOR.items() if p.search(core)),
    )


def has_conflict(sig_a, sig_b) -> bool:
    # Protein, grain, and form must match strictly when present
    if sig_a[0] != sig_b[0]:
        return True
    if sig_a[1] != sig_b[1]:
        return True
    if sig_a[2] != sig_b[2]:
        return True
    # Flavor/veg modifiers: disallow mismatch when either adds/changes a hero flavor
    if sig_a[3] != sig_b[3]:
        return True
    return False


def detect_backend():
    if torch.cuda.is_available():
        return "cuda", torch.float16, torch.cuda.get_device_name(0)
    try:
        x = torch.ones(1, device="tpu")
        _ = x.cpu()
        return "tpu", torch.bfloat16, "Colab TPU"
    except Exception:
        return "cpu", torch.float32, "CPU"


def encode_bge_m3(texts: list[str], device: str, dtype: torch.dtype) -> np.ndarray:
    t0 = time.time()
    tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME)
    model = AutoModel.from_pretrained(MODEL_NAME, dtype=dtype)
    model.eval()
    model.to(device)

    n = len(texts)
    batch_size = 256 if device == "tpu" else (512 if device == "cuda" else 64)
    out_embs = np.empty((n, 1024), dtype=np.float16)

    with torch.no_grad():
        for start in range(0, n, batch_size):
            batch = texts[start : start + batch_size]
            real_len = len(batch)
            if device == "tpu" and real_len < batch_size:
                batch = batch + [""] * (batch_size - real_len)

            enc = tokenizer(
                batch,
                padding="max_length" if device == "tpu" else True,
                truncation=True,
                max_length=MAX_SEQ_LEN,
                return_tensors="pt",
            )
            enc = {k: v.to(device) for k, v in enc.items()}
            outputs = model(**enc)
            cls_emb = outputs.last_hidden_state[:, 0]
            cls_emb = F.normalize(cls_emb.float(), p=2, dim=-1)
            out_embs[start : start + real_len] = cls_emb[:real_len].cpu().numpy().astype(np.float16)

            done = min(start + real_len, n)
            if (start // batch_size) % 60 == 0 or done == n:
                elapsed = time.time() - t0
                rate = done / max(elapsed, 0.1)
                print(f"[Stage 1] Embedded {done:,}/{n:,} ({rate:.0f} items/s, {elapsed:.1f}s)", flush=True)

    del model
    if device == "cuda":
        torch.cuda.empty_cache()
    return out_embs


def compute_exact_topk(embs_np: np.ndarray, device: str, k: int):
    n = embs_np.shape[0]
    topk_indices = np.empty((n, k), dtype=np.int32)
    topk_scores = np.empty((n, k), dtype=np.float32)

    if device == "tpu":
        import jax
        import jax.numpy as jnp

        print(f"[Stage 1] Computing exact cosine top-{k} on TPU via JAX ...", flush=True)
        emb_jnp = jnp.asarray(embs_np, dtype=jnp.bfloat16)
        emb_T = emb_jnp.T

        @jax.jit
        def topk_chunk(q_chunk, e_T):
            sims = jnp.matmul(q_chunk, e_T)
            vals, idxs = jax.lax.top_k(sims, k)
            return vals.astype(jnp.float32), idxs.astype(jnp.int32)

        chunk = 2048
        for start in range(0, n, chunk):
            end = min(start + chunk, n)
            q = emb_jnp[start:end]
            real = end - start
            if real < chunk:
                pad = jnp.zeros((chunk - real, embs_np.shape[1]), dtype=jnp.bfloat16)
                q = jnp.concatenate([q, pad], axis=0)
            vals, idxs = topk_chunk(q, emb_T)
            topk_scores[start:end] = np.asarray(vals[:real])
            topk_indices[start:end] = np.asarray(idxs[:real])
        return topk_scores, topk_indices

    t_dtype = torch.float16 if device == "cuda" else torch.float32
    emb_t = torch.from_numpy(embs_np).to(device=device, dtype=t_dtype)
    emb_T = emb_t.T.contiguous()
    chunk = 4096 if device == "cuda" else 1024
    with torch.no_grad():
        for start in range(0, n, chunk):
            end = min(start + chunk, n)
            sims = torch.matmul(emb_t[start:end], emb_T)
            vals, idxs = torch.topk(sims, k=k, dim=1)
            topk_scores[start:end] = vals.float().cpu().numpy()
            topk_indices[start:end] = idxs.int().cpu().numpy()
    del emb_t, emb_T
    if device == "cuda":
        torch.cuda.empty_cache()
    return topk_scores, topk_indices


def is_usable_recipe(r: dict) -> bool:
    return bool(r.get("is_latin") and r.get("ingredient_count", 0) >= 2 and r.get("qty_ratio", 0) >= 0.4 and r.get("servings"))


def main():
    t0 = time.time()
    os.makedirs(WORK_DIR, exist_ok=True)
    device, dtype, hw_name = detect_backend()
    print(f"[Stage 1] Backend: {device} ({hw_name}), dtype={dtype}", flush=True)

    # 1. Load corpus and exact-group by norm_key first
    exact_groups = defaultdict(list)
    total_raw = 0
    with gzip.open(INPUT_PATH, "rt", encoding="utf-8") as f:
        for line in f:
            rec = json.loads(line)
            total_raw += 1
            nk = rec.get("norm_key") or rec["clean_title"].lower().strip()
            exact_groups[nk].append(rec)

    print(
        f"[Stage 1] Loaded {total_raw:,} raw recipes -> {len(exact_groups):,} unique exact normalized titles ({time.time()-t0:.1f}s)",
        flush=True,
    )

    nodes = []
    for nk, members in exact_groups.items():
        members.sort(key=lambda r: (is_usable_recipe(r), r["quality_score"], r["qty_ratio"], r["ingredient_count"]), reverse=True)
        rep = members[0]
        core_counter = Counter()
        for m in members[:5]:
            for ci in m.get("core_ingredients", []):
                core_counter[ci] += 1
        top_cores = [w for w, _ in core_counter.most_common(8)]
        if not top_cores:
            top_cores = rep.get("core_ingredients", [])[:8]

        embed_text = rep["clean_title"]
        if top_cores:
            embed_text = f"{rep['clean_title']} | {', '.join(top_cores[:6])}"

        nodes.append({
            "norm_key": nk,
            "rep": rep,
            "members": members,
            "exact_count": len(members),
            "top_cores": set(top_cores),
            "embed_text": embed_text,
            "sig": extract_sig(rep["clean_title"]),
        })

    nodes.sort(key=lambda n: (n["exact_count"], n["rep"]["quality_score"]), reverse=True)
    n_nodes = len(nodes)

    # 2. Load or compute BGE-M3 embeddings
    if os.path.exists(EMB_CACHE):
        embs_np = np.load(EMB_CACHE)
        if embs_np.shape == (n_nodes, 1024):
            print(f"[Stage 1] Loaded cached embeddings {EMB_CACHE} ({embs_np.shape})", flush=True)
        else:
            embs_np = encode_bge_m3([n["embed_text"] for n in nodes], device, dtype)
            np.save(EMB_CACHE, embs_np)
    else:
        embs_np = encode_bge_m3([n["embed_text"] for n in nodes], device, dtype)
        np.save(EMB_CACHE, embs_np)
        print(f"[Stage 1] Saved embedding cache to {EMB_CACHE}", flush=True)

    # 3. Exact Cosine Top-K
    t_knn = time.time()
    k = min(TOP_K, n_nodes)
    topk_scores, topk_indices = compute_exact_topk(embs_np, device, k)
    del embs_np
    print(f"[Stage 1] Exact cosine top-{k} finished in {time.time()-t_knn:.1f}s", flush=True)

    # 4. Strict Greedy Leader (Medoid) Clustering
    t_cl = time.time()
    assigned = np.full(n_nodes, -1, dtype=np.int32)
    clusters = []

    for i in range(n_nodes):
        if assigned[i] != -1:
            continue
        cid = len(clusters)
        assigned[i] = cid
        members_idx = [i]

        sig_i = nodes[i]["sig"]
        c_i = nodes[i]["top_cores"]

        for j, sim in zip(topk_indices[i], topk_scores[i]):
            j = int(j)
            if j == i or assigned[j] != -1:
                continue
            if sim < MED_SIM_THRESHOLD:
                break
            if has_conflict(sig_i, nodes[j]["sig"]):
                continue

            if sim >= HIGH_SIM_THRESHOLD:
                accept = True
            else:
                c_j = nodes[j]["top_cores"]
                if c_i and c_j:
                    inter = len(c_i & c_j)
                    union = len(c_i | c_j)
                    jacc = inter / union if union else 0.0
                    accept = (jacc >= MIN_ING_OVERLAP) or (inter >= 3)
                else:
                    accept = False

            if accept:
                assigned[j] = cid
                members_idx.append(j)

        clusters.append(members_idx)

    print(f"[Stage 1] Clustered {n_nodes:,} nodes into {len(clusters):,} strict semantic clusters in {time.time()-t_cl:.1f}s", flush=True)

    # 5. Assemble cluster records — keep LEADER node's title & best usable rep!
    cluster_records = []
    size_buckets = Counter()
    multi_count = 0
    latin_qty_serv = 0

    for cid, node_idxs in enumerate(clusters):
        leader_node = nodes[node_idxs[0]]
        all_members = []
        alias_counts = Counter()
        sites = Counter()
        sources = set()

        for ni in node_idxs:
            nd = nodes[ni]
            for m in nd["members"]:
                all_members.append(m)
                alias_counts[m["clean_title"]] += 1
                sites[m["site"]] += 1
                sources.add(m["source"])

        # Prefer best usable recipe from the LEADER node first; fallback to cluster-wide best
        leader_usable = [m for m in leader_node["members"] if is_usable_recipe(m)]
        if leader_usable:
            leader_usable.sort(key=lambda r: (r["quality_score"], r["qty_ratio"], r["ingredient_count"]), reverse=True)
            rep = leader_usable[0]
        else:
            all_members.sort(key=lambda r: (is_usable_recipe(r), r["quality_score"], r["qty_ratio"], r["ingredient_count"]), reverse=True)
            rep = all_members[0]

        canonical_clean_title = leader_node["rep"]["clean_title"]
        rep_ct_low = canonical_clean_title.lower()
        aliases = []
        seen_alias = {rep_ct_low}
        for title, _ in alias_counts.most_common(40):
            tl = title.lower().strip()
            if not tl or tl in seen_alias:
                continue
            seen_alias.add(tl)
            aliases.append(title)
            if len(aliases) >= 15:
                break

        all_members.sort(key=lambda r: (is_usable_recipe(r), r["quality_score"], r["qty_ratio"], r["ingredient_count"]), reverse=True)
        backups = []
        for m in all_members:
            if m["id"] == rep["id"]:
                continue
            if m["is_latin"] and m["ingredient_count"] >= 2 and m["qty_ratio"] >= 0.4:
                backups.append({
                    "id": m["id"],
                    "site": m["site"],
                    "name": m["name"],
                    "servings": m["servings"],
                    "quality_score": m["quality_score"],
                })
                if len(backups) >= 2:
                    break

        csize = len(all_members)
        if csize == 1:
            size_buckets["1"] += 1
        elif csize <= 3:
            size_buckets["2-3"] += 1
        elif csize <= 10:
            size_buckets["4-10"] += 1
        elif csize <= 50:
            size_buckets["11-50"] += 1
        else:
            size_buckets["51+"] += 1

        if csize > 1:
            multi_count += 1
        if is_usable_recipe(rep):
            latin_qty_serv += 1

        cluster_records.append({
            "cluster_id": cid,
            "cluster_size": csize,
            "unique_titles_merged": len(node_idxs),
            "rep_id": rep["id"],
            "rep_source": rep["source"],
            "rep_site": rep["site"],
            "rep_url": rep["url"],
            "rep_name": rep["name"],
            "clean_title": canonical_clean_title,
            "is_latin": rep["is_latin"],
            "servings": rep["servings"],
            "step_count": rep["step_count"],
            "ingredient_count": rep["ingredient_count"],
            "qty_ratio": rep["qty_ratio"],
            "has_gram_ml": rep["has_gram_ml"],
            "has_real_url": rep["has_real_url"],
            "quality_score": rep["quality_score"],
            "core_ingredients": rep["core_ingredients"],
            "ingredients": rep["ingredients"],
            "aliases": aliases,
            "backups": backups,
            "sources": sorted(sources),
            "top_sites": [s for s, _ in sites.most_common(5)],
        })

    cluster_records.sort(key=lambda c: (c["cluster_size"], c["quality_score"]), reverse=True)

    with open(OUT_CLUSTERS, "w", encoding="utf-8") as f:
        for rec in cluster_records:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")

    stats = {
        "total_raw_recipes": total_raw,
        "unique_norm_keys": n_nodes,
        "total_clusters": len(cluster_records),
        "multi_member_clusters": multi_count,
        "size_buckets": dict(size_buckets),
        "latin_qty_serv_clusters": latin_qty_serv,
        "elapsed_sec": round(time.time() - t0, 1),
        "top_25_clusters": [
            {
                "clean_title": c["clean_title"],
                "cluster_size": c["cluster_size"],
                "rep_site": c["rep_site"],
                "quality_score": c["quality_score"],
                "sample_aliases": c["aliases"][:4],
            }
            for c in cluster_records[:25]
        ],
    }
    with open(OUT_STATS, "w", encoding="utf-8") as f:
        json.dump(stats, f, indent=2, ensure_ascii=False)

    print("\n=== STAGE 1 (STRICT) SUMMARY ===", flush=True)
    print(json.dumps({k: v for k, v in stats.items() if k != "top_25_clusters"}, indent=2), flush=True)
    print("\nTop 25 clusters:", flush=True)
    for c in stats["top_25_clusters"]:
        print(f"  [{c['cluster_size']:4d}] {c['clean_title']} ({c['rep_site']}, q={c['quality_score']}) | aliases={c['sample_aliases']}", flush=True)

    med = [c for c in cluster_records if 3 <= c["cluster_size"] <= 8]
    step = max(1, len(med) // 15)
    print("\nSpot-check 15 medium clusters (size 3-8):", flush=True)
    for c in med[::step][:15]:
        print(f"  [{c['cluster_size']:2d}] {c['clean_title']} ({c['rep_site']}) | aliases={c['aliases'][:5]}", flush=True)


if __name__ == "__main__":
    main()
