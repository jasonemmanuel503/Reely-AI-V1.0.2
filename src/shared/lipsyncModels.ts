export const LIPSYNC_MODEL_IDS = [
  'kling_v2_std',
  'veed_fabric_fast',
  'omnihuman_v2',
  'kling_v2_pro',
] as const;

export type LipSyncModelId = (typeof LIPSYNC_MODEL_IDS)[number];

export type LipSyncQualityTier = 'standard' | 'balanced' | 'studio' | 'pro';

export interface LipSyncModelSpec {
  id: LipSyncModelId;
  provider: 'fal';
  endpointId: string;
  name: string;
  shortLabel: string;
  tier: LipSyncQualityTier;
  badge: string;
  summary: string;
  bestFor: string;
  priceKey:
    | 'lipsync_kling_v2_std_per_sec'
    | 'lipsync_veed_fabric_480_per_sec'
    | 'lipsync_omnihuman_v2_per_sec'
    | 'lipsync_kling_v2_pro_per_sec';
  costSettingKey:
    | 'api_cost_lipsync_kling_v2_std_usd'
    | 'api_cost_lipsync_veed_fabric_480_usd'
    | 'api_cost_lipsync_omnihuman_v2_usd'
    | 'api_cost_lipsync_kling_v2_pro_usd';
  defaultCreditsPerSec: number;
  defaultWholesaleUsdPerSec: number;
  estimatedEtaSecPerClip: number;
  extraInput?: Record<string, unknown>;
  recommended?: boolean;
}

export const DEFAULT_LIPSYNC_MODEL_ID: LipSyncModelId = 'kling_v2_std';
export const DEFAULT_LIPSYNC_MAX_CLIP_SECONDS = 15;
export const MIN_LIPSYNC_CLIP_SECONDS = 3;
export const MAX_LIPSYNC_CLIP_SECONDS = 30;

export const LIPSYNC_MODELS: LipSyncModelSpec[] = [
  {
    id: 'kling_v2_std',
    provider: 'fal',
    endpointId: 'fal-ai/kling-video/ai-avatar/v2/standard',
    name: 'Kling Avatar v2 Standard',
    shortLabel: 'Kling v2 Standard',
    tier: 'standard',
    badge: 'Best Value',
    summary: 'Clean, steady mouth sync and subtle head motion at the lowest credit cost.',
    bestFor: 'Realistic & stylized characters',
    priceKey: 'lipsync_kling_v2_std_per_sec',
    costSettingKey: 'api_cost_lipsync_kling_v2_std_usd',
    defaultCreditsPerSec: 20,
    defaultWholesaleUsdPerSec: 0.0562,
    estimatedEtaSecPerClip: 25,
    recommended: true,
  },
  {
    id: 'veed_fabric_fast',
    provider: 'fal',
    endpointId: 'fal-ai/veed/fabric-1.0',
    name: 'VEED Fabric 1.0 (Fast)',
    shortLabel: 'VEED Fabric Fast',
    tier: 'balanced',
    badge: 'Expressive',
    summary: 'Fast expressive facial micro-movements and crisp English/French articulation.',
    bestFor: 'Fast delivery & upper-body talkers',
    priceKey: 'lipsync_veed_fabric_480_per_sec',
    costSettingKey: 'api_cost_lipsync_veed_fabric_480_usd',
    defaultCreditsPerSec: 28,
    defaultWholesaleUsdPerSec: 0.08,
    estimatedEtaSecPerClip: 18,
    extraInput: { resolution: '480p' },
  },
  {
    id: 'omnihuman_v2',
    provider: 'fal',
    endpointId: 'bytedance/omnihuman/v2',
    name: 'OmniHuman v2 Cinema',
    shortLabel: 'OmniHuman v2',
    tier: 'studio',
    badge: 'Cinema',
    summary: 'Natural gestures, head turns, and upper-body expression matched to narration.',
    bestFor: 'Storytelling & dramatic close-ups',
    priceKey: 'lipsync_omnihuman_v2_per_sec',
    costSettingKey: 'api_cost_lipsync_omnihuman_v2_usd',
    defaultCreditsPerSec: 36,
    defaultWholesaleUsdPerSec: 0.105,
    estimatedEtaSecPerClip: 35,
  },
  {
    id: 'kling_v2_pro',
    provider: 'fal',
    endpointId: 'fal-ai/kling-video/ai-avatar/v2/pro',
    name: 'Kling Avatar v2 Pro',
    shortLabel: 'Kling v2 Pro',
    tier: 'pro',
    badge: 'Ultra Pro',
    summary: 'Maximum lip accuracy, sharp lighting fidelity, and fine detail preservation.',
    bestFor: 'Hero hooks & flagship reels',
    priceKey: 'lipsync_kling_v2_pro_per_sec',
    costSettingKey: 'api_cost_lipsync_kling_v2_pro_usd',
    defaultCreditsPerSec: 40,
    defaultWholesaleUsdPerSec: 0.115,
    estimatedEtaSecPerClip: 40,
  },
];

