import officialPacks from './officialPacks.json';
import type { RemotePackCatalog, RemotePackEntry } from './remotePacks';

interface PackCopy {
  name: string;
  legacyName?: string;
  description: string;
  countries: string[];
  standalone?: boolean;
  examples?: Record<string, string>;
  tags: string[];
}

export function officialPack(id: string): PackCopy | undefined {
  return Object.prototype.hasOwnProperty.call(officialPacks, id) ? officialPacks[id as keyof typeof officialPacks] : undefined;
}

export function packDisplayName(pack: { pack_id: string; name: string }) {
  const copy = officialPack(pack.pack_id);
  // Installed packs have no catalog ID. Only translate known old titles.
  return copy?.legacyName?.toLowerCase() === pack.name.toLowerCase() ? copy.name : pack.name;
}

// Keep published manifests, custom catalogs and downloaded metadata intact.
// Older official catalogs get the same copy as newly built packs.
export function presentCatalog(catalog: RemotePackCatalog, country: string | undefined): RemotePackEntry[] {
  if (catalog.catalog_id !== 'opencalorietracker-official') return catalog.packs;
  return catalog.packs.map(pack => {
    const copy = officialPack(pack.pack_id);
    if (!copy) return pack;
    // The original bundle was tagged for India even though it covers every region.
    const tags = pack.pack_id === 'all-in-one' && pack.name === copy.legacyName ? [] : pack.tags;
    const local = !!country && copy.countries.includes(country);
    const examples = country && copy.examples?.[country];
    return {
      ...pack,
      name: copy.name,
      description: examples ? `Includes ${examples}.` : copy.description,
      tags: [...new Set([...tags, ...copy.tags, ...copy.countries, copy.description, ...Object.values(copy.examples ?? {})])],
      recommended: pack.schema_version === 2 && (pack.pack_id === 'all-in-one' || Boolean(copy.standalone) || local),
    };
  });
}

export function includedInAllFoods(catalog: RemotePackCatalog, entry: RemotePackEntry,
  installed: readonly { pack_id: string; mounted: boolean; enabled: boolean; meta: { version: string; name: string } }[]) {
  const copy = officialPack(entry.pack_id);
  if (catalog.catalog_id !== 'opencalorietracker-official' || entry.pack_id === 'all-in-one' || !copy || copy.standalone) return false;
  const bundle = catalog.packs.find(pack => pack.pack_id === 'all-in-one');
  if (bundle?.schema_version !== 2 || entry.schema_version !== 2 || !bundle.built_at || bundle.built_at !== entry.built_at) return false;
  return installed.some(pack => pack.pack_id === bundle.pack_id && pack.mounted && pack.enabled
    && pack.meta.version === bundle.version
    && packDisplayName({ pack_id: pack.pack_id, name: pack.meta.name }) === packDisplayName(bundle));
}
