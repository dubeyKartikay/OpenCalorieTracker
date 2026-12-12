import { describe, expect, it } from 'vitest';
import { remotePackEntrySchema } from '../../../../catalog/remotePacks';
import { packAction, suggestPacks } from '../packSuggestions';

function entry(id: string, kind = 'regional', region: string | null = null) {
  return remotePackEntrySchema.parse({
    pack_id: id, name: id, kind, region, version: '1', schema_version: 2, food_count: 20,
    license: 'test', attribution_text: 'test', size_bytes: 1024, sha256: '0'.repeat(64), urls: [id],
  });
}

const world = entry('all-in-one', 'reference');
const restaurants = entry('indian-restaurants', 'branded', 'IN');
const catalog = [
  world, restaurants, entry('south-asian', 'regional', 'IN'), entry('north-american-oceania'),
  entry('east-southeast-asian'), entry('european'), entry('latin-american-caribbean'),
  entry('middle-eastern-north-african'), entry('sub-saharan-african'),
];

describe('onboarding food packs', () => {
  it.each([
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
    const result = suggestPacks(catalog, { timeZone, locale });
    expect(result.recommended?.pack_id).toBe(id);
    expect(result.global).toBe(world);
    expect(result.cuisines).toHaveLength(7);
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
    const match = entry('local', 'regional', 'CA');
    expect(suggestPacks([match, world], { timeZone: '', locale: 'fr-CA' }).recommended).toBe(match);
  });
});
