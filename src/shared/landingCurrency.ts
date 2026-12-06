export const BASE_PLAN_CURRENCY = 'XAF';

export interface CurrencyOption {
  code: string;
  name: string;
}

export const CURRENCY_OPTIONS: CurrencyOption[] = [
  { code: 'USD', name: 'US dollar' },
  { code: 'EUR', name: 'Euro' },
  { code: 'GBP', name: 'British pound' },
  { code: 'CAD', name: 'Canadian dollar' },
  { code: 'AUD', name: 'Australian dollar' },
  { code: 'CHF', name: 'Swiss franc' },
  { code: 'JPY', name: 'Japanese yen' },
  { code: 'INR', name: 'Indian rupee' },
  { code: 'BRL', name: 'Brazilian real' },
  { code: 'MXN', name: 'Mexican peso' },
  { code: 'SGD', name: 'Singapore dollar' },
  { code: 'AED', name: 'UAE dirham' },
  { code: 'SAR', name: 'Saudi riyal' },
  { code: 'ZAR', name: 'South African rand' },
  { code: 'NGN', name: 'Nigerian naira' },
  { code: 'KES', name: 'Kenyan shilling' },
  { code: 'GHS', name: 'Ghanaian cedi' },
  { code: 'MAD', name: 'Moroccan dirham' },
  { code: 'XAF', name: 'Central African CFA franc' },
  { code: 'XOF', name: 'West African CFA franc' },
  { code: 'KRW', name: 'South Korean won' },
  { code: 'SEK', name: 'Swedish krona' },
  { code: 'NOK', name: 'Norwegian krone' },
  { code: 'DKK', name: 'Danish krone' },
  { code: 'PLN', name: 'Polish zloty' },
  { code: 'TRY', name: 'Turkish lira' },
  { code: 'NZD', name: 'New Zealand dollar' },
  { code: 'HKD', name: 'Hong Kong dollar' },
  { code: 'COP', name: 'Colombian peso' },
  { code: 'ARS', name: 'Argentine peso' },
  { code: 'CLP', name: 'Chilean peso' },
  { code: 'PHP', name: 'Philippine peso' },
  { code: 'IDR', name: 'Indonesian rupiah' },
  { code: 'MYR', name: 'Malaysian ringgit' },
  { code: 'THB', name: 'Thai baht' },
];

const CURRENCY_OPTION_MAP = new Map(CURRENCY_OPTIONS.map((item) => [item.code, item]));

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'HUF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

const COUNTRY_TO_CURRENCY: Record<string, string> = {
  US: 'USD',
  PR: 'USD',
  CA: 'CAD',
  GB: 'GBP',
  UK: 'GBP',
  AU: 'AUD',
  NZ: 'NZD',
  CH: 'CHF',
  JP: 'JPY',
  IN: 'INR',
  BR: 'BRL',
  MX: 'MXN',
  SG: 'SGD',
  AE: 'AED',
  SA: 'SAR',
  ZA: 'ZAR',
  NG: 'NGN',
  KE: 'KES',
  GH: 'GHS',
  MA: 'MAD',
  KR: 'KRW',
  SE: 'SEK',
  NO: 'NOK',
  DK: 'DKK',
  PL: 'PLN',
  TR: 'TRY',
  HK: 'HKD',
  CO: 'COP',
  AR: 'ARS',
  CL: 'CLP',
  PH: 'PHP',
  ID: 'IDR',
  MY: 'MYR',
  TH: 'THB',
  CM: 'XAF',
  GA: 'XAF',
  CG: 'XAF',
  TD: 'XAF',
  CF: 'XAF',
  GQ: 'XAF',
  SN: 'XOF',
  CI: 'XOF',
  BJ: 'XOF',
  BF: 'XOF',
  ML: 'XOF',
  NE: 'XOF',
  TG: 'XOF',
  GW: 'XOF',
  FR: 'EUR',
  DE: 'EUR',
  ES: 'EUR',
  IT: 'EUR',
  PT: 'EUR',
  NL: 'EUR',
  BE: 'EUR',
  AT: 'EUR',
  IE: 'EUR',
  FI: 'EUR',
  GR: 'EUR',
  LU: 'EUR',
  SK: 'EUR',
  SI: 'EUR',
  EE: 'EUR',
  LV: 'EUR',
  LT: 'EUR',
  MT: 'EUR',
  CY: 'EUR',
  HR: 'EUR',
};

export function currencyFromCountry(countryCode: string | null | undefined): string {
  if (!countryCode) return 'USD';
  const normalized = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(normalized)) return 'USD';
  return COUNTRY_TO_CURRENCY[normalized] ?? 'USD';
}

export function getCurrencyName(code: string): string {
  const upper = code.trim().toUpperCase();
  const known = CURRENCY_OPTION_MAP.get(upper);
  if (known) return known.name;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      const display = new Intl.DisplayNames(['en'], { type: 'currency' }).of(upper);
      if (display) return display;
    }
  } catch {
    // Ignore Intl errors on unsupported codes
  }
  return upper;
}

export function convertFromBaseCurrency(
  amountBase: number,
  targetCurrency: string,
  rates: Record<string, number>,
): number | null {
  if (!Number.isFinite(amountBase) || amountBase < 0) return null;
  if (amountBase === 0) return 0;
  if (targetCurrency === BASE_PLAN_CURRENCY) return amountBase;
  const basePerUsd = rates[BASE_PLAN_CURRENCY];
  const targetPerUsd = rates[targetCurrency];
  if (!basePerUsd || !targetPerUsd || !Number.isFinite(basePerUsd) || !Number.isFinite(targetPerUsd) || basePerUsd <= 0) {
    return null;
  }
  const usdValue = amountBase / basePerUsd;
  return usdValue * targetPerUsd;
}

/**
 * Clean display rounding:
 * - Zero remains 0
 * - Values >= 1 are rounded to the nearest whole currency unit (0 decimals)
 * - Values < 1 retain 2 decimal places
 */
export function roundDisplayPrice(rawAmount: number, currency: string): { value: number; decimals: number } {
  if (rawAmount <= 0) return { value: 0, decimals: 0 };
  if (ZERO_DECIMAL_CURRENCIES.has(currency) || rawAmount >= 1) {
    return { value: Math.round(rawAmount), decimals: 0 };
  }
  return { value: Math.round(rawAmount * 100) / 100, decimals: 2 };
}

export function formatLandingCurrency(amount: number, currency: string, roundForDisplay = true): string {
  const { value, decimals } = roundForDisplay
    ? roundDisplayPrice(amount, currency)
    : { value: amount, decimals: ZERO_DECIMAL_CURRENCIES.has(currency) ? 0 : 2 };
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    }).format(value);
  } catch {
    return `${currency} ${value.toLocaleString('en-US')}`;
  }
}
