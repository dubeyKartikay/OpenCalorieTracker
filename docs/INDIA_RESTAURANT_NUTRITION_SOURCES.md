# India restaurant nutrition sources

Research date: 2026-12-02

Brands operating in India that publish official calorie and nutrition data for their menu.
This is a source registry for the restaurant database, not a food pack. Each entry records
what the brand publishes, on what basis, in what format, and where.

## Legend

**Data grade**

- **A** — full nutrition: energy + protein + carbohydrate + fat + saturated fat + sugars +
  sodium, usually fibre/cholesterol/trans fat and allergens too.
- **B** — energy + most macros, but missing some fields or inconsistent across the menu.
- **C** — energy (kcal) only, sometimes with allergens; useful for calorie tracking but not
  macro tracking.

**Basis**

- `serve` — values for the item as sold.
- `100 g` — values per 100 g; must be multiplied by portion weight.
- `slice` — values per slice; pizza chains often publish both slice and whole-pizza data.
- `portion` — values for a declared portion weight, which may be a sharing portion.

**Provenance**

- `own` — brand website or brand-hosted PDF.
- `brand-platform` — brand's own ordering platform (EatSure, Uengage, brand app).
- `aggregator` — restaurant-supplied data surfaced only on Swiggy, Zomato or magicpin.
  Treat as lower confidence; the platforms themselves call it indicative.

## Tier 1 — National and international QSR / café chains

These are the highest-value sources: structured, full-menu, and usually refreshed annually.