export const LIPSYNC_MODEL_MAP: Record<LipSyncModelId, LipSyncModelSpec> = LIPSYNC_MODELS.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<LipSyncModelId, LipSyncModelSpec>,
);

export function isValidLipSyncModelId(raw?: string | null): raw is LipSyncModelId {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(LIPSYNC_MODEL_MAP, raw);
}

export function normalizeLipSyncModelId(
  raw?: string | null,
  fallback: LipSyncModelId = DEFAULT_LIPSYNC_MODEL_ID,
): LipSyncModelId {
  if (isValidLipSyncModelId(raw)) return raw;
  return isValidLipSyncModelId(fallback) ? fallback : DEFAULT_LIPSYNC_MODEL_ID;
}

export function getLipSyncModelSpec(raw?: string | null): LipSyncModelSpec {
  return LIPSYNC_MODEL_MAP[normalizeLipSyncModelId(raw)];
}

export function getLipSyncCreditsPerSec(
  modelId?: string | null,
  customPrices?: Partial<Record<string, number>>,
): number {
  const spec = getLipSyncModelSpec(modelId);
  const priceVal = customPrices?.[spec.priceKey];
  if (typeof priceVal === 'number' && Number.isFinite(priceVal) && priceVal >= 0) {
    return priceVal;
  }
  const fallbackVal = customPrices?.lipsync_per_second;
  if (typeof fallbackVal === 'number' && Number.isFinite(fallbackVal) && fallbackVal > 0) {
    return fallbackVal;
  }
  return spec.defaultCreditsPerSec;
}

export function getLipSyncWholesaleUsdPerSec(
  modelId?: string | null,
  unitCosts?: Partial<Record<string, number>>,
): number {
  const spec = getLipSyncModelSpec(modelId);
  const costVal = unitCosts?.[spec.costSettingKey];
  if (typeof costVal === 'number' && Number.isFinite(costVal) && costVal >= 0) {
    return costVal;
  }
  return spec.defaultWholesaleUsdPerSec;
}

export function clampLipSyncMaxSeconds(raw?: number | string | null): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIPSYNC_MAX_CLIP_SECONDS;
  return Math.min(MAX_LIPSYNC_CLIP_SECONDS, Math.max(MIN_LIPSYNC_CLIP_SECONDS, Math.round(parsed)));
}

export function computeLipSyncMarginStats(params: {
  creditsPerSec: number;
  wholesaleUsdPerSec: number;
  creditValueXaf: number;
  usdToXaf: number;
}): {
  revenuePerSecXaf: number;
  wholesalePerSecXaf: number;
  netMarginPerSecXaf: number;
  marginPct: number;
  minCreditsFor50PctMargin: number;
} {
  const creditValueXaf = Math.max(0.01, params.creditValueXaf);
  const usdToXaf = Math.max(1, params.usdToXaf);
  const revenuePerSecXaf = params.creditsPerSec * creditValueXaf;
  const wholesalePerSecXaf = params.wholesaleUsdPerSec * usdToXaf;
  const netMarginPerSecXaf = revenuePerSecXaf - wholesalePerSecXaf;
  const marginPct =
    revenuePerSecXaf > 0
      ? Number(((netMarginPerSecXaf / revenuePerSecXaf) * 100).toFixed(1))
      : 0;
  const minCreditsFor50PctMargin = Math.ceil((wholesalePerSecXaf * 2) / creditValueXaf);
  return {
    revenuePerSecXaf: Number(revenuePerSecXaf.toFixed(1)),
    wholesalePerSecXaf: Number(wholesalePerSecXaf.toFixed(1)),
    netMarginPerSecXaf: Number(netMarginPerSecXaf.toFixed(1)),
    marginPct,
    minCreditsFor50PctMargin,
  };
}
