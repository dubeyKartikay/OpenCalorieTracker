# Indian food database pipeline

Build a local SQLite research database and an OpenCalorieTracker food pack from pinned IndicRecipeNutri, RecipeDB, and IFCT inputs. The app uses the existing food pack format. OpenCode runs only when the build requests suggestions.

## Run

Use Node.js 24 or newer.

```powershell
npm --prefix tools/pack-builder install --no-package-lock
npm --prefix tools/india-pipeline ci
node tools/india-pipeline/src/cli.mjs --config tools/india-pipeline/dist/inputs.json --out tools/india-pipeline/dist/pilot --fetch-recipedb --deepseek
```

Copy `inputs.example.json` to `dist/inputs.json` and set the input paths relative to that file. Keep source files, caches, and outputs under the ignored `dist/` directory.

- **IndicRecipeNutri 0.16.1.** In the [versioned release](https://zenodo.org/records/24333566), use the normalized `recipes.parquet` and `nutrition.parquet` under `data/corpus/`. The published `IngredientsList` often contains names only. The release documents the source nutrition basis in [UNITS.json](https://github.com/Poshaka-Research/IndicRecipeNutri-dataset/blob/main/docs/UNITS.json).
- **RecipeDB.** Supply an index of documented recipe IDs, titles, and any stated serving counts. The shape is `[{"id":"3697","title":"Spicy Crab Curry - Bangla Style","servings":4}]`. RecipeDB's Indian Subcontinent region covers several cuisines and the audit DB preserves the cuisine from each detail page. The pilot can fetch details for selected IDs and cache them as `<id>.html`. For an offline or full build, set `recipeDb.details` to a local snapshot directory or populate the `--cache` directory first. The list page's nutrients have no declared basis in the index and are excluded. [RecipeDB FAQ](https://cosylab.iiitd.edu.in/recipedb/FAQ)
- **IFCT 2017.** The adapter accepts the nodef CSV transcription, converts energy and mineral units, and adds dietary fibre to available carbohydrate when both are known. This gives a fibre-inclusive carb estimate that can be combined with USDA total carbs. The audit database keeps the original available carbohydrate. Unverified transcription zeroes remain unknown. [IFCT CSV](https://github.com/nodef/ifct2017/blob/main/compositions/index.csv) · [IFCT definitions](https://www.nin.res.in/ebooks/IFCT2017.pdf#page=27) · [IFCT rights notice](https://www.nin.res.in/ebooks/IFCT2017.pdf#page=3)

The default sample takes up to 100 distinct normalized names and balances names present in both datasets with names found in each dataset alone. It takes up to one variant per source per sampled name, preferring rows with a serving count. This sample diagnoses pipeline bottlenecks. It is not a representative estimate of corpus-wide coverage. Use `--limit all` to include every ingested name and variant. Omit `--fetch-recipedb` and `--deepseek` for an offline run.

## Review and calculation

The rules recognize explicit mass units and unambiguous ingredient names. Volume, count, or approximate amounts need a reviewed conversion. An ingredient result requires usable weights, matched composition, and either cooked weight or a serving count. A reviewed recipe can specify nutrient retention, cooked yield, and absorbed oil weight. Default retention is 1 and is recorded as an assumption. When Indic reports ingredient-match coverage of 1 and a serving count is available, its per-serving estimate is retained for research. The pilot exposed serious underestimates even at full match coverage. Use `estimateReviewed: true` with a reference only after checking the specific estimate. Alternatively, supply `publishedNutrition` with a cited nutrition declaration for that exact recipe. Accepts `basis`, optional `servingGrams`, and `values` using the existing [food pack nutrient fields](../pack-builder/README.md).

`--deepseek` calls the configured OpenCode model `models/deepseek-v4.1-flash`. It sends ingredient names/state and candidate IDs/names for ambiguous cases. The OpenCode agent runs with tool permissions denied. Only validated proposals are saved, and results are cached by prompt and model. Review the proposals by comparing the source line against the suggested ingredient. Put approved edits in a review file and reference it as `reviews` in the config. Both arms use the same source sample and the report compares rule-based coverage to coverage after reviewed edits.

A review file is keyed by source recipe ID. Ingredient keys are zero-based positions in `recipe_ingredients`. Copy each `raw` string exactly from the audit DB, and cite a reference supporting the edit. Example shape, with example values only:

```json
{
  "recipedb:123": {
    "dish": "Example dal",
    "aliases": ["Example lentil dal"],
    "servings": 4,
    "cookedYieldG": 880,
    "preparationReviewed": true,
    "reference": "Link to the weighed test recipe",
    "ingredients": {
      "0": {
        "raw": "1 cup lentils",
        "profileId": "ifct:B001",
        "grams": 190,
        "reference": "Link to the measured edible raw weight"
      }
    }
  }
}
```

## Outputs

- `india-build.sqlite` records source versions and checksums, ingredient profiles, dish names, recipe variants, ingredient mappings, assumptions, and results.
- `coverage.json` reports distinct names, known calories and macros, all 11 pack nutrients, recalculated dishes, publisher conflicts and omissions, unresolved reasons, and model proposal counts.
- `match-proposals.json` records OpenCode decisions when requested. An approved edit goes through the review file before it can affect an export.
- `india.octpack.sqlite` is emitted when there are eligible variants and is validated by the existing compiler. The pack labels calculated and imported numbers as estimates.

The sample configuration makes a local research pack. IndicRecipeNutri and RecipeDB have noncommercial share-alike terms. NIN states that electronic reproduction for creating a product requires written permission. Record the applicable product and redistribution rights before shipping a pack.

## Reproduce the 95-dish pilot

Use the local files under `dist/` from the 100-dish audit. The quality review derives `inputs-quality.json` and `oracle-review-v2.json` from the original review. The verifier checks the build against the independently stored `oracle-expected.json`. Supply the April 2018 USDA SR Legacy CSV archive extracted at the configured location. [USDA downloads](https://fdc.nal.usda.gov/download-datasets/)

```powershell
node dist/quality-plans.mjs
node src/cli.mjs --config dist/inputs-quality.json --out dist/pilot-quality-rerun
node src/verifyPilot.mjs dist/pilot-quality-rerun dist/oracle-expected.json
```

The optional `evidence` configuration points at reviewed `plans`, publisher `pages`, Food.com nutrition `tables`, and an extracted `usda` reference directory. Run `npm run capture -- --config dist/inputs-quality.json` to capture missing source snapshots for those reviewed recipes. Existing snapshots are reused. When a page lacks a usable structured card, a reviewer can record the values from its visible label. The normal build reads snapshots from disk.

The same calculation paths are available for any source variant. The plans choose the path and record the inputs and assumptions.

- **Published recipe nutrition** needs a clear serving basis. For a manually transcribed label, record the serving unit or count as `servingDescription`. When both Food.com panels are available, the pipeline checks their calories and macros for material differences. It also checks whether the ingredient breakdown omitted an ingredient with a stated mass of at least 15 g. Issues go into the audit record. A plan can supply an ingredient `fallback`. The recipe stays unresolved when a usable calculation is unavailable.
- **Calculated recipe nutrition** adds reviewed edible ingredient amounts and divides by servings or cooked weight. It uses fibre-inclusive carbs from IFCT and USDA. A custom profile with `carbBasis: "available"` needs a fibre value for that conversion. A Food.com ingredient table can supply components when its coverage is valid. Replacements identify the exact captured ingredient heading.
- **Standard recipe estimates** need an `estimateCheck` with a note. For uncertain yields, portions, or retained oil, supply plausible scenarios that vary the `basis` or the `grams` of named ingredients. An estimate stays unresolved if a scenario shifts calories more than 25% from the chosen value. A fixed, named reference portion can use a note alone. The pack marks this method and the audit database keeps the inputs and calculated range.

The pilot uses recipe-specific reviews for 95 rows, so its coverage describes the reviewed sample. Use `--sample-offset 100 --limit 12` to review the next 12 dishes in the same sampling order. The separately reviewed inputs for this batch are in `dist/fresh-review/inputs.json`.

## Run the 1,000-dish trial

Run from `tools/india-pipeline`. The trial captures public publisher pages once, checks available nutrition, and uses weighed ingredients when every line can be matched. It records outcomes for every sampled variant. The sample order deliberately includes a higher share of RecipeDB dishes than the full source pool.

```powershell
New-Item -ItemType Directory -Path dist/trial-1000 -Force | Out-Null
node src/cli.mjs --config dist/inputs-quality.json --out dist/trial-1000/inventory --cache dist/.cache --sample-offset 100 --limit 1000
node src/trialCapture.mjs dist/trial-1000/inventory/india-build.sqlite dist/trial-1000/sources dist/.cache/recipedb
node src/trialPlans.mjs dist/inputs-quality.json dist/trial-1000 dist/.cache/recipedb
node src/cli.mjs --config dist/trial-1000/inputs.json --out dist/trial-1000/automatic --cache dist/.cache --sample-offset 100 --limit 1000 --deepseek --proposal-limit 6
```

`screening.json` records the publisher URL, candidate method, or hold reason. `sources/capture-timing.json` records fetch-stage timing. The pack remains a local research build. Verify a source sample before relying on the automatic choices.

### Recover dishes from ingredients

When the publisher's own nutrition is missing or fails screening, the tool can use the ingredient list and cooking directions. It reads metric and household quantities, looks up edible weights in USDA, and calculates from matched IFCT or USDA profiles. It keeps the original line and the weight used in the audit. Estimates test low and high weights and the stated yield range. Cases with unknown edible weight, material unmatched ingredients, or uncertain deep-frying and marinade retention remain unresolved.

Older trial snapshots omit cooking directions. With a JSON array of dish IDs, refresh only those publisher cards and pass the augmented snapshot to the same planner.

```powershell
node src/trialCapture.mjs --refresh-cards dist/trial-1000/sources dist/trial-1000/rescue/targets.json dist/trial-1000/rescue/refreshed-pages.json
node src/trialPlans.mjs dist/inputs-quality.json dist/trial-1000 dist/.cache/recipedb dist/trial-1000/rescue/refreshed-pages.json dist/trial-1000/rescue
```

The new `screening.json` records unresolved lines and the reasons they could not be used.

To ask DeepSeek for ingredient matches, pass the screening file and target dish IDs to the OpenCode matching step. It proposes matches from existing reference profiles. Review each proposed match against the ingredient and preparation state. Supply accepted matches as a JSON array of `ingredientName`, `profileId`, `model`, and `review` entries using the optional final argument to `trialPlans.mjs`. The planner applies reviewed matches to the same normalized ingredient name and uses the published quantities and reference weights for the calculation.

```powershell
node src/recoveryMatches.mjs dist/inputs-quality.json dist/trial-1000/rescue/screening.json dist/trial-1000/rescue/targets.json dist/trial-1000/rescue/deepseek-proposals.json 24
```

### Research recipes with DeepSeek

The research step reads every recipe variant in the baseline build. It uses the OpenCode v2 JavaScript client SDK and the installed OpenCode server with the configured DeepSeek model. The research sessions allow all available tools, including web search and fetch. They can look up additional ingredient profiles in the local IFCT and USDA catalogue and investigate missing recipe details or suspicious publisher labels.

`estimates.json` records calories, macros, serving basis, confidence, and evidence for every recipe processed. If the model call fails, the pipeline uses the available published nutrition, ingredient measurements, or a low-confidence nutrition reference. A confidence of zero identifies a reference proxy with insufficient recipe evidence.

For export, the pipeline recalculates captured recipes from ingredient weights and checks them against a separate DeepSeek review. New model rows enter the app pack when both scores are at least 0.90, the calculations agree, and the calorie range passes the estimate check. `report.json` records the decisions and tools used. By default the research step processes the entire baseline build. Pass an optional recipe count to run a smaller sample.

```powershell
node src/estimateFallback.mjs dist/trial-1000/rescue/deepseek/combined-inputs.json dist/trial-1000/rescue/deepseek/verified dist/trial-1000 dist/trial-1000/model-fallback
node src/cli.mjs --config dist/trial-1000/model-fallback/inputs.json --out dist/trial-1000/model-fallback/pack --cache dist/.cache --sample-offset 100 --limit 1000
```

`report.json` records the accepted estimates and reasons for holding the others.

## Full Corpus Curation & 11-Nutrient Pack Build

To curate the full IndicRecipeNutri + RecipeDB corpus, compute all 11 pack nutrients strictly from quantified ingredients × **IFCT 2017 + USDA SR Legacy**, and build a validated `india.octpack.sqlite` pack:

1. **Export unified corpus** (`221,496` raw recipes with variant-safe normalization & cooking-medium detection):
   ```powershell
   node tools/india-pipeline/src/colabCurateExport.mjs --config tools/india-pipeline/dist/inputs.json --out tools/india-pipeline/dist/curated
   ```
2. **Stage 1 semantic clustering** (GPU notebook `colab/curate_india_recipes_colab.ipynb` or `colab/v2/run_stage1.py`):
   Uses `l3cube-pune/indic-sentence-similarity-sbert` + `Qwen/Qwen3-Reranker-0.6B` with strict variant-signature guards (`protein | grain | dish_form | hero_flavor + prep`) from `colab/v2/shared_variants.py`.
3. **Stage 2 + Stage 3 curation** (batched DeepSeek via local OpenCode server):
   ```powershell
   node tools/india-pipeline/src/stage2CurateDeepSeek.mjs --stage1 tools/india-pipeline/dist/curated/stage1_clusters_v2.jsonl.gz --out tools/india-pipeline/dist/curated/stage2_ds
   ```
4. **Agentic enrichment of kept dishes missing servings/quantities**:
   ```powershell
   node tools/india-pipeline/src/enrichNeedsEnrichmentAgent.mjs
   ```
5. **Map unique unresolved ingredient names to verified IFCT 2017 / USDA SR Legacy profile IDs**:
   ```powershell
   node tools/india-pipeline/src/mapUniqueIngredientsDeepSeek.mjs --minCount 1 --batchSize 30 --concurrency 30
   ```
6. **Deterministic 11-nutrient calculation & oracle benchmark**:
   ```powershell
   node tools/india-pipeline/src/calculateAllNutrition.mjs
   ```
   Computes all 11 nutrients (`kcal`, `protein_g`, `carbs_g`, `fat_g`, `fiber_g`, `sugar_g`, `sat_fat_g`, `sodium_mg`, `calcium_mg`, `iron_mg`, `potassium_mg`) using complete IFCT 2017 (`fsugar` + biological zero rules) and USDA SR Legacy profiles, models deep/shallow-frying oil absorption transparently, preserves unmeasured `"salt to taste"` as `sodium_mg = null`, and splits dishes into `passed_clean` vs `flagged_for_repair`.
7. **Targeted repair of flagged recipes (ingredient lines & serving counts only — never raw nutrition values)**:
   ```powershell
   node tools/india-pipeline/src/repairFlaggedDishesDeepSeek.mjs --batchSize 8 --concurrency 30
   ```
8. **Build and validate `india.octpack.sqlite`** via `tools/pack-builder`:
   ```powershell
   node tools/india-pipeline/src/buildCuratedPack.mjs --out tools/india-pipeline/dist/final/india.octpack.sqlite
   ```
   Produces a validated SQLite food pack containing all verified Indian dishes + all 542 IFCT 2017 base ingredients, serving-weight units, aliases, and FTS5 search index.

## RecipeDB pilot for six cuisines

Build local research packs for American, French, Japanese, Thai, Vietnamese and Chinese recipes with the same nutrient calculator:

```powershell
node tools/india-pipeline/src/recipeDbCuisinePilot.mjs --full-country VN
node tools/india-pipeline/src/mapUniqueIngredientsDeepSeek.mjs --input tools/india-pipeline/dist/recipe-db-cuisines/mapping-input.jsonl.gz --outDir tools/india-pipeline/dist/recipe-db-cuisines/mapping --minCount 1
node tools/india-pipeline/src/recipeDbCuisinePilot.mjs --offline --full-country VN --dict tools/india-pipeline/dist/recipe-db-cuisines/mapping/ingredient_dictionary_latest.json
```

The first run samples four listing pages and searches six staple names per cuisine. `--full-country VN` reads every page shown on the Vietnamese listing. `--all-pages` expands the scan to the other listings. Use `--config` to point to a build configuration with IFCT and USDA data paths. The pilot caches parsed listings under `dist/recipe-db-cuisines/source/` and writes per-recipe audits and `summary.json` beside the packs.

Servings come from explicit numeric counts. The pilot holds out recipes that fail the nutrient checks and preserves the source recipe title. Passing the checks still leaves serving weights and nutrient values as estimates. RecipeDB can return rows with a different cuisine than the requested one, so the report counts those rows separately. RecipeDB source data is [CC BY-NC-SA 3.0](https://cosylab.iiitd.edu.in/recipedb/FAQ).
