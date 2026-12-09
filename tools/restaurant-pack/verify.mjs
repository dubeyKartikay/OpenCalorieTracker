import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('assets/packs/indian-restaurants.octpack.sqlite', { readOnly: true });
const meta = db.prepare('SELECT pack_id,name,version,kind,region,license,food_count FROM pack_meta').get();
console.log(meta);

const search = db.prepare(`SELECT foods.name, foods.brand, foods.kcal, foods.protein_g
  FROM foods_fts JOIN foods ON foods.id = foods_fts.food_id
  WHERE foods_fts MATCH ? ORDER BY bm25(foods_fts) LIMIT 5`);

for (const term of ['chai', 'latte', 'burger', 'chicken', 'cookie', 'fries']) {
  console.log(`\n${term}`);
  for (const row of search.all(`"${term}"*`)) console.log('  ', row.name, '|', row.brand, '|', row.kcal, 'kcal', row.protein_g, 'p');
}

console.log('\nbrands');
for (const row of db.prepare('SELECT brand, COUNT(*) AS n FROM foods GROUP BY brand ORDER BY n DESC').all()) {
  console.log('  ', row.brand, row.n);
}
db.close();
