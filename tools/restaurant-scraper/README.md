# Restaurant aggregator scraper

Collects dish-level menu data for Indian restaurant brands that do not publish nutrition on
their own website. The primary sources are public menu pages on magicpin, Swiggy, Uengage and
brand ordering sites. Output is a SQLite database plus JSONL/CSV for review and import.

This tool exists because the first-party source registry in
[`docs/INDIA_RESTAURANT_NUTRITION_SOURCES.md`](../../docs/INDIA_RESTAURANT_NUTRITION_SOURCES.md)
covers the chains that publish PDFs, but not the long tail. For the tail, aggregator listings
are the only public source of dish names, portions and — sometimes — calories.

## What it does

For each brand in `brands.seed.json`:

1. Fetches one or more public menu pages, honouring `robots.txt`, with a per-host delay and a
   7-day on-disk cache.
2. Extracts menu items and descriptions:
   - **magicpin**: parses the embedded `__NEXT_DATA__` catalog, which carries the full item
     description and price, not just the JSON-LD name.
   - **Uengage / SingleInterface**: parses menu cards (`.card`, `.card-title`, `.card-text`).
   - **Swiggy**: reads the `/dapi/menu/pl` JSON the outlet page loads, which carries per-dish
     descriptions (`Serving Size(gm/ml) - 350, Energy (kcal) - 164.55, ...`). A city page is a
     JS shell with no items, so seeds must be outlet URLs (`/menu/<restaurantId>` or
     `/restaurants/<slug>-<id>`). HTTP alone returns `202` with an empty body (AWS WAF); the
     browser engine is required.
   - **Zomato**: a DOM extractor exists, but Zomato's `robots.txt` disallows generic agents,
     so the crawler will report it as blocked. It does not bypass that.
   - **Generic**: finds nutrition-bearing paragraphs, walks up to the nearest heading or link,
     and records the item.
3. Parses nutrition labels in free text: `kcal`, `protein`, `carbs`, `fat`, `sat fat`,
   `trans fat`, `sugar`, `added sugar`, `fibre`, `sodium`, `cholesterol`, serving size and
   allergens.
4. Validates kcal against the Atwater equation (`4/4/9`) and flags mismatches.
5. Stores every row with `provenance = aggregator`, `source_url`, `fetched_at` and a
   confidence grade.

## Run

```powershell
npm --prefix tools/restaurant-scraper install
node tools/restaurant-scraper/src/cli.mjs crawl --out tools/restaurant-scraper/dist/run1
```

Useful variants:

```powershell
# one brand, one page
node src/cli.mjs crawl --out dist/bikanervala --brand bikanervala --max-pages 1

# a few brands, fresh fetch
node src/cli.mjs crawl --out dist/refresh --brand social,jumbo-king --refresh

# slower / more polite
node src/cli.mjs crawl --out dist/polite --delay 5000
```

Options:

| Option | Default | Meaning |
|---|---|---|
| `--brand all\|id,id` | `all` | Brands from the seed file |
| `--brands FILE` | `brands.seed.json` | Seed file path |
| `--max-pages N` | `4` | Maximum seed pages per brand |
| `--delay MS` | `2500` | Minimum delay between requests per host |
| `--timeout MS` | `30000` | Request timeout |
| `--retries N` | `2` | Retries on 429/5xx |
| `--refresh` | off | Ignore the 7-day cache |
| `--out DIR` | required | Output directory |

## Seed format

```json
{
  "brands": [
    {
      "id": "social",
      "name": "SOCIAL",
      "aliases": ["Social"],
      "segment": "Café bar, casual dining",
      "homeCity": "Bengaluru",
      "firstParty": "none",
      "notes": "Menu PDFs do not carry nutrition.",
      "seeds": [
        {
          "url": "https://magicpin.in/Mumbai/Andheri-West/Restaurant/Social-Versova/store/16671c2/delivery",
          "city": "Mumbai",
          "outlet": "Versova"
        }
      ]
    }
  ]
}
```

For magicpin, prefer a `/delivery` URL. The `/menu` page often exposes only JSON-LD names and
prices; the `/delivery` page carries the full item description. The crawler automatically tries
`/delivery` first when it sees a magicpin `/menu` URL, then falls back to the original.

## Swiggy

Swiggy is the highest-yield aggregator for dish-level nutrition in this dataset, but only when
the crawler is pointed at an outlet menu. Two helpers keep that manageable:

