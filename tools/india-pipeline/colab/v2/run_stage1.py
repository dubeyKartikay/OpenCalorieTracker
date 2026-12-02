import gzip, hashlib, json, os, re, time
from collections import Counter, defaultdict
import numpy as np
import torch
import torch.nn.functional as F
from transformers import AutoModel, AutoModelForCausalLM, AutoTokenizer
from shared_variants import extract_variant_sig, check_nutrition_readiness

CFG = json.load(open("/content/curate_config.json"))
INPUT_PATH = CFG["CORPUS_PATH"]
WORK_DIR = CFG["WORK_DIR"]
EMBEDDER_ID = CFG["STAGE1_EMBEDDER"]
RERANKER_ID = CFG["STAGE1_RERANKER"]
EMB_CACHE = CFG["STAGE1_EMB_CACHE"]
OUT_CLUSTERS = CFG["STAGE1_CLUSTERS_PATH"]
OUT_STATS = CFG["STAGE1_STATS_PATH"]

TOP_K = 32
HIGH_SIM_THRESHOLD = CFG["STAGE1_HIGH_SIM"]
MED_SIM_THRESHOLD = CFG["STAGE1_MED_SIM"]
MIN_ING_OVERLAP = 0.45
RERANK_THRESHOLD = CFG.get("STAGE1_RERANK_THRESHOLD", 0.65)
MAX_SEQ_LEN = 72

def detect_pool_mode(model_id: str) -> str:
    low = model_id.lower()
    if "bge-m3" in low:
        return "cls"
    if "indic-sentence-similarity" in low or "sbert" in low:
        return "mean"
    # Qwen3-Embedding, Harrier, bge-multilingual-gemma2 use last-token pooling
    return "last"

def pool_hidden(outputs, mask, mode):
    h = outputs.last_hidden_state
    if mode == "cls":
        return h[:, 0]
    if mode == "mean":
        m = mask.unsqueeze(-1).type_as(h)
        return (h * m).sum(dim=1) / m.sum(dim=1).clamp(min=1e-6)
    left_pad = (mask[:, -1].sum() == mask.shape[0])
    if left_pad:
        return h[:, -1]
    idx = mask.sum(dim=1) - 1
    return h[torch.arange(h.shape[0], device=h.device), idx]

