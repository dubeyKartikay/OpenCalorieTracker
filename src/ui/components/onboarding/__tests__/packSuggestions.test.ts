import { describe, expect, it } from 'vitest';
import { includedInAllFoods, packDisplayName, presentCatalog } from '../../../../catalog/packPresentation';
import { filterRemotePacks, remotePackCatalogSchema, remotePackEntrySchema } from '../../../../catalog/remotePacks';
import { deviceCountry, packAction, suggestPacks } from '../packSuggestions';

function entry(id: string, kind = 'regional', region: string | null = null) {
  return remotePackEntrySchema.parse({
    pack_id: id, name: id, kind, region, version: '1', schema_version: 2, food_count: 20, built_at: '2026-12-01T00:00:00Z',
    license: 'test', attribution_text: 'test', size_bytes: 1024, sha256: '0'.repeat(64), urls: [id],
  });
}

const world = {
  ...entry('all-in-one', 'reference'),
  name: 'All-in-One (World + India)',
  tags: ['complete', 'india', 'indian', 'south-asian'],
};
const restaurants = entry('indian-restaurants', 'branded', 'IN');
const catalog = [
  world, restaurants, entry('south-asian', 'regional', 'IN'), entry('north-american-oceania'),
  entry('east-southeast-asian'), entry('european'), entry('latin-american-caribbean'),
  entry('middle-eastern-north-african'), entry('sub-saharan-african'),
];

