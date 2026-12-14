# Pack Publisher (`octpack-index/v1`)

Host-agnostic static publishing pipeline for OpenCalorieTracker `.octpack.sqlite` food packs (Schema v2).

## Pack Lineup (9 Packs Total)

The publisher and app share titles, summaries, country coverage and search terms in `src/catalog/officialPacks.json`. The app adds regional recommendations on the device.

1. **`all-in-one`** — All foods — all 7 broad world cuisine regions, IFCT 2017 Indian base ingredients, and Indian restaurant menus in a single download.
2. **`south-asian`** — South Asian — curated Indian dishes, 542 IFCT 2017 base ingredients, plus deduplicated RecipeDB Indian, Pakistani, Nepalese & Bangladeshi cuisines.
3. **`indian-restaurants`** — Restaurants in India — standalone menu pack for popular restaurants and chains across India (also included inside `all-in-one`).
4. **`east-southeast-asian`** — East & Southeast Asian (Chinese, Japanese, Korean, Mongolian, Thai, Vietnamese, Filipino, Indonesian, Malaysian, Cambodian, Laotian).
5. **`european`** — European (Italian, French, Greek, Spanish, Portuguese, British/English/Scottish/Welsh, Irish, German, Swiss, Dutch, Austrian, Belgian, Nordic, Central & Eastern European).
6. **`north-american-oceania`** — US, Canada, Australia & New Zealand.
7. **`latin-american-caribbean`** — Latin American & Caribbean (Mexican, Argentine, Caribbean, Cuban, Brazilian, Peruvian, Puerto Rican, Honduran, Chilean, Colombian, Jamaican, Venezuelan, Guatemalan, Costa Rican, Ecuadorean).
8. **`middle-eastern-north-african`** — Middle Eastern & North African (Middle Eastern, Moroccan, Turkish, Lebanese, Egyptian, Iraqi, Palestinian, Saudi Arabian, Libyan, Israeli).
9. **`sub-saharan-african`** — Sub-Saharan African (Nigerian, Ethiopian, Sudanese, Somalian, Angolan, Namibian).

## Why It Has Zero Host Lock-In

The app never talks to a GitHub API or any proprietary backend. It fetches a single static JSON file (`packs-catalog.v1.json`) and downloads `.octpack.sqlite` files over HTTPS only.

- **Relative URLs by default**: Each pack's `urls` entry defaults to its flat filename (for example `"all-in-one.octpack.sqlite"`). The app resolves relative URLs against the HTTPS catalog URL, so the exact same output folder works unchanged on:
  - **GitHub Releases** (`https://github.com/<owner>/<repo>/releases/download/packs-v1/packs-catalog.v1.json`) — supported on native Android/iOS (which follow verified HTTPS→HTTPS redirects).
  - **Cloudflare R2 / AWS S3 / Backblaze B2** (`https://packs.example.com/packs-catalog.v1.json`)
  - **GitHub Pages / Netlify / Caddy / Nginx**
  - **Self-hosted HTTPS server / Tailscale Serve** (`https://<host>/packs-catalog.v1.json`)
- **Browser / Expo Web preview limit**: Browsers cannot load GitHub Releases directly (GitHub omits `Access-Control-Allow-Origin` on release redirects and `release-assets.githubusercontent.com`) and hide redirect targets (`opaqueredirect`) under `redirect: 'manual'`. Expo Web previews therefore fail closed on redirects and require a **direct HTTPS `200` endpoint with CORS enabled** (`Access-Control-Allow-Origin`).
- **Multi-mirror failover**: Pass one or more `--mirror <base-url>` flags to embed fallback mirrors in each entry's `urls` array. If the primary host fails, the app automatically tries the next mirror.
- **Cryptographic integrity**: Every pack entry carries exact `size_bytes` and `sha256`. The app verifies both before SQLite ever opens the file, and validates FTS5 + `pack_meta` before atomically swapping it into place.

## Build & Stage a Static Release Bundle

```bash
# 1. Consolidate the source packs into the 9 Schema v2 packs (dist/broad-packs/)
npm run packs:build

# 2. Validate and stage all 9 packs + packs-catalog.v1.json + SHA256SUMS.txt -> dist/pack-release/
npm run packs:stage

# Or stage just the globally recommended All foods pack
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

### Local / Tailscale HTTPS Testing
Serve `dist/pack-release` behind a valid HTTPS endpoint (for example Tailscale Serve or Caddy with TLS), then enter `https://<your-host>/packs-catalog.v1.json` in **Settings -> Packs -> Source**. Plain `http://` catalog URLs and pack asset URLs are rejected.
