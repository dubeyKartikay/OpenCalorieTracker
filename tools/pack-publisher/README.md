# Pack Publisher (`octpack-index/v1`)

Host-agnostic static publishing pipeline for OpenCalorieTracker `.octpack.sqlite` food packs (Schema v2).

## Pack Lineup (9 Packs Total)

Instead of 75+ tiny single-country packs and duplicate Indian packs, the catalog ships a focused 9-pack lineup:

1. **`all-in-one`** — Complete All-in-One (World + India): all 7 broad world cuisine regions, IFCT 2017 Indian base ingredients, and Indian restaurant menus in a single download.
2. **`south-asian`** — Indian & South Asian: curated Indian dishes, 542 IFCT 2017 base ingredients, plus deduplicated RecipeDB Indian, Pakistani, Nepalese & Bangladeshi cuisines.
3. **`indian-restaurants`** — Indian Restaurants: standalone menu pack for popular restaurants and chains across India (also included inside `all-in-one`).
4. **`east-southeast-asian`** — East & Southeast Asian (Chinese, Japanese, Korean, Mongolian, Thai, Vietnamese, Filipino, Indonesian, Malaysian, Cambodian, Laotian).
5. **`european`** — European (Italian, French, Greek, Spanish, Portuguese, British/English/Scottish/Welsh, Irish, German, Swiss, Dutch, Austrian, Belgian, Nordic, Central & Eastern European).
6. **`north-american-oceania`** — North American & Oceania (American, Canadian, Australian, New Zealander).
7. **`latin-american-caribbean`** — Latin American & Caribbean (Mexican, Argentine, Caribbean, Cuban, Brazilian, Peruvian, Puerto Rican, Honduran, Chilean, Colombian, Jamaican, Venezuelan, Guatemalan, Costa Rican, Ecuadorean).
8. **`middle-eastern-north-african`** — Middle Eastern & North African (Middle Eastern, Moroccan, Turkish, Lebanese, Egyptian, Iraqi, Palestinian, Saudi Arabian, Libyan, Israeli).
9. **`sub-saharan-african`** — Sub-Saharan African (Nigerian, Ethiopian, Sudanese, Somalian, Angolan, Namibian).

## Why It Has Zero Host Lock-In

The app never talks to a GitHub API or any proprietary backend. It fetches a single static JSON file (`packs-catalog.v1.json`) and downloads `.octpack.sqlite` files over plain HTTP/HTTPS.

- **Relative URLs by default**: Each pack's `urls` entry defaults to its flat filename (for example `"all-in-one.octpack.sqlite"`). The app resolves relative URLs against the catalog URL, so the exact same output folder works unchanged on:
  - **GitHub Releases** (`https://github.com/<owner>/<repo>/releases/download/packs-v1/packs-catalog.v1.json`)
  - **Cloudflare R2 / AWS S3 / Backblaze B2** (`https://packs.example.com/packs-catalog.v1.json`)
  - **GitHub Pages / Netlify / Caddy / Nginx**
  - **Local / Tailscale LAN server** (`npx serve dist/pack-release`)
- **Multi-mirror failover**: Pass one or more `--mirror <base-url>` flags to embed fallback mirrors in each entry's `urls` array. If the primary host fails, the app automatically tries the next mirror.
- **Cryptographic integrity**: Every pack entry carries exact `size_bytes` and `sha256`. The app verifies both before SQLite ever opens the file, and validates FTS5 + `pack_meta` before atomically swapping it into place.

## Build & Stage a Static Release Bundle

```bash
# 1. Consolidate the source packs into the 9 Schema v2 packs (dist/broad-packs/)
npm run packs:build

# 2. Validate and stage all 9 packs + packs-catalog.v1.json + SHA256SUMS.txt -> dist/pack-release/
npm run packs:stage

# Or stage only the 3 recommended headline packs (All-in-One, Indian & South Asian, Indian Restaurants)
node tools/pack-publisher/src/cli.mjs \
  --config tools/pack-publisher/pack-release.config.json \
  --out dist/pack-release \
  --recommended-only

# Optionally add fallback mirrors (e.g., R2 + GitHub Releases)
node tools/pack-publisher/src/cli.mjs \
  --config tools/pack-publisher/pack-release.config.json \
  --out dist/pack-release \
  --mirror https://packs.example.com/v1/
```

Output directory contains:
- `packs-catalog.v1.json` — static catalog index (`schema_version: 1`)
- `*.octpack.sqlite` — validated Schema v2 food pack databases
- `SHA256SUMS.txt` — standard checksums file

## Upload to Any Static Host

### GitHub Releases (current default)
```powershell
.\tools\pack-publisher\publish-github-release.ps1 -Tag packs-v1
```

### Cloudflare R2 / S3
```bash
aws s3 sync dist/pack-release/ s3://my-bucket/packs/ --endpoint-url https://<account>.r2.cloudflarestorage.com
```

### Local / Tailscale Testing
```bash
npx serve dist/pack-release -l 8787
# Then in Settings -> Food databases -> Catalog source, enter:
# http://<your-tailscale-ip>:8787/packs-catalog.v1.json
```