describe('onboarding food packs', () => {
  it.each([
    ['Europe/Warsaw', 'en-US', 'european'],
    ['UTC', 'pl-PL', 'european'],
    ['Africa/Nairobi', 'en-US', 'all-in-one'],
    ['Asia/Colombo', 'si-LK', 'all-in-one'],
    ['Africa/Johannesburg', 'en-ZA', 'all-in-one'],
    ['Asia/Calcutta', 'en-US', 'south-asian'],
    ['Asia/Kolkata', 'en-GB', 'south-asian'],
    ['Asia/Tokyo', 'en-US', 'east-southeast-asian'],
    ['Europe/Paris', 'en-IN', 'european'],
    ['Australia/Sydney', 'en-IN', 'north-american-oceania'],
    ['America/Mexico_City', 'en-US', 'latin-american-caribbean'],
    ['Africa/Cairo', 'en-US', 'middle-eastern-north-african'],
    ['Africa/Lagos', 'en-US', 'sub-saharan-african'],
    ['UTC', 'zh-Hant-TW', 'east-southeast-asian'],
    ['', 'en_IN', 'south-asian'],
    ['UTC', 'en', 'all-in-one'],
  ])('matches %s and %s to %s', (timeZone, locale, id) => {
    const device = { timeZone, locale };
    const result = suggestPacks(presentCatalog(official, deviceCountry(device)), device);
    expect(result.recommended?.pack_id).toBe(id);
    expect(result.global?.pack_id).toBe(world.pack_id);
    expect(result.cuisines).toHaveLength(7);
  });

  const official = remotePackCatalogSchema.parse({
    catalog_id: 'opencalorietracker-official', schema_version: 1, name: 'Food packs',
    updated_at: '2026-12-01T00:00:00Z', packs: catalog,
  });

  it('presents the same local collection in setup and Settings, including older catalogs', () => {
    const device = { timeZone: 'Europe/Warsaw', locale: 'en-GB' };
    const packs = presentCatalog(official, deviceCountry(device));
    expect(suggestPacks(packs, device).local?.description).toContain('pierogi');
    expect(filterRemotePacks(packs, { filter: 'recommended' }).map(p => p.name)).toEqual(['All foods', 'European']);
    for (const query of ['Poland', 'Polska', 'polish', 'pierogi', 'zurek', 'żurek']) {
      expect(filterRemotePacks(packs, { filter: 'all', query }).map(p => p.name)).toEqual(['European']);
    }
    expect(presentCatalog(official, 'JP').find(p => p.pack_id === 'east-southeast-asian')?.description).toContain('gyoza');
    expect(filterRemotePacks(packs, { filter: 'all', query: 'gyoza' }).map(p => p.name)).toEqual(['East & Southeast Asian']);
    expect(filterRemotePacks(presentCatalog(official, 'IN'), { filter: 'recommended' })
      .map(p => p.name)).toEqual(['All foods', 'Restaurants in India', 'South Asian']);
    expect(packDisplayName({ pack_id: world.pack_id, name: 'All-in-One (World + India)' })).toBe('All foods');
    expect(packDisplayName({ pack_id: world.pack_id, name: 'My library' })).toBe('My library');
    expect(presentCatalog({ ...official, catalog_id: 'custom' }, 'PL')).toBe(official.packs);
  });

  it('matches country codes without incidental matches inside words', () => {
    const packs = presentCatalog(official, 'PL');
    const ids = (query: string) => filterRemotePacks(packs, { filter: 'all', query }).map(pack => pack.pack_id);
    expect(ids('PL')).toEqual(['european']);
    expect(ids('UK')).toEqual(['european']);
    expect(ids('us')).toEqual(['north-american-oceania']);
    expect(ids('India')).toEqual(['indian-restaurants', 'south-asian']);
    expect(ids('IN')).toEqual(['indian-restaurants', 'south-asian']);
    expect(ids('Haïti')).toEqual(['latin-american-caribbean']);
    expect(ids('Macau')).toEqual(['east-southeast-asian']);
  });

  it('only marks a pack included when the matching official bundle is active', () => {
    const installed = { pack_id: world.pack_id, meta: world, mounted: true, enabled: true };
    expect(includedInAllFoods(official, restaurants, [installed])).toBe(true);
    expect(includedInAllFoods({ ...official, packs: presentCatalog(official, 'PL') }, restaurants, [installed])).toBe(true);
    expect(includedInAllFoods(official, world, [installed])).toBe(false);
    expect(includedInAllFoods(official, restaurants, [{ ...installed, mounted: false }])).toBe(false);
    expect(includedInAllFoods(official, restaurants, [{ ...installed, enabled: false }])).toBe(false);
    expect(includedInAllFoods(official, restaurants, [{ ...installed, meta: { ...world, version: 'old' } }])).toBe(false);
    expect(includedInAllFoods(official, restaurants, [{ ...installed, meta: { ...world, name: 'Personal recipes' } }])).toBe(false);
    expect(includedInAllFoods(official, { ...restaurants, schema_version: 3 }, [installed])).toBe(false);
    expect(includedInAllFoods(official, { ...restaurants, built_at: '2026-12-02T00:00:00Z' }, [installed])).toBe(false);
    expect(includedInAllFoods({ ...official, catalog_id: 'custom' }, restaurants, [installed])).toBe(false);

    // Standalone packaged pack is recommended everywhere and never hidden as part of All foods.
    const packaged = entry('everyday-packaged', 'branded', null);
    const catalogWithPackaged = { ...official, packs: [...catalog, packaged] };
    expect(includedInAllFoods(catalogWithPackaged, packaged, [installed])).toBe(false);
    const presented = presentCatalog(catalogWithPackaged, 'IN');
    const packagedPresented = presented.find(p => p.pack_id === 'everyday-packaged');
    expect(packagedPresented?.name).toBe('Everyday packaged foods');
    expect(packagedPresented?.recommended).toBe(true);
    expect(filterRemotePacks(presented, { filter: 'all', query: 'Red Bull' }).map(p => p.pack_id)).toEqual(['everyday-packaged']);
  });

  it('falls back to All-in-One when the regional pack is absent or incompatible', () => {
    const packs = [world, restaurants, { ...entry('south-asian'), schema_version: 1 }];
    expect(suggestPacks(packs, { timeZone: 'Asia/Kolkata', locale: 'en-IN' }).recommended).toBe(world);
    expect(suggestPacks([restaurants], { timeZone: '', locale: 'en-IN' }).recommended).toBeUndefined();
  });

  it('does not substitute the locale for a known time zone when its pack is unavailable', () => {
    const partial = [world, entry('south-asian', 'regional', 'IN')];
    const result = suggestPacks(partial, { timeZone: 'Europe/Paris', locale: 'en-IN' });
    expect(result.local).toBeUndefined();
    expect(result.recommended).toBe(world);
  });

  it('distinguishes a current installation from an update, a disabled pack or a missing file', () => {
    const local = { pack_id: world.pack_id, meta: world, enabled: true, mounted: true };
    expect(packAction(world, [])).toBe('download');
    expect(packAction(world, [local])).toBe('start');
    expect(packAction(world, [{ ...local, enabled: false }])).toBe('enable');
    expect(packAction(world, [{ ...local, mounted: false }])).toBe('download');
    expect(packAction({ ...world, version: '2' }, [local])).toBe('update');
  });

  it('recognizes a regional entry in a custom catalog by country', () => {
    const kenya = entry('european', 'regional', 'KE');
    expect(suggestPacks([kenya, world], { timeZone: 'Africa/Nairobi', locale: 'en-US' }).local).toBe(kenya);
    expect(suggestPacks([kenya, world], { timeZone: 'Europe/Warsaw', locale: 'en-US' }).local).toBeUndefined();
    const match = entry('local', 'regional', 'CA');
    expect(suggestPacks([match, world], { timeZone: '', locale: 'fr-CA' }).recommended).toBe(match);
  });
});