def encode_texts(texts):
    t0 = time.time()
    pool_mode = detect_pool_mode(EMBEDDER_ID)
    dtype = torch.bfloat16 if torch.cuda.get_device_capability(0) >= (8, 0) else torch.float16
    print(f"[Stage 1] Loading embedder {EMBEDDER_ID} (pool={pool_mode}, dtype={dtype}) ...", flush=True)
    tok = AutoTokenizer.from_pretrained(EMBEDDER_ID, trust_remote_code=True)
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    if pool_mode == "last":
        tok.padding_side = "left"
    model = AutoModel.from_pretrained(EMBEDDER_ID, torch_dtype=dtype, trust_remote_code=True).eval().cuda()
    hidden_dim = model.config.hidden_size
    n = len(texts)
    bs = 128 if hidden_dim >= 2048 else 512
    out = np.empty((n, hidden_dim), dtype=np.float16)

    with torch.no_grad():
        for start in range(0, n, bs):
            batch = texts[start:start + bs]
            enc = tok(batch, padding=True, truncation=True, max_length=MAX_SEQ_LEN, return_tensors="pt")
            enc = {k: v.cuda(non_blocking=True) for k, v in enc.items()}
            emb = pool_hidden(model(**enc), enc["attention_mask"], pool_mode)
            emb = F.normalize(emb.float(), p=2, dim=-1)
            out[start:start + len(batch)] = emb.cpu().numpy().astype(np.float16)
            done = min(start + len(batch), n)
            if (start // bs) % 40 == 0 or done == n:
                elapsed = time.time() - t0
                print(f"[Stage 1] Embedded {done:,}/{n:,} ({done/max(elapsed,0.1):.0f} items/s, {elapsed:.1f}s)", flush=True)
    del model, tok
    torch.cuda.empty_cache()
    return out

def rerank_ambiguous_pairs(pairs, nodes):
    """Uses Qwen/Qwen3-Reranker-0.6B to verify ambiguous duplicate pairs for precision."""
    if not pairs or not RERANKER_ID:
        return {}
    t0 = time.time()
    dtype = torch.bfloat16 if torch.cuda.get_device_capability(0) >= (8, 0) else torch.float16
    print(f"[Stage 1] Verifying {len(pairs):,} ambiguous pairs with {RERANKER_ID} ...", flush=True)
    tok = AutoTokenizer.from_pretrained(RERANKER_ID, padding_side="left")
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    model = AutoModelForCausalLM.from_pretrained(RERANKER_ID, torch_dtype=dtype).eval().cuda()
    yes_id = tok.convert_tokens_to_ids("yes")
    no_id = tok.convert_tokens_to_ids("no")
    # Extract ONLY [no, yes] rows of lm_head so we skip [B, L, 151936] logit allocation (~7.2 GB saved!)
    lm_pair = model.lm_head.weight[[no_id, yes_id]].detach().clone()
    backbone = model.model
    del model.lm_head
    del model
    torch.cuda.empty_cache()

    instruction = (
        "Decide if Recipe A and Recipe B represent the exact same Indian dish and the same "
        "nutrition-relevant variant (same main protein, base grain/flour, dish form, and cooking method). "
        "Answer yes only if they should be merged into one calorie-tracker entry."
    )
    prefix = (
        "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. "
        "Note that the answer can only be \"yes\" or \"no\".<|im_end|>\n<|im_start|>user\n"
    )
    suffix = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"

    scores = {}
    bs = 128
    with torch.no_grad():
        for start in range(0, len(pairs), bs):
            chunk = pairs[start:start + bs]
            prompts = [
                f"{prefix}<Instruct>: {instruction}\n<Query>: {nodes[i]['embed_text']}\n<Document>: {nodes[j]['embed_text']}{suffix}"
                for i, j in chunk
            ]
            enc = tok(prompts, padding=True, truncation=True, max_length=220, return_tensors="pt")
            enc = {k: v.cuda(non_blocking=True) for k, v in enc.items()}
            h_last = backbone(**enc, use_cache=False).last_hidden_state[:, -1, :]
            pair_logits = torch.matmul(h_last, lm_pair.T).float()
            p_yes = F.softmax(pair_logits, dim=-1)[:, 1].cpu().numpy()
            for (i, j), p in zip(chunk, p_yes):
                scores[(i, j)] = float(p)
            if (start // bs) % 50 == 0 or start + bs >= len(pairs):
                elapsed = time.time() - t0
                done = min(start + bs, len(pairs))
                print(f"[Stage 1] Reranked {done:,}/{len(pairs):,} ({done/max(elapsed,0.1):.0f} pairs/s, {elapsed:.1f}s)", flush=True)
    del backbone, lm_pair, tok
    torch.cuda.empty_cache()
    return scores

def main():
    t0 = time.time()
    # Exact-group by (norm_key, variant_sig) so 'Dosa (Ragi)' and 'Dosa (Rava)' NEVER collide!
    exact_groups = defaultdict(list)
    total_raw = 0
    with gzip.open(INPUT_PATH, "rt", encoding="utf-8") as f:
        for line in f:
            rec = json.loads(line)
            total_raw += 1
            nk = rec.get("norm_key") or rec["clean_title"].lower().strip()
            vsig = extract_variant_sig(rec["name"])
            exact_groups[(nk, vsig)].append(rec)

    print(f"[Stage 1] Loaded {total_raw:,} raw recipes -> {len(exact_groups):,} variant-safe exact nodes ({time.time()-t0:.1f}s)")

    nodes = []
    for (nk, vsig), members in exact_groups.items():
        members.sort(
            key=lambda r: (int(check_nutrition_readiness(r)[0]), r["quality_score"], r.get("caloric_qty_ratio", r["qty_ratio"]), r["ingredient_count"]),
            reverse=True,
        )
        rep = members[0]
        core_counter = Counter()
        for m in members[:5]:
            for ci in m.get("core_ingredients", []):
                core_counter[ci] += 1
        top_cores = [w for w, _ in core_counter.most_common(8)] or rep.get("core_ingredients", [])[:8]
        embed_text = f"{rep['clean_title']} | {', '.join(top_cores[:6])}" if top_cores else rep["clean_title"]
        nodes.append({
            "norm_key": nk, "variant_sig": vsig, "rep": rep, "members": members,
            "exact_count": len(members), "top_cores": set(top_cores), "embed_text": embed_text,
        })

    nodes.sort(key=lambda n: (n["exact_count"], n["rep"]["quality_score"]), reverse=True)
    n_nodes = len(nodes)

    if os.path.exists(EMB_CACHE):
        embs_np = np.load(EMB_CACHE)
        if embs_np.shape[0] != n_nodes:
            embs_np = encode_texts([n["embed_text"] for n in nodes])
            np.save(EMB_CACHE, embs_np)
        else:
            print(f"[Stage 1] Loaded versioned embedding cache {EMB_CACHE} ({embs_np.shape})")
    else:
        embs_np = encode_texts([n["embed_text"] for n in nodes])
        np.save(EMB_CACHE, embs_np)
        print(f"[Stage 1] Saved embeddings to {EMB_CACHE}")

    # Exact GPU cosine top-32
    t_knn = time.time()
    k = min(TOP_K, n_nodes)
    emb_t = torch.from_numpy(embs_np).cuda().half()
    emb_T = emb_t.T.contiguous()
    topk_indices = np.empty((n_nodes, k), dtype=np.int32)
    topk_scores = np.empty((n_nodes, k), dtype=np.float32)
    chunk = 4096
    with torch.no_grad():
        for start in range(0, n_nodes, chunk):
            end = min(start + chunk, n_nodes)
            sims = torch.matmul(emb_t[start:end], emb_T)
            vals, idxs = torch.topk(sims, k=k, dim=1)
            topk_scores[start:end] = vals.float().cpu().numpy()
            topk_indices[start:end] = idxs.int().cpu().numpy()
    del emb_t, emb_T, embs_np
    torch.cuda.empty_cache()
    print(f"[Stage 1] Exact cosine top-{k} finished in {time.time()-t_knn:.1f}s")

    # Collect genuinely ambiguous candidate pairs for optional cross-encoder reranking
    # Only check undirected pairs (i < j) that share >=1 core ingredient (or have sim >= HIGH_SIM - 0.03)
    # so we don't waste compute reranking 1M unrelated low-overlap pairs!
    ambiguous_pairs = []
    if RERANKER_ID:
        seen_pairs = set()
        for i in range(n_nodes):
            vsig_i = nodes[i]["variant_sig"]
            c_i = nodes[i]["top_cores"]
            for j, sim in zip(topk_indices[i], topk_scores[i]):
                j = int(j)
                if j == i:
                    continue
                if sim < MED_SIM_THRESHOLD:
                    break
                if sim >= HIGH_SIM_THRESHOLD:
                    continue
                if vsig_i != nodes[j]["variant_sig"]:
                    continue
                c_j = nodes[j]["top_cores"]
                shared = len(c_i & c_j) if (c_i and c_j) else 0
                if shared == 0 and sim < (HIGH_SIM_THRESHOLD - 0.025):
                    continue
                key_p = (i, j) if i < j else (j, i)
                if key_p not in seen_pairs:
                    seen_pairs.add(key_p)
                    ambiguous_pairs.append(key_p)
        rerank_scores = rerank_ambiguous_pairs(ambiguous_pairs, nodes)
    else:
        rerank_scores = {}

    # Greedy Leader (Medoid) Clustering with strict variant_sig protection
    assigned = np.full(n_nodes, -1, dtype=np.int32)
    clusters = []
    rerank_accepted = 0
    rerank_rejected = 0

    for i in range(n_nodes):
        if assigned[i] != -1:
            continue
        cid = len(clusters)
        assigned[i] = cid
        members_idx = [i]
        vsig_i, c_i = nodes[i]["variant_sig"], nodes[i]["top_cores"]

        for j, sim in zip(topk_indices[i], topk_scores[i]):
            j = int(j)
            if j == i or assigned[j] != -1:
                continue
            if sim < MED_SIM_THRESHOLD:
                break
            if vsig_i != nodes[j]["variant_sig"]:
                continue

            if sim >= HIGH_SIM_THRESHOLD:
                accept = True
            elif RERANKER_ID:
                key_p = (i, j) if i < j else (j, i)
                p_yes = rerank_scores.get(key_p, 0.0)
                accept = p_yes >= RERANK_THRESHOLD
                if accept:
                    rerank_accepted += 1
                else:
                    rerank_rejected += 1
            else:
                c_j = nodes[j]["top_cores"]
                inter = len(c_i & c_j) if (c_i and c_j) else 0
                union = len(c_i | c_j) if (c_i and c_j) else 1
                accept = (inter / union >= MIN_ING_OVERLAP) or (inter >= 3)

            if accept:
                assigned[j] = cid
                members_idx.append(j)
        clusters.append(members_idx)

    # Assemble cluster records anchored to leader node and carrying variant_sig forward
    cluster_records = []
    size_buckets = Counter()
    ready_clusters = 0

    for cid, node_idxs in enumerate(clusters):
        leader_node = nodes[node_idxs[0]]
        all_members, alias_counts, sites, sources = [], Counter(), Counter(), set()
        for ni in node_idxs:
            for m in nodes[ni]["members"]:
                all_members.append(m)
                alias_counts[m["clean_title"]] += 1
                sites[m["site"]] += 1
                sources.add(m["source"])

        # Prefer nutrition-ready recipe from leader node first, then cluster-wide nutrition-ready, then best quality
        leader_ready = [m for m in leader_node["members"] if check_nutrition_readiness(m)[0]]
        if leader_ready:
            leader_ready.sort(key=lambda r: (r["quality_score"], r.get("caloric_qty_ratio", 0), r["ingredient_count"]), reverse=True)
            rep = leader_ready[0]
        else:
            all_members.sort(key=lambda r: (int(check_nutrition_readiness(r)[0]), r["quality_score"], r.get("caloric_qty_ratio", 0)), reverse=True)
            rep = all_members[0]

        is_ready, readiness_gaps = check_nutrition_readiness(rep)
        if is_ready:
            ready_clusters += 1

        canonical_clean_title = leader_node["rep"]["clean_title"]
        seen_alias = {canonical_clean_title.lower()}
        aliases = []
        for title, _ in alias_counts.most_common(40):
            tl = title.lower().strip()
            if tl and tl not in seen_alias:
                seen_alias.add(tl)
                aliases.append(title)
                if len(aliases) >= 15:
                    break

        all_members.sort(key=lambda r: (int(check_nutrition_readiness(r)[0]), r["quality_score"]), reverse=True)
        backups = []
        for m in all_members:
            if m["id"] != rep["id"] and check_nutrition_readiness(m)[0]:
                backups.append({"id": m["id"], "site": m["site"], "name": m["name"], "servings": m["servings"], "quality_score": m["quality_score"]})
                if len(backups) >= 3:
                    break

        csize = len(all_members)
        b = "1" if csize == 1 else ("2-3" if csize <= 3 else ("4-10" if csize <= 10 else ("11-50" if csize <= 50 else "51+")))
        size_buckets[b] += 1

        cluster_records.append({
            "cluster_id": cid, "cluster_size": csize, "unique_titles_merged": len(node_idxs),
            "variant_sig": leader_node["variant_sig"],
            "rep_id": rep["id"], "rep_source": rep["source"], "rep_site": rep["site"], "rep_url": rep["url"],
            "rep_name": rep["name"], "clean_title": canonical_clean_title, "is_latin": rep["is_latin"],
            "servings": rep["servings"], "servings_raw": rep.get("servings_raw", ""),
            "prep_time_mins": rep.get("prep_time_mins"), "cook_time_mins": rep.get("cook_time_mins"),
            "diet_hint": rep.get("diet_hint", ""), "step_count": rep["step_count"],
            "ingredient_count": rep["ingredient_count"], "qty_ratio": rep["qty_ratio"],
            "caloric_qty_ratio": rep.get("caloric_qty_ratio", rep["qty_ratio"]),
            "unquantified_mains": rep.get("unquantified_mains", []),
            "nutrition_ready": is_ready, "readiness_gaps": readiness_gaps,
            "has_gram_ml": rep["has_gram_ml"], "has_real_url": rep["has_real_url"],
            "quality_score": rep["quality_score"], "core_ingredients": rep["core_ingredients"],
            "ingredients": rep["ingredients"], "aliases": aliases, "backups": backups,
            "sources": sorted(sources), "top_sites": [s for s, _ in sites.most_common(5)],
        })

    cluster_records.sort(key=lambda c: (c["cluster_size"], c["quality_score"]), reverse=True)
    with open(OUT_CLUSTERS, "w", encoding="utf-8") as f:
        for rec in cluster_records:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")

    stats = {
        "embedder": EMBEDDER_ID, "reranker": RERANKER_ID,
        "high_sim": HIGH_SIM_THRESHOLD, "med_sim": MED_SIM_THRESHOLD,
        "total_raw_recipes": total_raw, "variant_safe_exact_nodes": n_nodes,
        "total_clusters": len(cluster_records),
        "multi_member_clusters": sum(1 for c in cluster_records if c["cluster_size"] >= 2),
        "nutrition_ready_clusters": ready_clusters,
        "rerank_accepted": rerank_accepted, "rerank_rejected": rerank_rejected,
        "size_buckets": dict(size_buckets), "elapsed_sec": round(time.time() - t0, 1),
    }
    json.dump(stats, open(OUT_STATS, "w"), indent=2)
    print("\n=== STAGE 1 SUMMARY ===")
    print(json.dumps(stats, indent=2))
    print("\nTop 20 clusters:")
    for c in cluster_records[:20]:
        print(f"  [{c['cluster_size']:4d}] {c['clean_title']} ({c['rep_site']}, serv={c['servings']}, ready={c['nutrition_ready']}) | aliases={c['aliases'][:3]}")

if __name__ == "__main__":
    main()