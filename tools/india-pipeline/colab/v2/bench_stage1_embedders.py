import json, time
import numpy as np
import torch
import torch.nn.functional as F
from transformers import AutoModel, AutoTokenizer

EMBEDDERS = [
    ("BAAI/bge-m3", "cls"),
    ("l3cube-pune/indic-sentence-similarity-sbert", "mean"),
    ("microsoft/harrier-oss-v1-0.6b", "last"),
    ("Qwen/Qwen3-Embedding-4B", "last"),
]

# True Indian aliases / regional equivalents (SHOULD score HIGH)
POS_PAIRS = [
    ("Aval Kesari | poha, sugar, ghee, cashew", "Poha Sheera | flattened rice, jaggery, ghee, cardamom"),
    ("Palak Paneer | spinach, paneer, cream", "Spinach Cottage Cheese Curry | palak, cottage cheese, butter"),
    ("Padavalanga Thoran | snake gourd, coconut", "Snake Gourd Stir Fry | snake gourd, grated coconut, curry leaves"),
    ("Aloo Gobi | potato, cauliflower", "Potato Cauliflower Sabzi | potatoes, cauliflower florets"),
    ("Dahi Vada | urad dal, yogurt", "Thayir Vadai | black gram, curd, boondi"),
    ("Sabudana Khichdi | sago, peanut, potato", "Sago Khichdi | tapioca pearls, roasted peanuts, potato"),
    ("Baingan Bharta | eggplant, onion, tomato", "Roasted Eggplant Mash | brinjal, onion, tomato, peas"),
    ("Gajar Halwa | carrot, milk, ghee, sugar", "Carrot Halwa | grated carrot, whole milk, khoya, ghee"),
    ("Matar Paneer | paneer, green peas", "Pea Paneer Curry | cottage cheese, peas, tomato"),
    ("Vatha Kulambu | tamarind, sundakkai, sesame oil", "Vathal Kuzhambu | tamarind extract, turkey berry, shallots"),
]

# Nutritionally distinct lookalikes (SHOULD score LOWER than POS_PAIRS)
NEG_PAIRS = [
    ("Rava Dosa | semolina, rice flour", "Ragi Dosa | finger millet flour, rice flour"),
    ("Sabudana Vada | sago, potato, oil for deep frying", "Sabudana Upma | sago, peanut, light oil"),
    ("Paneer Tikka | paneer, yogurt, capsicum", "Chicken Tikka | chicken breast, yogurt, spices"),
    ("Punjabi Samosa | maida, potato, deep fried", "Baked Samosa | whole wheat flour, potato, baked"),
    ("Matar Paneer | paneer, green peas", "Aloo Matar Paneer | potato, green peas, paneer"),
    ("Eggless Chocolate Cake | flour, cocoa, curd", "Eggless Vanilla Cake | flour, vanilla, curd"),
    ("Masala Dosa | rice batter, spiced potato filling", "Plain Sada Dosa | fermented rice urad batter"),
    ("Dal Tadka | toor dal, ghee tempering", "Dal Makhani | whole urad dal, rajma, butter, cream"),
    ("Rava Idli | semolina, curd", "Oats Idli | rolled oats, curd, carrot"),
    ("Palak Paneer | spinach, paneer", "Palak Chicken | spinach, chicken thighs"),
]

def pool_hidden(outputs, mask, mode):
    h = outputs.last_hidden_state
    if mode == "cls":
        return h[:, 0]
    if mode == "mean":
        m = mask.unsqueeze(-1).type_as(h)
        return (h * m).sum(dim=1) / m.sum(dim=1).clamp(min=1e-6)
    # last-token pooling (Qwen3-Embedding & Harrier)
    left_pad = (mask[:, -1].sum() == mask.shape[0])
    if left_pad:
        return h[:, -1]
    idx = mask.sum(dim=1) - 1
    return h[torch.arange(h.shape[0], device=h.device), idx]

all_texts = [t for p in (POS_PAIRS + NEG_PAIRS) for t in p]

print(f"{'Embedder':44s} | {'PosAvg':>6s} | {'NegAvg':>6s} | {'Margin':>6s} | {'PosMin':>6s} | {'NegMax':>6s} | {'ROC-AUC':>7s} | {'Time':>5s}")
print("-" * 105)
for model_id, pool_mode in EMBEDDERS:
    t0 = time.time()
    try:
        tok = AutoTokenizer.from_pretrained(model_id, trust_remote_code=True)
        dtype = torch.bfloat16 if torch.cuda.get_device_capability(0) >= (8, 0) else torch.float16
        model = AutoModel.from_pretrained(model_id, torch_dtype=dtype, trust_remote_code=True).eval().cuda()
        enc = tok(all_texts, padding=True, truncation=True, max_length=72, return_tensors="pt")
        enc = {k: v.cuda() for k, v in enc.items()}
        with torch.no_grad():
            emb = F.normalize(pool_hidden(model(**enc), enc["attention_mask"], pool_mode).float(), p=2, dim=-1).cpu().numpy()
        pos_s = [float(np.dot(emb[2*i], emb[2*i+1])) for i in range(len(POS_PAIRS))]
        off = 2 * len(POS_PAIRS)
        neg_s = [float(np.dot(emb[off + 2*i], emb[off + 2*i+1])) for i in range(len(NEG_PAIRS))]
        # Exact ROC-AUC
        auc = sum(1.0 if p > n else (0.5 if p == n else 0.0) for p in pos_s for n in neg_s) / (len(pos_s) * len(neg_s))
        print(f"{model_id:44s} | {np.mean(pos_s):6.3f} | {np.mean(neg_s):6.3f} | {np.mean(pos_s)-np.mean(neg_s):+6.3f} | {min(pos_s):6.3f} | {max(neg_s):6.3f} | {auc:7.3f} | {time.time()-t0:4.1f}s")
        del model, tok
        torch.cuda.empty_cache()
    except Exception as e:
        print(f"{model_id:44s} | ERROR: {e}")