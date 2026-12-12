import { classifyRemotePackStatus, type RemotePackEntry } from '../../../catalog/remotePacks';
import type { InstalledPack } from '../../../storage';

// Match the broad cuisine packs in the publisher. Most cover several countries
// and have no region field. A time zone can be more useful than a language
// preference (for example an en-US phone in Kolkata).
const regions = [
  {
    id: 'south-asian',
    countries: 'IN PK NP BD LK BT MV',
    zone: /^Asia\/(Calcutta|Kolkata|Karachi|Kathmandu|Katmandu|Dhaka|Colombo|Thimphu)$/,
    summary: 'Indian staples and dishes from Pakistan, Nepal and Bangladesh.',
  },
  {
    id: 'east-southeast-asian',
    countries: 'CN HK MO TW JP KR KP TH VN PH ID MY KH MN LA SG BN MM',
    zone: /^Asia\/(Shanghai|Hong_Kong|Taipei|Tokyo|Seoul|Bangkok|Saigon|Ho_Chi_Minh|Manila|Jakarta|Singapore|Kuala_Lumpur|Phnom_Penh|Vientiane|Ulaanbaatar)$/,
    summary: 'Chinese, Japanese, Thai, Vietnamese and other Asian dishes.',
  },
  {
    id: 'middle-eastern-north-african',
    countries: 'TR MA EG LB IQ PS SA LY IL AE QA JO KW OM BH SY YE DZ TN IR',
    zone: /^(Europe\/Istanbul|Africa\/(Casablanca|Cairo|Tripoli|Algiers|Tunis)|Asia\/(Beirut|Baghdad|Gaza|Riyadh|Jerusalem|Dubai|Qatar|Amman|Kuwait|Muscat|Bahrain|Tehran))$/,
    summary: 'Middle Eastern dishes and North African favorites.',
  },
  {
    id: 'european',
    countries: 'GB IE FR ES IT DE GR PT SE CH RU PL NL HU DK NO AT BE CZ FI IS RO BG UA SK HR SI EE LT LV RS AL BA MK ME MT CY LU MD BY',
    zone: /^(Europe\/|Atlantic\/(Reykjavik|Canary|Azores|Madeira)$)/,
    summary: 'Italian, British, French, Greek and other European dishes.',
  },
  {
    id: 'north-american-oceania',
    countries: 'US CA AU NZ',
    zone: /^(Australia\/|Pacific\/(Auckland|Chatham|Honolulu)$|America\/(New_York|Los_Angeles|Chicago|Denver|Phoenix|Anchorage|Detroit|Toronto|Vancouver|Edmonton|Winnipeg|Halifax|St_Johns)$)/,
    summary: 'Dishes from the US, Canada, Australia and New Zealand.',
  },
  {
    id: 'latin-american-caribbean',
    countries: 'MX AR CU BR HN PE PR CL CO JM VE GT CR EC UY BO PA DO PY SV NI HT TT BZ',
    zone: /^America\/(Argentina\/|Mexico_City|Tijuana|Cancun|Buenos_Aires|Havana|Sao_Paulo|Lima|Puerto_Rico|Santiago|Bogota|Jamaica|Caracas|Guatemala|Costa_Rica|Guayaquil|Montevideo|Panama|Santo_Domingo)/,
    summary: 'Mexican, Brazilian, Caribbean and other Latin American dishes.',
  },
  {
    id: 'sub-saharan-african',
    countries: 'NG ET SD SO AO NA ZA KE GH TZ UG SN CM ZW ZM RW MW MZ BW CD CI',
    zone: /^Africa\//,
    summary: 'Nigerian, Ethiopian, Sudanese, Somali, Angolan and Namibian dishes.',
  },
];

export function deviceRegion() {
  try {
    const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
    return { timeZone, locale };
  } catch {
    return { timeZone: '', locale: '' };
  }
}

export function suggestPacks(packs: RemotePackEntry[], { timeZone, locale }: ReturnType<typeof deviceRegion>) {
  const country = locale.match(/^[a-z]{2,3}[-_](?:[a-z]{4}[-_])?([a-z]{2})(?:[-_]|$)/i)?.[1]?.toUpperCase();
  const zoneRegion = regions.find(item => item.zone.test(timeZone));
  const localeRegion = regions.find(item => country && item.countries.split(' ').includes(country));
  const region = zoneRegion ?? localeRegion;
  const compatible = packs.filter(pack => pack.schema_version === 2);
  const global = compatible.find(pack => pack.pack_id === 'all-in-one' || pack.tags.includes('all-in-one'));
  const cuisines = compatible.filter(pack => pack !== global && pack.kind === 'regional');
  // Never fall back to a conflicting language preference if the local pack is missing.
  const local = cuisines.find(pack => pack.pack_id === region?.id)
    ?? (country && (!zoneRegion || zoneRegion === localeRegion)
      ? cuisines.find(pack => pack.region?.toUpperCase() === country) : undefined);
  return { global, cuisines, local, recommended: local ?? global ?? cuisines.find(pack => pack.recommended) ?? cuisines[0] };
}

type LocalPack = Pick<InstalledPack, 'pack_id' | 'meta' | 'enabled'> & { mounted: boolean };

export function packAction(entry: RemotePackEntry, installed: readonly LocalPack[]) {
  const status = classifyRemotePackStatus(entry, installed);
  if (status === 'update_available') return 'update';
  if (status !== 'installed') return 'download';
  return installed.find(pack => pack.pack_id === entry.pack_id)?.enabled ? 'start' : 'enable';
}

export function cuisineSummary(pack: RemotePackEntry) {
  return regions.find(region => region.id === pack.pack_id)?.summary ?? 'A collection of regional foods.';
}