```powershell
# Find outlet IDs for one or more brands (search API, per city, name-matched)
node swiggy-resolve.mjs "Blue Tokai Coffee Roasters|delhi,gurugram,bengaluru" "Vaango|delhi,noida"

# Score the resolved outlets by item and nutrition coverage, pick the best seed
node swiggy-score.mjs dist/swiggy-outlets.json 2
```

`swiggy-resolve.mjs` writes `dist/swiggy-outlets.json`; pass `--merge` to add to an existing
file. `swiggy-score.mjs` writes `dist/swiggy-score.json` with `items`, `kcal` and `fullMacros`
per outlet.

Observed coverage (Dec 2026):

| Brand | Outlet | Items | With kcal | Full macros |
|---|---|---:|---:|---:|
| Blue Tokai Coffee Roasters | Sector 47, Gurugram | 163 | 112 | 110 |
| Blue Tokai Coffee Roasters | Janpath, New Delhi | 133 | 93 | 91 |
| Baskin Robbins | Residency Road, Bengaluru | 128 | 118 | 0 |
| Third Wave Coffee | Lavelle Road, Bengaluru | 186 | 94 | 0 |
| SOCIAL | Church Street, Bengaluru | 138 | 85 | 0 |
| Vaango | Laxmi Nagar, New Delhi | 16 | 13 | 0 |
| Tibb's Frankie | Bandra East, Mumbai | 27 | 9 | 0 |

Most brands carry no nutrition on Swiggy at all — their menu payload has names and prices but
no macro text. Swiggy `robots.txt` allows `/`, so these runs work in the default robots-aware
mode; only Zomato needs `--ignore-robots`.

Across the 24 gap brands, the full browser run produced **2,476 items, 727 with kcal, 209 with
full macros, and a 602-row deduped catalogue (166 with full macros)**. Swiggy accounts for 523 of
the kcal rows and 200 of the 209 full-macro rows; the rest is magicpin (196 kcal rows) and Zomato
(8, Bikanervala).

```powershell
node src/cli.mjs crawl --out dist/swiggy --brand blue-tokai,baskin-robbins `
  --engine browser --browser edge --max-pages 4
```

## Output

Under `--out`:

- `restaurant-scrape.sqlite` — `brands`, `sources`, `items`, `runs`.
- `items.jsonl` — one JSON object per item, including parsed nutrition and flags.
- `review.csv` — spreadsheet-friendly export with the same columns.
- `summary.json` — per-brand coverage and source status.
- `report.md` — human-readable coverage report and review queue.
- `cache/` — raw HTML and metadata, keyed by URL hash.

### Item fields

| Group | Fields |
|---|---|
| Identity | `brand_id`, `source_url`, `platform`, `city`, `outlet`, `section`, `name`, `description`, `price` |
| Portion | `serving_description`, `serving_grams` |
| Energy | `kcal`, `kcal_source` (`published`, `calculated`, `converted_from_kj`) |
| Macros | `protein_g`, `carbs_g`, `sugar_g`, `added_sugar_g`, `fat_g`, `sat_fat_g`, `trans_fat_g`, `fibre_g` |
| Micros | `sodium_mg`, `cholesterol_mg` |
| Allergens | `allergens_json` (`raw` + normalised list) |
| Quality | `basis` (`per_serve`, `per_100g`), `confidence` (`high`, `medium`, `low`), `flags_json` |
| Provenance | `provenance`, `fetched_at` |

Flags include:

- `atwater_mismatch:<pct>` — published kcal differs from `4p + 4c + 9f` by more than 25% or
  80 kcal.
- `kcal_calculated_from_macros` — no published kcal; derived from macros.
- `basis_per_100g` — values are per 100 g, not per serve.
- `serving_unit_ambiguous` — the source says `ml/gm` or omits the unit.
- `kcal_converted_from_kj` — only kJ was published.

## Stealth mode

The default client is polite and robots-aware. For sources the operator is authorized to
access, the client can run in an open mode with a browser-grade request profile:

```powershell
# HTTP only, ignore robots.txt
node src/cli.mjs crawl --out dist/open --ignore-robots --engine http

# HTTP first, headless Edge fallback for JS/challenge pages
node src/cli.mjs crawl --out dist/open-browser --ignore-robots --engine auto --browser edge

