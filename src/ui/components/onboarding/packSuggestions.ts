import { classifyRemotePackStatus, type RemotePackEntry } from '../../../catalog/remotePacks';
import type { InstalledPack } from '../../../storage';

// Match known time zones before language preferences, which may be unrelated
// to where someone lives. Never infer a cuisine from an entire continent.
const zones: Record<string, string> = {
  IN: 'Asia/Calcutta Asia/Kolkata',
  LK: 'Asia/Colombo',
  KE: 'Africa/Nairobi',
  ZA: 'Africa/Johannesburg',
  PK: 'Asia/Karachi',
  NP: 'Asia/Kathmandu Asia/Katmandu',
  BD: 'Asia/Dhaka',
  CN: 'Asia/Shanghai Asia/Urumqi',
  HK: 'Asia/Hong_Kong',
  MO: 'Asia/Macau',
  TW: 'Asia/Taipei',
  JP: 'Asia/Tokyo',
  KR: 'Asia/Seoul',
  TH: 'Asia/Bangkok',
  VN: 'Asia/Saigon Asia/Ho_Chi_Minh',
  PH: 'Asia/Manila',
  ID: 'Asia/Jakarta Asia/Makassar Asia/Pontianak Asia/Jayapura',
  MY: 'Asia/Kuala_Lumpur Asia/Kuching',
  KH: 'Asia/Phnom_Penh',
  LA: 'Asia/Vientiane',
  MN: 'Asia/Ulaanbaatar Asia/Hovd',
  TR: 'Europe/Istanbul',
  MA: 'Africa/Casablanca',
  EG: 'Africa/Cairo',
  LY: 'Africa/Tripoli',
  LB: 'Asia/Beirut',
  IQ: 'Asia/Baghdad',
  PS: 'Asia/Gaza Asia/Hebron',
  SA: 'Asia/Riyadh',
  IL: 'Asia/Jerusalem',
  GB: 'Europe/London',
  IE: 'Europe/Dublin',
  FR: 'Europe/Paris',
  ES: 'Europe/Madrid Atlantic/Canary',
  IT: 'Europe/Rome',
  DE: 'Europe/Berlin',
  GR: 'Europe/Athens',
  PT: 'Europe/Lisbon Atlantic/Azores Atlantic/Madeira',
  SE: 'Europe/Stockholm',
  CH: 'Europe/Zurich',
  RU: 'Europe/Moscow Europe/Kaliningrad Asia/Vladivostok Asia/Yekaterinburg',
  PL: 'Europe/Warsaw',
  NL: 'Europe/Amsterdam',
  HU: 'Europe/Budapest',
  DK: 'Europe/Copenhagen',
  NO: 'Europe/Oslo',
  AT: 'Europe/Vienna',
  BE: 'Europe/Brussels',
  CZ: 'Europe/Prague',
  FI: 'Europe/Helsinki',
  IS: 'Atlantic/Reykjavik',
  US: 'Pacific/Honolulu America/New_York America/Los_Angeles America/Chicago America/Denver America/Phoenix America/Anchorage America/Detroit',
  CA: 'America/Toronto America/Vancouver America/Edmonton America/Winnipeg America/Halifax America/St_Johns America/Regina',
  NZ: 'Pacific/Auckland Pacific/Chatham',
  MX: 'America/Mexico_City America/Tijuana America/Cancun America/Monterrey',
  AR: 'America/Buenos_Aires',
  CU: 'America/Havana',
  BR: 'America/Sao_Paulo America/Manaus America/Recife America/Fortaleza',
  HN: 'America/Tegucigalpa',
  PE: 'America/Lima',
  PR: 'America/Puerto_Rico',
  CL: 'America/Santiago',
  CO: 'America/Bogota',
  JM: 'America/Jamaica',
  VE: 'America/Caracas',
  GT: 'America/Guatemala',
  CR: 'America/Costa_Rica',
  EC: 'America/Guayaquil',
  DO: 'America/Santo_Domingo',
  HT: 'America/Port-au-Prince',
  TT: 'America/Port_of_Spain',
  NG: 'Africa/Lagos',
  ET: 'Africa/Addis_Ababa',
  SD: 'Africa/Khartoum',
  SO: 'Africa/Mogadishu',
  AO: 'Africa/Luanda',
  NA: 'Africa/Windhoek',
};
const zoneCountries = new Map(Object.entries(zones).flatMap(([country, list]) =>
  list.split(' ').map(zone => [zone, country] as const)));

export function deviceCountry({ timeZone, locale }: ReturnType<typeof deviceRegion>) {
  if (timeZone.startsWith('Australia/')) return 'AU';
  if (timeZone.startsWith('America/Argentina/')) return 'AR';
  const country = zoneCountries.get(timeZone);
  if (country) return country;
  const localeCountry = locale.match(/^[a-z]{2,3}[-_](?:[a-z]{4}[-_])?([a-z]{2})(?:[-_]|$)/i)?.[1]?.toUpperCase();
  // Unknown geographic zones should not default to the phone language's region.
  if (timeZone.includes('/') && !timeZone.startsWith('Etc/')) return undefined;
  return localeCountry;
}

export function deviceRegion() {
  try {
    const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
    return { timeZone: timeZone ?? '', locale: locale ?? '' };
  } catch {
    return { timeZone: '', locale: '' };
  }
}

export function suggestPacks(packs: RemotePackEntry[], { timeZone, locale }: ReturnType<typeof deviceRegion>) {
  const country = deviceCountry({ timeZone, locale });
  const compatible = packs.filter(pack => pack.schema_version === 2);
  const global = compatible.find(pack => pack.pack_id === 'all-in-one' || pack.tags.includes('all-in-one'));
  const cuisines = compatible.filter(pack => pack !== global && pack.kind === 'regional');
  const local = country ? cuisines.find(pack => pack.region?.toUpperCase() === country)
    ?? cuisines.find(pack => pack.tags.includes(country)) : undefined;
  return { global, cuisines, local, recommended: local ?? global ?? cuisines.find(pack => pack.recommended) ?? cuisines[0] };
}

type LocalPack = Pick<InstalledPack, 'pack_id' | 'meta' | 'enabled'> & { mounted: boolean };

export function packAction(entry: RemotePackEntry, installed: readonly LocalPack[]) {
  const status = classifyRemotePackStatus(entry, installed);
  if (status === 'update_available') return 'update';
  if (status !== 'installed') return 'download';
  return installed.find(pack => pack.pack_id === entry.pack_id)?.enabled ? 'start' : 'enable';
}
