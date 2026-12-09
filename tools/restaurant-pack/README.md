# Indian restaurants pack

Compiles the cleaned restaurant catalogue into `assets/packs/indian-restaurants.octpack.sqlite`
(schema v1, the format the app mounts). The pack is named **Indian restaurants**.

```powershell
node tools/first-party/build.mjs
node tools/restaurant-pack/build.mjs
node tools/pack-builder/src/cli.ts --format json `
  --input tools/restaurant-pack/dist/indian-restaurants.pack.json `
  --output assets/packs/indian-restaurants.octpack.sqlite --force
node tools/pack-builder/src/cli.ts --validate assets/packs/indian-restaurants.octpack.sqlite
node tools/restaurant-pack/final-check.mjs
```

Outputs:

- `assets/packs/indian-restaurants.octpack.sqlite` — the installable pack.
- `tools/restaurant-pack/dist/indian-restaurants.pack.json` — its build input.
- `tools/restaurant-pack/dist/indian-restaurants.csv` — the same rows for review.
- `tools/restaurant-pack/dist/indian-restaurants.report.json` — filter counts.

## Cleaning rules

The input is the merged catalogue (`tools/brand-docs/dist/merged-catalog.jsonl`) plus the
first-party extraction (`tools/first-party/dist/first-party.jsonl`).

1. **Published India nutrition.** The pack requires declared calories, protein, carbs and fat
   for the Indian market. The estimate stage writes a separate research input.
2. **Atwater check.** Reject rows where `4P + 4C + 9F` differs from published kcal by more than
   25%. Zero-calorie items are exempt when their macros are also effectively zero.
3. **Physical plausibility.** Reject a row when its stated weight implies more than 9.5 kcal/g
   or when sugar or saturated fat substantially exceeds the corresponding total.
4. **Verified basis.** Zomato rows without a stated serving are excluded: one Bikanervala row is
   visibly per-100 g while the listing names a 1 kg pack.
5. **Name hygiene.** NFKC, whitespace collapse, quote and dash normalisation, and rejection of
   junk names such as `4 ct`.
6. **Dedup.** Key is brand + normalised name + serving + basis. When two sources describe the same
   item, the higher-priority source wins (`brand-first-party` > `brand-menu` > `aggregator`).
   Same-priority rows with materially different calories are held out.

## Release checks

`source-review.json` records the source-reviewed sample. It includes up to six entries per brand,
selected by sorting a seeded hash of each ID. The review compared item names, calories and the
declared portion against nutrition guides or published menu listings. `final-check.mjs` checks
those values in SQLite, exercises search, and repeats regression checks on corrected entries.

`quality_score` is 95 for first-party India nutrition guides and 90 for other India rows with
declared macros. It records source priority. The source review is a sample of transcription
accuracy across brands.

The build uses the cached website extracts in `tools/first-party/dist`. To refresh Tim Hortons
and La Pino'z, run `node tools/first-party/html-sources.mjs` and
`node tools/first-party/la-pinoz.mjs` before rebuilding.