# Force the browser for every page
node src/cli.mjs crawl --out dist/rendered --ignore-robots --engine browser --browser edge

# Rotate through a proxy list on 403/429
node src/cli.mjs crawl --out dist/proxied --ignore-robots --proxy-file proxies.txt
```

What the open mode adds:

- **Browser profile** — a Chrome/Edge user agent, matching `Sec-Ch-Ua`, `Sec-Fetch-*`,
  `Accept-Language`, `Upgrade-Insecure-Requests` and `Referer` headers from `src/profiles.mjs`.
- **Cookie jar** — captures `Set-Cookie` per host and domain, re-sends it on later requests,
  and supports `--warmup` to seed cookies from the host root.
- **Proxy pool** — `--proxy` for one proxy, `--proxy-file` for a rotation list; a proxy is
  marked bad on 403/429/5xx and skipped until the pool resets.
- **Headless browser** — `playwright-core` drives installed Edge or Chrome. It blocks images,
  fonts and media, masks `navigator.webdriver`, captures JSON menu responses, and falls back
  to rendered HTML. No Playwright browser download is required if Edge/Chrome is installed.
- **Challenge detection** — `Access Denied`, `Just a moment`, `Attention Required`, CAPTCHA
  and HTTP 403/429/503 are detected and recorded in the `sources` table.
- **Jitter and backoff** — request spacing is randomized; 429/5xx retries use `Retry-After`
  when present.

`--ignore-robots` is a deliberate switch, not the default. The report records
`robots_mode = ignore` in the run row so the provenance is explicit.

## Design notes

- **Robots first by default.** `src/http.mjs` fetches and caches `robots.txt`, applies the
  wildcard group, and refuses disallowed paths. `--ignore-robots` disables that check for
  authorized sources. Zomato is the main example: its wildcard group disallows all generic
  agents, but its public menu HTML is readable and carries macros for some outlets.
- **Cache first.** A page is fetched once per week unless `--refresh` is passed. This keeps the
  crawl reproducible and polite.
- **One row per item per outlet.** The unique key is a hash of brand + source URL + name +
  description + section. The same dish at two outlets is two rows until a later dedupe pass.
- **No OCR.** Image-only menus are skipped. If a chain publishes only menu images, add an OCR
  step or transcribe the card manually.
- **Aggregator data is indicative.** Magicpin, Swiggy and Zomato carry restaurant-supplied or
  estimated values. Do not treat a row as lab-analysed. The report surfaces a review queue.

## Tests

```powershell
npm --prefix tools/restaurant-scraper test
```

The tests cover the real text formats seen in the wild: Paradise (`Carbs 82.98g`), magicpin
(`Energy (kcal) 283`), Zomato (`Carbohydrate-grams/miligrams`), Mad Over Donuts
(`Calories -1209 kcal`), CCD (`Serving Size(gm/ml) - 350`), Barista (`490 kcal | protein ...`),
McDonald's (`Energy (kCal)`), per-100 g labels, calculated kcal and Atwater mismatches.

## Adding coverage

1. Add a seed URL for each new brand or outlet. For magicpin, use the `/delivery` page.
2. Run the brand alone and inspect `report.md`. If `with_nutrition` is zero, the listing has no
   nutrition text; keep the item names for the catalogue but do not expect calories.
3. For Swiggy, use an outlet URL (`/menu/<restaurantId>` or `/restaurants/<slug>-<id>`), not a
   city page. City pages list outlets but not menu items. Resolve IDs with
   `node swiggy-resolve.mjs "Brand|city,city"` and rank them with
   `node swiggy-score.mjs dist/swiggy-outlets.json 2` before adding a seed.
4. For chains with a Uengage site, use the outlet `Home` URL; the cards carry descriptions.
5. Zomato `/order` or `/menu` pages can carry macros for some outlets. Use
   `--ignore-robots --engine auto` with the browser fallback; if the page is a login wall or
   an image menu, the report will show zero items.
6. If a source is image-only, add the outlet to a manual/OCR queue rather than guessing values.

## Legal and operational

- Use public pages, no login, no paywall bypass, no CAPTCHA solving.
- Keep the delay at 2.5 s or higher per host; this is a research dataset, not a race.
- Do not redistribute cached HTML or source PDFs. Facts can be stored; the source page's
  arrangement and images may be protected.
- Record `source_url` and `fetched_at` on every row. Menus and prices change.
