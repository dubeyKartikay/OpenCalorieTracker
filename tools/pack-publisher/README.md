# Pack Publisher (`octpack-index/v1`)

Host-agnostic static publishing pipeline for OpenCalorieTracker `.octpack.sqlite` food packs.

## Why It Has Zero Host Lock-In

The app never talks to a GitHub API or any proprietary backend. It fetches a single static JSON file (`packs-catalog.v1.json`) and downloads `.octpack.sqlite` files over plain HTTP/HTTPS.

- **Relative URLs by default**: Each pack's `urls` entry defaults to its flat filename (for example `"india-curated.octpack.sqlite"`). The app resolves relative URLs against the catalog URL, so the exact same output folder works unchanged on:
  - **GitHub Releases** (`https://github.com/<owner>/<repo>/releases/latest/download/packs-catalog.v1.json`)
  - **Cloudflare R2 / AWS S3 / Backblaze B2** (`https://packs.example.com/packs-catalog.v1.json`)
  - **GitHub Pages / Netlify / Caddy / Nginx**
  - **Local / Tailscale LAN server** (`npx serve dist/pack-release`)
- **Multi-mirror failover**: Pass one or more `--mirror <base-url>` flags to embed fallback mirrors in each entry's `urls` array. If the primary host fails, the app automatically tries the next mirror.
- **Cryptographic integrity**: Every pack entry carries exact `size_bytes` and `sha256`. The app verifies both before SQLite ever opens the file, and validates FTS5 + `pack_meta` before atomically swapping it into place.

## Build a Static Release Bundle

```bash
# Stage all packs (3 recommended headline packs + 75 standalone regional cuisine packs)
node tools/pack-publisher/src/cli.mjs \
  --config tools/pack-publisher/pack-release.config.json \
  --out dist/pack-release

# Or stage only the 3 recommended headline packs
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
- `*.octpack.sqlite` — validated food pack databases
- `SHA256SUMS.txt` — standard checksums file

## Upload to Any Static Host

### GitHub Releases (current default)
```powershell
.\tools\pack-publisher\publish-github-release.ps1 -Tag packs-v2026.12.09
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