| Brand | Segment | Grade | Basis | Published fields | Source |
|---|---|---|---|---|---|
| McDonald's India (2022 guide, stored as CPRL) | Burgers, QSR | A | serve | Energy, protein, fat, sat fat, trans fat, carbs, sugars, sodium, allergens | [Nutrition page](https://mcdindia.com/nutritional-information/) · [CPRL PDF](https://mcdindia.com/wp-content/uploads/2022/07/product-nutritional-information_cprl_complete-menu.pdf) |
| McDonald's India (2025 guide, stored as HRPL) | Burgers, QSR | A | serve | Same as above, separate menu and booklet | [Nutrition page](https://mcdindia.com/nutritional-information/) · [2025/26 PDF](https://mcdindia.com/wp-content/uploads/2025/12/product-nutritional-information-bookletpdf.pdf) |
| KFC India | Fried chicken, QSR | A | serve | Portion weight, servings, energy, carbs, protein, fat, trans fat, MUFA, PUFA, sat fat, sugar, sodium, allergens, MSG/caffeine flags | [Nutrition booklet V6, Mar 2026](https://about.kfc.co.in/assets/files/nutrition-booklet.pdf) · [Menu with kcal](https://online.kfc.co.in/menu) |
| Burger King India | Burgers, QSR | A | serve | Energy, carbs, protein, fat, sat fat, trans fat, sugar, sodium, allergens | [Nutrition chart, Feb 2026](https://d1rgpf387mknul.cloudfront.net/1771400941pdfNI18Feb26pdf) |
| Domino's India | Pizza, QSR | A | serve / slice | Energy, protein, carbs, sugar, fat, sat fat, trans fat, sodium; 33 pizzas × crust/size, sides, beverages | [Nutrition page](https://m.dominos.co.in/jfl-discovery-ui/en/pwa/nutritional-info) · [PDF](https://carbon-v2.ipsator.com/static/assets/dominos/dominos-nutritional-information.pdf) |
| Pizza Hut India | Pizza, QSR | A | serve / slice | Full nutrition and allergen guide, 17 pages | [Nutrition page](https://www.pizzahut.co.in/nutrition/) · [PDF](https://www.pizzahut.co.in/order/pdfs/in/nutritionals.6875af05163a32efc1bd637ee7bdfab4.pdf) |
| Subway India | Sandwiches, QSR | A | serve | Energy, protein, fat, sat fat, carbs, sugar, sodium, allergens; breads, proteins, sauces, vegetables, subs, salads, rice bowls, sides, drinks | [Allergen & nutrition chart, Aug 2026](https://qnet.blob.core.windows.net/central/Nutritional%20Allergen%20Chart%20-%20August%202026%20-%201786080088269.pdf) |
| Taco Bell India | Mexican, QSR | A | serve | Energy, macros, allergens | [Nutrition page](https://www.tacobell.co.in/nutritional-info) · [PDF, Nov 2025](https://www.tacobell.co.in/pub/media/pdf/NI_Sheet_Final_v1_23-11-2025_OG_Taco.pdf) |
| Popeyes India | Fried chicken, QSR | A | serve | Brand publishes a "Nutritional and allergen chart" | [Popeyes India](https://www.popeyes.in/) (footer link) |
| Starbucks India (Tata Starbucks) | Coffee, café | A | serve | Full food and beverage nutrition guide | [PDF](https://www.starbucks.in/assets/pdf/TATA%20Starbucks_NI_Guide_Food_and_Bev.pdf) · [Menu](https://www.starbucks.in/menu-list) |
| Costa Coffee India | Coffee, café | A | serve | Full food and beverage nutrition and allergen guide, Oct 2026 | [Nutrition page](https://www.costacoffee.in/behind-the-beans/nutrition-and-wellbeing) · [PDF](https://www.costacoffee.in/docs/F-B-ANI-Guide-01.10.2026.pdf) |
| Tim Hortons India | Coffee, café | B | serve | Calories for food and beverages, with some macro fields | [Food list](https://timhortonsindia.com/Nutritional-Information-for-Food-List) · [Beverage list](https://timhortonsindia.com/Nutritional-Information-for-Beverages-List) |
| Café Coffee Day (CCD) | Coffee, café | B | serve | Serving size, energy, allergens; official nutrition page and allergen lists | [Nutrition page](https://www.cafecoffeeday.com/cafe-menu/nutritional-info) |
| Barista | Coffee, café | C | serve | Calories on delivery menu; some items show protein/carbs/fat | [Barista](https://www.barista.co.in/) · menu listings on Swiggy/Zomato |
| Chai Point | Tea, café | C | serve | Calories and allergens per item on delivery menu; airport menu PDF with kcal | [Menu](https://www.chaipoint.com/menu) · [Airport menu PDF](https://www.hyderabad.aero/uploads/Chai_Point_c66370ae51.pdf) |
| Wow! Momo | Momos, QSR | C | serve | Per-serving calories on each official outlet page; some items show protein | [Official outlet example](https://restaurants.wowmomo.com/) |
| Theobroma | Bakery, café | A | serve / 100 g | Energy, carbs, sugars, added sugar, protein, fat, sat fat, trans fat, cholesterol, sodium, allergens | [Nutrition page](https://theobroma.in/nutritional-information) · [PDF, Jun 2026](https://theobroma.in/assets/wla_new/theobroma/downloads/nutrition-guide.pdf) |
| Mad Over Donuts | Donuts, dessert | B | serve | Calories, protein, fat, carbs, sugar per item, restaurant-supplied on delivery platforms | [MOD](https://madoverdonuts.com/) · EatSure/Swiggy/Zomato listings |

## Tier 2 — Indian QSR, pizza, burger and biryani chains

| Brand | Segment | Grade | Basis | Published fields | Source |
|---|---|---|---|---|---|
| Burger Singh | Burgers, QSR | A | serve | Energy, protein, carbs, fat, fibre, sugar, cholesterol, sat/sat/trans fat, sodium, allergens | [Nutrition chart 2025](https://www.burgersinghonline.com/wp-content/uploads/2025/10/BS-NUTRITION-VALUES-2025.pdf) |
| La Pino'z Pizza | Pizza, QSR | B | 100 g | Energy, protein, fat, carbs, sugar on every product page; large menu | [Veg pizzas](https://lapinozpizza.in/products/veg-pizza) · [Non-veg pizzas](https://lapinozpizza.in/products/non-veg-pizza) · [Sides](https://lapinozpizza.in/products/sides) |
| Smokin' Joe's Pizza | Pizza, QSR | B | serve | Per-serve energy, protein, carbs, fat, plus allergens, restaurant-supplied on delivery listings | [Menu](https://www.smokinjoespizza.com/pizza.html) · magicpin/Uengage listings |
| Rolls Mania | Rolls, QSR | A | serve | Nutritional value PDF and allergen PDF | [Nutrition PDF](https://www.rollsmania.com/assets/RM%20Nutritional%20Value%20A4.pdf) · [Allergens PDF](https://www.rollsmania.com/assets/Allergens%20Info.pdf) |
| Biryani by Kilo | Biryani, delivery | C | serve | Serving size, servings per portion, calories, allergens on every menu item | [Menu](https://biryanibykilo.com/menu) |
| Paradise Biryani | Biryani, Hyderabad | B | serve | Carbs, fat, protein, kcal, allergens on many menu items, restaurant-supplied via delivery listing | [Paradise](https://www.paradisefoodcourt.in/) · magicpin/Uengage listing |
| Barbeque Nation | Buffet, casual dining | A | 100 g | 356 items: energy, protein, fat, sat fat, trans fat, carbs, total sugar, added sugar, fibre, calcium, sodium, iron, allergens | [Nutrition PDF](https://www.barbequenation.com/documents/nutrition-information.pdf) |
| Absolute Barbecues | Buffet, casual dining | A | 100 g | 91 items: energy, carbs, protein, fat, allergens | [Nutrition PDF](https://www.absolutebarbecues.com/pdf/nutrition.pdf) |
| PizzaExpress India | Pizza, casual dining | A | portion / 100 g | Energy, carbs, protein, fat, sugar, sodium, allergens; per portion and per 100 g | [Nutrition matrix, Oct 2024](https://pizzaexpress.in/wp-content/uploads/2025/02/PE-Nutritional-Allergen-matrix_Oct_2024.pdf) |
| Chili's India | American, casual dining | A | serve | Full nutrition and allergen guide | [Nutrition & allergen page](https://www.chilis.in/menu-nutritional-and-allergen-info/) |
| Punjab Grill | North Indian, fine dining | C | portion | Per-dish energy kcal, portion weight, allergens, in outlet menu PDFs | [Menu](https://punjabgrill.in/punjab-grill-menu) · [Example PDF](https://cdn.prod.website-files.com/66fd8d0407c9b80c96a90411/679146f15d25e0cb949747ac_Punjab%20grill%20menu.pdf) |
| Mainland China / Asia Kitchen | Chinese, casual dining | C | portion | Per-dish weight, kcal, allergens on the menu page | [Menu](https://www.mainlandchina.in/menu) |

## Tier 3 — Cloud kitchens and health-first brands

| Brand | Segment | Grade | Basis | Published fields | Source |
|---|---|---|---|---|---|
| EatFit (Curefoods) | Healthy bowls, cloud kitchen | B | serve | Calories, protein, carbs, fat; every dish nutrition-labelled, menu rotates | [Menu](https://www.eatfit.in/index.php/menu/) · [Brand page](https://www.curefoods.in/pages/eatfit) |
| Faasos (Rebel Foods) | Wraps, rolls | A | serve | Nutrition PDF plus per-dish data in app/site | [Faasos nutrition PDF](https://carbon-v2.ipsator.com/static/assets/rebel/Faasos_NI_v1.pdf) · [Faasos](https://faasos.com/) |
| Behrouz Biryani (Rebel Foods) | Biryani | B | serve | Per-dish calorie counts; FAQ states calorie count is calculated at final cooked state | [Behrouz](https://behrouzbiryani.com/) · [FAQ](https://www.behrouzbiryani.com/faq) |
| Ovenstory (Rebel Foods) | Pizza | B | serve | Per-dish nutrition in brand app/site; some items show kcal only | [Ovenstory](https://www.ovenstory.in/) · [FAQ](https://www.ovenstory.in/faq) |
| Firangi Bake (Rebel Foods) | Baked pasta, Mexican | B | serve | Per-dish nutrition in brand app/site | [Firangi Bake](https://firangibake.com/) |
| The Good Bowl (Rebel Foods) | Rice bowls | B | serve | Per-dish nutrition in brand app/site | [Rebel Foods](https://www.rebelfoods.com/) |
| LunchBox (Rebel Foods) | Thalis, meals | B | serve | Per-dish nutrition in brand app/site | [Rebel Foods](https://www.rebelfoods.com/) |
| Mandarin Oak (Rebel Foods) | Chinese | B | serve | Per-dish nutrition in brand app/site | [Rebel Foods](https://www.rebelfoods.com/) |
| Sweet Truth (Rebel Foods) | Desserts | B | serve | Per-item nutrition; a nutrition label PDF exists | [Sweet Truth label PDF](https://static1.squarespace.com/static/657b930f03e2cd20d33ab6ad/t/66d6a415e354cf6ab3e2e706/1725342741961/Sweet+Truth+-+Nutrition+Label.pdf) |
| The Biryani Life (Rebel Foods) | Biryani | B | serve | Per-dish nutrition in brand app/site | [Rebel Foods](https://www.rebelfoods.com/) |

## Metro-origin local chains that publish

These are not national, but they are metro-born chains with real published data. They are the
closest thing to "popular local restaurants" that publish.

| Brand | Home city | Segment | Grade | Source |
|---|---|---|---|---|
| Theobroma | Mumbai | Bakery, café | A | [Nutrition PDF](https://theobroma.in/assets/wla_new/theobroma/downloads/nutrition-guide.pdf) |
| Smokin' Joe's | Mumbai | Pizza | B | [Menu](https://www.smokinjoespizza.com/pizza.html) · delivery listings |
| Punjab Grill | Delhi NCR | North Indian fine dining | C | [Menu PDFs](https://punjabgrill.in/punjab-grill-menu) |
| Mainland China | Kolkata | Chinese | C | [Menu](https://www.mainlandchina.in/menu) |
| Paradise Biryani | Hyderabad | Biryani | B | [Paradise](https://www.paradisefoodcourt.in/) · delivery listings |
| Barbeque Nation | Bengaluru | Buffet | A | [Nutrition PDF](https://www.barbequenation.com/documents/nutrition-information.pdf) |
| Biryani by Kilo | Gurugram | Biryani | C | [Menu](https://biryanibykilo.com/menu) |
| Wow! Momo | Kolkata | Momos | C | [Official outlet pages](https://restaurants.wowmomo.com/) |
| EatFit | Bengaluru | Healthy bowls | B | [Menu](https://www.eatfit.in/index.php/menu/) |
| Chai Point | Bengaluru | Tea, café | C | [Menu](https://www.chaipoint.com/menu) · delivery listings |

## Regulatory source of record

FSSAI requires food service establishments with a central licence or 10 or more outlets to
display, against each menu item:

- calorific value in kcal per serving **and** serving size;
- allergen information;
- veg / non-veg logo;
- the reference line "An average active adult requires 2,000 kcal energy per day, however,
  calorie needs may vary".

Detailed nutritional information must be provided on request in booklets, handouts or on the
establishment's website. E-commerce food business operators must carry the same information.
Compliance applies from 1 July 2022; a 25% deviation is tolerated on nutrition declarations.

Sources:

- [FSS (Labelling and Display) Regulations 2020, consolidated](https://fssai.gov.in/docs/food-law/regulations/Comp_Labelling%20Display_Version%20VIII_09_09_2025.pdf)
- [FSSAI guidance note on menu labelling](https://fssai.gov.in/docs/citizen/smart-consumer/guidence-notes/Guidance_Note_Labelling_23_02_2022.pdf)
- [FSSAI FAQ on display of information](https://fssai.gov.in/upload/uploadfiles/files/FAQ-%20Display%20of%20Information.pdf)

Practical consequence: any chain with 10+ outlets should have calorie data on its printed menu
even if it has no nutrition page. For the long tail, the menu card is the source, not the web.

## Aggregator fallbacks

Use these only when the brand has no first-party data, and store a provenance flag.

| Platform | What it exposes | Caveat |
|---|---|---|
| Zomato | "Healthy Mode" nutrition view; calories and some macros per dish | Restaurant-supplied or estimated; coverage varies by city and outlet |
| Swiggy | Per-dish kcal, protein, carbs, fat and sugar in the item description for outlets that fill it in; plus "EatRight" / "High Protein" / "Low Cal" tags | Restaurant-supplied; the platform says values are indicative. Coverage is per outlet and often zero |
| magicpin | Restaurant-supplied macros in menu descriptions for some chains | Inconsistent, sometimes stale |
| EatSure | Rebel Foods' own multi-brand platform; per-dish nutrition for Rebel brands | Brand-platform, better provenance than a third-party aggregator |

## Verified gaps — no first-party dish-level nutrition

No brand website or published PDF carries dish-level nutrition for these. Several do carry
per-dish values on delivery platforms; see "Aggregator scrape for the gap brands" below and the
coverage table there before writing one off.

- Saravana Bhavan — no nutrition page; blog-level estimates only.
- Sagar Ratna — no dish-level nutrition; blog gives approximate calories for a few dishes.
- Goli Vada Pav — no nutrition page.
- Jumbo King — no nutrition page.
- Tibbs Frankie — no nutrition page.
- Biryani Blues — no nutrition page.
- Cafe Delhi Heights — menu PDFs without nutrition.
- SOCIAL (Impresario) — menu PDFs without nutrition.
- Pirates of Grill — menu without nutrition.
- Hard Rock Cafe India — US menus carry calories; no India-specific nutrition guide found.
- Nando's India — global nutrition guides exist; no India-specific guide found.
- TGI Fridays India — no India-specific nutrition guide found.
- Papa John's India — the previously linked nutrition PDF covers the UK market.
- Bikanervala — packaged products carry labels; dine-in menu has no published nutrition.
- Haldiram's — packaged products carry labels; dine-in menu has no published nutrition.
- Baskin Robbins India — product pages list ingredients, not nutrition.
- Krispy Kreme India — no India nutrition page found (India operations now under Curefoods).
- Dunkin' India — no India nutrition page found.
- Third Wave Coffee — blog-level calorie content, not item-level nutrition.
- Blue Tokai — no item-level nutrition.
- Chaayos — packaged tea products have nutrition; café menu does not.
- Chai Kings — no nutrition page.
- Vaango — no nutrition page.
- Dosa Plaza — no nutrition page.
- Kailash Parbat — calories appear on some international delivery menus, not India.

## Build notes

1. **Keep both McDonald's nutrition guides.** The imported CPRL and HRPL labels identify the
   2022 and 2025 guides respectively. Both PDFs are hosted on mcdindia.com.
   [HRPL operates in West and South India](https://mcdonaldsindia.com/our_story.html),
   but the second PDF's operator is unconfirmed. Display guide years until verified.
2. **Normalise the basis before comparing.** Absolute Barbecues and La Pino'z report per 100 g.
   Barbeque Nation gives a serving size in each row. McDonald's, KFC, Burger King, Subway, Taco Bell
   and Starbucks are per serve. Domino's and Pizza Hut mix per-slice and per-pizza. Store
   `basis`, `serving_grams` and `serving_description` separately; never infer one from another.
3. **Keep the portion description.** "Serves 1–2", "1/2 kg", "regular", "medium" and
   "sharing" are part of the item identity. Two rows with the same dish name but different
   portion are not duplicates.
4. **Capture source date and URL.** Menus change quarterly. A calorie value without a date is
   not auditable. Store `source_url`, `source_date`, `retrieved_at` and a content hash.
5. **Preserve allergens as declared.** Distinguish "contains" from "may contain". Do not
   collapse them into one boolean.
6. **Expect image PDFs.** Several booklets are designed, not tagged. Plan for table extraction
   plus OCR, and keep a page-number reference for every row so a human can verify.
7. **FSSAI tolerance is ±25%.** Published values are not lab-exact per batch. Do not treat a
   small mismatch between two sources as an error.
8. **Aggregator values are lower confidence.** Swiggy, Zomato and magicpin carry
   restaurant-supplied or estimated values. Store `provenance = aggregator` and do not let
   them overwrite first-party rows without review.
9. **Regional menus differ.** Pizza Hut, KFC, Domino's and McDonald's run different menus by
   region. Outlet-level collection is needed for full coverage; brand-level PDFs are a good
   first pass.
10. **Check the terms of the source.** Prefer downloading public PDFs at a polite rate over
    scraping logged-in pages. Facts are facts, but the PDF's arrangement and images may be
    protected; do not redistribute the source files.

## Aggregator scrape for the gap brands

The brands in the "Verified gaps" section are covered by a separate scraper:
`tools/restaurant-scraper`. It reads `brands.seed.json`, fetches public menu pages from
magicpin, Swiggy, Uengage and brand ordering sites, extracts item descriptions, parses any
nutrition text, and writes a SQLite database plus JSONL/CSV.

- The default client respects `robots.txt`. `--ignore-robots` disables that check for
  authorized sources and enables a browser-grade request profile. Bikanervala's macros were
  captured this way: 8 items, 5 with full macros, from a Zomato outlet page.
- The browser fallback uses installed Edge or Chrome through `playwright-core`; it captures
  rendered HTML and JSON menu responses, and records any challenge page in the `sources` table.
- Magicpin's `/delivery` pages carry the structured catalog with descriptions; `/menu` pages
  often expose only JSON-LD names and prices. The crawler tries `/delivery` first.
- Output is marked `provenance = aggregator` and includes a confidence grade and an Atwater
  consistency flag. Review `report.md` before importing.

### Swiggy: outlet-level only

Swiggy is the best aggregator source for this dataset, but the URL shape matters:

- A city page (`/city/<city>/<slug>`) is a JS shell. HTTP returns `202` with an empty body, and
  even the rendered DOM has no menu items. **City pages are useless as seeds.**
- An outlet URL works: `/menu/<restaurantId>` redirects to
  `/city/<city>/<slug>-rest<id>` and loads
  `/dapi/menu/pl?page-type=REGULAR_MENU&complete-menu=true&lat=..&lng=..&restaurantId=<id>`.
- Direct HTTP to that endpoint returns `202`/`403` (AWS WAF). The browser engine is required;
  it captures the JSON response, which is the clean source. The rendered DOM duplicates items,
  so JSON wins when it is available.
- Nutrition lives in the item `description`, not in a macro object:
  `Serving Size(gm/ml) - 350, Energy (kcal) - 164.55, Contains Milk` or
  `200 ml | Hot water and espresso. [Energy: 23 kcal, Protein: 1.31g, ...]`.
- `robots.txt` allows `/` (it disallows `/cart`, `/checkout`, `/product`), so Swiggy runs work in
  the default robots-aware mode.

Find and rank outlet IDs before adding seeds:

```powershell
node swiggy-resolve.mjs "Blue Tokai Coffee Roasters|delhi,gurugram,bengaluru" "Vaango|delhi,noida"
node swiggy-score.mjs dist/swiggy-outlets.json 2
```

Per-outlet yield (Dec 2026), from `swiggy-score.mjs`:

| Brand | Outlet | Items | With kcal | Full macros |
|---|---|---:|---:|---:|
| Blue Tokai | Sector 47, Gurugram | 163 | 112 | 110 |
| Blue Tokai | Janpath, New Delhi | 133 | 93 | 91 |
| Baskin Robbins | Residency Road, Bengaluru | 128 | 118 | 0 |
| Third Wave Coffee | Lavelle Road, Bengaluru | 186 | 94 | 0 |
| SOCIAL | Church Street, Bengaluru | 138 | 85 | 0 |
| Vaango | Laxmi Nagar, New Delhi | 16 | 13 | 0 |
| Tibb's Frankie | Bandra East, Mumbai | 27 | 9 | 0 |

Everything else checked (Saravana Bhavan, Sagar Ratna, Jumboking, Biryani Blues, Cafe Delhi
Heights, Pirates of Grill, Hard Rock Cafe, Nando's, TGI Fridays, Bikanervala, Haldiram's,
Krispy Kreme, Dunkin', Chaayos, Chai Kings, Dosa Plaza, Kailash Parbat, Goli Vada Pav) carries
names and prices but no nutrition in the Swiggy payload. Swiggy coverage is per outlet and per
brand; there is no platform-wide nutrition layer to harvest.

Run it with:

```powershell
npm --prefix tools/restaurant-scraper install
node tools/restaurant-scraper/src/cli.mjs crawl --out tools/restaurant-scraper/dist/run1
node tools/restaurant-scraper/src/aggregate.mjs tools/restaurant-scraper/dist/run1

# open mode with the browser fallback
node tools/restaurant-scraper/src/cli.mjs crawl --out tools/restaurant-scraper/dist/open `
  --ignore-robots --engine auto --browser edge
```

Current full run (24 gap brands, up to four outlets each, browser engine):

| Metric | Result |
|---|---:|
| Menu items | 2,476 |
| Items with kcal | 727 |
| Items with full macros | 209 |
| Deduped catalogue rows | 602 |
| Catalogue rows with full macros | 166 |
| Brands with nutrition | 9 of 24 |

Swiggy supplies **523 of the 727 kcal rows and 200 of the 209 full-macro rows**. Blue Tokai alone
is 160 catalogue rows, 157 with complete protein/carbs/fat, all per serve with a stated volume.
The remaining kcal rows come from magicpin (196) and Zomato (8, Bikanervala).

Nutrition-bearing brands: Blue Tokai (205 kcal rows, 201 full-macro), Baskin Robbins (172),
Third Wave Coffee (145), SOCIAL (135), Jumboking (37), Vaango (13), Tibb's Frankie (9),
Bikanervala (8, five full-macro), Dunkin' (4, full-macro). The other 15 brands produced menu
names, descriptions and prices but no calories on any reachable page.

### Exhausting the aggregators

Three sweeps were run against the 15 brands that had no nutrition:

- **Zomato**, 8 outlets across 7 brands, browser engine, open mode. Only Bikanervala carries macro
  text (32 kcal mentions on one outlet). Saravana Bhavan, Sagar Ratna, Goli Vada Pav, Biryani
  Blues, Cafe Delhi Heights all render menus with zero calories. Zomato has no platform-level
  nutrition layer; it only shows what the restaurant typed into the dish description.
- **Swiggy outlet variance**, 31 outlets across all 15 brands. Every outlet of every brand came
  back with zero nutrition except Chaayos (one row). Nutrition is per outlet, but these brands
  simply do not fill the field.
- **magicpin**, already covered in the crawl; no additional nutrition for these brands.

Conclusion: the aggregator route is exhausted for the remaining brands. Pushing further only
adds menu names and prices.

### Brand documents (`tools/brand-docs`)

For chains whose Indian site publishes nothing, the global brand document is the last
brand-authored source. It is a separate tier:

| Brand | Document | Region | Rows | Full macros |
|---|---|---|---:|---:|
| Nando's | Nutritionals + Allergens, Jun 2025 | US | 88 | 88 |
| TGI Fridays | Nutrition & Allergen, Feb 2026 | US | 234 | 234 |
| Chaayos | RGIA airport menu | IN | 27 | 0 (kcal only) |

Rows carry `source_scope = brand-global` (Nando's, TGI) or `brand-menu` (Chaayos) plus `region`.
They are not Indian menu data for the global rows — the recipes and portions differ — so they must
not be merged into the aggregator tier without the label. Rows failing the Atwater check by more
than 40% are quarantined to `dist/review.jsonl`.

Rejected documents: **Hard Rock Cafe** (US menu has calories, no macros; Indian menu has neither),
**Krispy Kreme India** (products and prices only; UK/AU books describe different recipes),
**Haldiram's** (product pages carry copy-pasted identical nutrition blocks across unrelated
items), **Nando's India** (two-page flyer, no nutrition).

### OCR

`tools/brand-docs` can render image-only PDFs (`pdf-to-img`) and OCR them (`tesseract.js`).
The blocker is the source, not the engine: printed menu cards for Sagar Ratna, Saravana Bhavan,
Haldiram's and Biryani Blues were photographed and checked — they print **prices only**, with no
kilocalorie column. OCR on them produces item names and rupee values, nothing to ingest.

The exception is airport concession menus. Chaayos' RGIA menu is calorie-labelled for every
beverage, which is where its 27 rows come from. Airport menus are worth checking per brand before
concluding that no printed calories exist.

### Coverage

| Tier | Brands | Notes |
|---|---:|---|
| Aggregator (`provenance = aggregator`) | 9 | Swiggy, magicpin, Zomato |
| Brand-global (`source_scope = brand-global`) | 2 | Nando's, TGI Fridays |
| Brand menu (`source_scope = brand-menu`) | 1 | Chaayos airport menu |
| **Total with nutrition** | **12 of 24** | 951 catalogue rows |

Still uncovered (12): Saravana Bhavan, Sagar Ratna, Goli Vada Pav, Biryani Blues, Cafe Delhi
Heights, Pirates of Grill, Hard Rock Cafe, Haldiram's, Krispy Kreme, Chai Kings, Dosa Plaza,
Kailash Parbat. None of them publishes dish-level nutrition in India, the aggregators carry none
for them, and their printed menus print prices without calories. Covering these requires an
explicitly estimated tier built from portion sizes and composition tables.

### App pack

`tools/restaurant-pack` compiles the cleaned catalogue into
`assets/packs/indian-restaurants.octpack.sqlite` is the **Indian restaurants** pack. Version
`2026.12.03.2` has 3,994 foods from 19 brands and 3,664 portion units. Import it in the app from
Settings → Import .octpack.sqlite file.

First-party sources in the pack include McDonald's CPRL, McDonald's HRPL, KFC,
Burger King, Subway, Taco Bell, Pizza Hut, PizzaExpress, La Pino'z, Starbucks,
Barbeque Nation, Absolute Barbecues, Theobroma, Rolls Mania, Faasos, Tim Hortons and Domino's.
Domino's publishes separate tables for energy, protein, carbs and fat. The pack combines those
tables and shows the number of slices in a pizza serving. Pizza Hut entries with a published
slice count offer a slice unit. KFC multi-serving orders use the calories and weight of the
full order. PizzaExpress and Subway are read from their original PDF table layout.

The pack requires published calories, protein, carbs and fat for the Indian market. Estimates
and foreign-market nutrition guides remain in the research inputs. The release check includes
112 entries sampled across all 19 brands and additional regressions for specific parser defects.

Source priority when the same dish appears twice: `brand-first-party` > `brand-menu` >
`aggregator`. The build excludes materially conflicting calories at the same source priority
when the entries have the same name, serving and basis.

The app's nutrient profile requires numeric values for kcal, protein, carbs and fat. Some
source rows lack enough information for those fields or have contradictory values. They remain
available in the research catalogue and are excluded from the app pack.

## Suggested ingestion order

Highest yield per hour:

1. Barbeque Nation (356 items, one PDF, per 100 g).
2. Subway India (all components, one PDF).
3. Pizza Hut India (17-page PDF).
4. McDonald's India (two booklets).
5. KFC India (booklet + menu kcal).
6. Burger King India (one PDF).
7. Domino's India (page/PDF + sides).
8. Theobroma (one PDF, per serve + per 100 g).
9. Absolute Barbecues (91 items, per 100 g).
10. La Pino'z (per-product pages, large menu).
11. Biryani by Kilo (per-item kcal).
12. Mainland China and Punjab Grill (per-item kcal, outlet PDFs).
13. Rebel Foods brands (per-dish data, multiple brands from one platform).
14. Aggregator-only brands last, with provenance flags.
