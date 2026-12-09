import assert from 'node:assert/strict';
import test from 'node:test';
import { parseListing } from '../src/recipeDbCuisinePilot.mjs';

test('validates the listing page, cuisine and recipe ID before reading ingredients', () => {
  const makeRow = (id, region, servings, payloadId = id) => {
    const payload = JSON.stringify({ Recipe_id: payloadId, Ingredients: [{ ingredient_Phrase: '2 cups milk' }] });
    return `<tr><td><a href="/recipedb/search_recipeInfo/${id}"> Example ${id} </a></td>
      <td>${region}</td><td>${region}</td><td>${servings}</td>
      <td><button onclick='handleInfoClick(${payload})'>more info</button></td></tr>`;
  };
  const html = `<h5 id="bold_button">second</h5><ul class="pagination">
    <li id="second"><a>2</a></li><li><a>9</a></li></ul><table><tbody>
    ${makeRow('123', 'US', '4 servings')}${makeRow('124', 'US', '2 loaves')}
    ${makeRow('125', 'Australian', '4')}${makeRow('126', 'US', '4', '127')}
    </tbody></table>`;
  const cuisine = { field: 'region', value: 'US' };
  const result = parseListing(html, cuisine, 2);
  assert.deepEqual([result.rows, result.pageCount, result.otherCuisine, result.unreadable], [4, 9, 1, 1]);
  assert.deepEqual(result.recipes.map(recipe => [recipe.id, recipe.servings, recipe.ingredients]), [
    ['123', 4, ['2 cups milk']], ['124', null, ['2 cups milk']],
  ]);
  assert.throws(() => parseListing(html, cuisine, 3), /Expected page 3, received 2/);
});
