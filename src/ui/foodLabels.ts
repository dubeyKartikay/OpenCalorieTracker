import { packDisplayName } from '../catalog/packPresentation';
import type { FoodRecord } from '../domain';
import { kindOfFood } from './components/customUnitMath';

// The two imported menus have verified publication years. Franchise territory
// cannot be inferred from the legacy brand suffix. Keep raw metadata for export.
export function foodBrand(food: FoodRecord) {
  if (food.source_pack_id === 'indian-restaurants' || food.source_pack_id === 'all-in-one') {
    if (food.id.startsWith('mcdonalds-cprl-') && food.brand === "McDonald's India (CPRL)") return 'McDonald’s India · 2022 guide';
    if (food.id.startsWith('mcdonalds-hrpl-') && food.brand === "McDonald's India (HRPL)") return 'McDonald’s India · 2025 guide';
  }
  return food.brand?.trim() || null;
}

export function foodPackSource(food: FoodRecord, sourceLabel?: string) {
  if (food.source_pack_id === 'open-food-facts-live') return 'Open Food Facts · ODbL-1.0';
  const name = sourceLabel?.trim();
  if (!food.source_pack_id) return 'Your food';
  return name && name !== food.source_pack_id ? packDisplayName({ pack_id: food.source_pack_id, name }) : '';
}

export function foodSource(food: FoodRecord, sourceLabel?: string) {
  if (kindOfFood(food) === 'meal') return 'Saved meal';
  const brand = foodBrand(food);
  if (brand) return brand;
  if (!food.source_pack_id) return 'Your food';
  // RecipeDB categories use "Cuisine · Course". Other packs may supply a
  // free-form category, so don't assume it has that structure.
  const [group, category] = food.category?.split(' · ') ?? [];
  if (group === 'IFCT 2017') return category || 'Ingredient';
  if (group === 'Somalian') return 'Somali';
  return group?.trim() || foodPackSource(food, sourceLabel);
}

export function foodRowLabel(action: string, source: string, portion: string, energy: string, meals: string[]) {
  return [action, source, portion, energy, meals.length ? 'In ' + meals.join(', ') : ''].filter(Boolean).join(', ');
}

export function packPrompt(packs: readonly { enabled: boolean }[]) {
  if (packs.some(pack => pack.enabled)) return null;
  return packs.length
    ? { message: 'Your food packs are turned off.', action: 'Enable a food pack' }
    : { message: 'Download a food pack to search offline.', action: 'Download food packs' };
}
