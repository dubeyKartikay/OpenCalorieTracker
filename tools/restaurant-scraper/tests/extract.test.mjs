import test from 'node:test';
import assert from 'node:assert/strict';
import { extractFromJson, extractPage } from '../src/extract.mjs';

test('extracts Magicpin catalog items and descriptions', () => {
  const data = {
    props: {
      pageProps: {
        deliveryData: {
          catalog: {
            categories: [
              {
                name: 'Starters',
                items: [
                  {
                    id: 1,
                    title_1: { value: 'Paneer Tikka' },
                    desc: 'Per Serve Size (in grams) 200 Energy (kcal) 350 Protein (in grams) 18 Carbohydrate (in grams) 20 Fats (in grams) 22',
                    display_price: 250,
                  },
                  {
                    id: 2,
                    title_1: { value: 'Masala Papad' },
                    desc: 'Crisp papad with onion and tomato',
                    display_price: 90,
                  },
                ],
              },
            ],
          },
        },
      },
    },
  };
  const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
  const result = extractPage(html, 'https://magicpin.in/New-Delhi/Test/Restaurant/Test/store/1/menu');
  assert.equal(result.platform, 'magicpin');
  assert.equal(result.items.length, 2);
  const paneer = result.items.find(item => item.name === 'Paneer Tikka');
  assert.equal(paneer.has_nutrition, true);
  assert.equal(paneer.nutrition.kcal, 350);
  assert.equal(paneer.nutrition.protein_g, 18);
  assert.equal(paneer.section, 'Starters');
  assert.equal(paneer.price, 250);
});

test('extracts generic heading + description cards', () => {
  const html = `
    <html><body>
      <div class="card">
        <h4>Butter Chicken</h4>
        <p>Chicken cooked in rich makhani gravy (469 gms, Calories: 643, Contain: Gluten, Nuts, Milk)</p>
        <span>₹425</span>
      </div>
      <div class="card">
        <h4>Butter Naan</h4>
        <p>Butter naan straight out of the tandoor (114 gms, Calories: 314, Contain: Gluten, Milk)</p>
        <span>₹100</span>
      </div>
    </body></html>`;
  const result = extractPage(html, 'https://example.com/menu');
  assert.equal(result.items.length, 2);
  const chicken = result.items.find(item => item.name === 'Butter Chicken');
  assert.equal(chicken.has_nutrition, true);
  assert.equal(chicken.nutrition.kcal, 643);
  assert.equal(chicken.nutrition.serving_grams, 469);
  assert.deepEqual(chicken.nutrition.allergens.normalized.sort(), ['gluten', 'milk', 'tree_nuts']);
});

test('deduplicates identical cards', () => {
  const html = `
    <html><body>
      <div><h4>Dal Makhani</h4><p>Slow cooked dal (376 gms, Calories: 427)</p></div>
      <div><h4>Dal Makhani</h4><p>Slow cooked dal (376 gms, Calories: 427)</p></div>
    </body></html>`;
  const result = extractPage(html, 'https://example.com/menu');
  assert.equal(result.items.length, 1);
});

test('extracts Swiggy menu JSON with prices in paise', () => {
  const data = {
    data: {
      cards: [
        { card: { card: { info: { id: '1', name: 'Cafe', areaName: 'Indiranagar' } } } },
        {
          groupedCard: {
            cardGroupMap: {
              REGULAR: {
                cards: [
                  {
                    card: {
                      card: {
                        itemCards: [
                          {
                            card: {
                              info: {
                                id: '206767156',
                                name: 'Iced Ube',
                                category: 'UBE VIBES',
                                price: 31900,
                                description: 'Serving Size(gm/ml) - 350, Energy (kcal) - 164.55, Contains Milk',
                              },
                            },
                          },
                          {
                            card: {
                              info: {
                                id: '206767157',
                                name: 'Ube Frappe',
                                category: 'UBE VIBES',
                                price: 37900,
                                description: 'Sweet purple yam blended into a creamy frappe.',
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  };
  const items = extractFromJson(data, 'https://www.swiggy.com/dapi/menu/pl?restaurantId=1');
  assert.equal(items.length, 2);
  const ube = items.find(item => item.name === 'Iced Ube');
  assert.equal(ube.platform, 'swiggy');
  assert.equal(ube.price, 319);
  assert.equal(ube.section, 'UBE VIBES');
  assert.equal(ube.has_nutrition, true);
  assert.equal(ube.nutrition.kcal, 164.55);
  assert.equal(items.find(item => item.name === 'Ube Frappe').has_nutrition, false);
});
