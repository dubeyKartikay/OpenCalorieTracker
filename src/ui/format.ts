import { kcalToKj, kjToKcal } from '../domain';

const DIGITS = '0123456789';
const BACKSPACE = '⌫';
const DECIMAL = '.';

const numbers = new Map<number, Intl.NumberFormat>();
export function number(value: number | null | undefined, digits = 0) {
  if (value == null || !Number.isFinite(value)) return '—';
  let formatter = numbers.get(digits);
  if (!formatter) {
    formatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: digits });
    numbers.set(digits, formatter);
  }
  return formatter.format(value);
}

// Keep keypad state in ASCII for storage and calculations, even when the
// displayed decimal separator is a comma. Barcodes bypass this formatting.
export function decimalSeparator(locale?: string) {
  const formatter = new Intl.NumberFormat(locale, { numberingSystem: 'latn' });
  return formatter.formatToParts?.(1.5).find(part => part.type === 'decimal')?.value
    ?? formatter.format(1.5).match(/[.,٫]/)?.[0] ?? '.';
}

export const deviceDecimal = decimalSeparator();
const keypadFormatter = new Intl.NumberFormat(undefined, { numberingSystem: 'latn' });

export function parseDecimalInput(text: string, separator = deviceDecimal): number {
  return Number(separator === '.' ? text : text.replace(separator, '.'));
}

/** Preserve trailing decimal separators and fractional zeros while typing. */
export function formatDraftNumber(raw: string, locale?: string): string {
  if (raw === '' || raw === '.') return '0';
  const dot = raw.indexOf('.');
  const whole = dot < 0 ? raw : raw.slice(0, dot);
  const fraction = dot < 0 ? '' : raw.slice(dot + 1);
  const grouped = Number.isSafeInteger(Number(whole))
    ? (locale ? Number(whole).toLocaleString(locale, { numberingSystem: 'latn' }) : keypadFormatter.format(Number(whole)))
    : whole;
  return dot < 0 ? grouped : `${grouped}${locale ? decimalSeparator(locale) : deviceDecimal}${fraction}`;
}

export const energyValue = (kcal: number | null | undefined, unit: 'kcal' | 'kJ' = 'kcal') =>
  kcal == null || !Number.isFinite(kcal) ? null : unit === 'kJ' ? kcalToKj(kcal) : kcal;

export const toCanonicalKcal = (value: number, unit: 'kcal' | 'kJ' = 'kcal') =>
  unit === 'kJ' ? kjToKcal(value) : value;

export const energy = (kcal: number | null | undefined, unit: 'kcal' | 'kJ' = 'kcal') =>
  `${number(energyValue(kcal, unit))} ${unit}`;

/** Macro calorie percentage split shared by Food Detail and Recipe screens. */
export function macroShare(proteinG: number, carbsG: number, fatG: number): { protein: number; carbs: number; fat: number } {
  const p = Math.max(0, proteinG) * 4;
  const c = Math.max(0, carbsG) * 4;
  const f = Math.max(0, fatG) * 9;
  const total = p + c + f;
  if (total <= 0) return { protein: 0, carbs: 0, fat: 0 };
  return {
    protein: Math.round((p / total) * 100),
    carbs: Math.round((c / total) * 100),
    fat: Math.round((f / total) * 100),
  };
}

const parseCalendarDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00`) : new Date(value);

const shortDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const weekdayDate = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
export const formatShortDate = (value: string) => shortDate.format(parseCalendarDate(value));
export const formatWeekdayDate = (value: string) => weekdayDate.format(parseCalendarDate(value));

/**
 * Pure numeric-entry state machine shared by every keypad surface.
 * Leading zeros collapse (unless `digitString` is true, e.g. barcodes),
 * a second decimal point is ignored, and backspace bottoms out at `0` (or `''` when `allowEmpty`).
 */
export function applyKeypadKey(
  current: string,
  key: string,
  allowDecimal = true,
  allowEmpty = false,
  digitString = false,
): string {
  if (digitString) {
    if (key === BACKSPACE) return current.slice(0, -1);
    if (key.length !== 1 || !DIGITS.includes(key)) return current;
    return `${current}${key}`;
  }

  const base = current.replace(/^0+(?=\d)/, '');

  if (key === BACKSPACE) {
    const trimmed = base.slice(0, -1);
    return trimmed === '' ? (allowEmpty ? '' : '0') : trimmed;
  }

  if (key === DECIMAL) {
    if (!allowDecimal || base.includes(DECIMAL)) return base;
    return base === '' ? '0.' : `${base}.`;
  }

  if (key.length !== 1 || !DIGITS.includes(key)) return base;

  if (base === '' || base === '0') return key;
  return `${base}${key}`;
}

/** Split an ordered list into fixed-size pages for swipe pagination. */
export function paginateList<T>(items: readonly T[], pageSize: number): T[][] {
  if (pageSize <= 0 || items.length === 0) return [];
  const pages: T[][] = [];
  for (let index = 0; index < items.length; index += pageSize) {
    pages.push(items.slice(index, index + pageSize));
  }
  return pages;
}
