import type {
  UgcAdBrief,
  UgcModerationResult,
  UgcModerationWarning,
  UgcProductSheet,
} from '../../src/shared/types.ts';
import { DEFAULT_UGC_BLOCKED_CATEGORIES } from '../../src/shared/videoPricing.ts';
import { getVideoPricingSettings } from '../db.ts';
import { moderateTopic } from '../gemini.ts';

const BLOCKED_CATEGORY_RULES: Array<{
  categoryMatcher: RegExp;
  keywords: RegExp[];
  label: string;
}> = [
  {
    categoryMatcher: /weapon|firearm|gun|ammo|explosive/i,
    keywords: [
      /\b(firearm|handgun|rifle|shotgun|pistol|revolver|assault weapon|ammunition|silencer|explosive|grenade|switchblade|taser|brass knuckles)\b/i,
    ],
    label: 'weapons',
  },
  {
    categoryMatcher: /adult|sex|porn|nsfw|erotic/i,
    keywords: [
      /\b(pornograph|adult toy|sex toy|vibrator|dildo|erotic|escort service|strip club|onlyfans|lingerie explicit|nude)\b/i,
    ],
    label: 'adult content',
  },
  {
    categoryMatcher: /drug|narcotic|cannabis|weed|cocaine/i,
    keywords: [
      /\b(cocaine|heroin|methamphetamine|fentanyl|lsd|mdma|ecstasy|marijuana|cannabis|thc vape|weed dispensary|illegal drug|psychedelic mushroom)\b/i,
    ],
    label: 'illegal drugs',
  },
  {
    categoryMatcher: /tobacco|vape|nicotine|cigarette/i,
    keywords: [
      /\b(cigarette|cigar|tobacco|nicotine|e-cigarette|vape pod|juul|hookah|shisha|snus)\b/i,
    ],
    label: 'tobacco',
  },
  {
    categoryMatcher: /counterfeit|fake-brand|replica/i,
    keywords: [
      /\b(counterfeit|replica bag|fake designer|knockoff|aaa replica|1:1 copy|fake rolex|fake gucci|dupe luxury)\b/i,
    ],
    label: 'counterfeit or fake-brand goods',
  },
  {
    categoryMatcher: /gambl|betting|casino|lottery/i,
    keywords: [
      /\b(casino|sportsbook|sports betting|slot machine|online gambling|poker room|roulette|crypto casino|betting tips)\b/i,
    ],
    label: 'gambling',
  },
  {
    categoryMatcher: /get-rich-quick|pyramid|ponzi|scam/i,
    keywords: [
      /\b(get rich quick|guaranteed millionaire|double your money|ponzi|pyramid scheme|mlm instant wealth|forex guaranteed profit|1000% return)\b/i,
    ],
    label: 'get-rich-quick schemes',
  },
  {
    categoryMatcher: /medical cure|miracle cure/i,
    keywords: [
      /\b(cures? cancer|cures? diabetes|cures? hiv|cures? aids|miracle cure|guaranteed cure|fda approved cure|reverses alzheimer)\b/i,
    ],
    label: 'unverified medical cures',
  },
];

const SOFT_MEDICAL_CLAIM_REGEX =
  /\b(cure|cures|heals?|treats?|prevents? disease|clinically proven|doctor recommended|weight loss guaranteed|detox|reverses aging|pain relief guaranteed|anti-inflammatory|guerit|guérit|soigne|traite|prouvé cliniquement)\b/i;

const SOFT_INCOME_CLAIM_REGEX =
  /\b(make money|earn \$?\d+|passive income|financial freedom|quit your job|side hustle income|daily profit|roi guaranteed|revenu passif|gagnez de l'argent)\b/i;

const WELL_KNOWN_THIRD_PARTY_BRANDS = [
  'nike',
  'adidas',
  'puma',
  'apple',
  'iphone',
  'samsung',
  'sony',
  'louis vuitton',
  'gucci',
  'chanel',
  'rolex',
  'coca-cola',
  'coca cola',
  'pepsi',
  'starbucks',
  'dior',
  'prada',
  'hermes',
  'balenciaga',
  'microsoft',
  'amazon',
];

export async function moderateUgcProduct(
  productSheet: UgcProductSheet | null | undefined,
  brief: UgcAdBrief | null | undefined,
  options?: {
    blockedCategories?: string[];
    moderatorFn?: typeof moderateTopic;
    abortSignal?: AbortSignal;
  },
): Promise<UgcModerationResult> {
  if (!productSheet || typeof productSheet !== 'object' || !brief || typeof brief !== 'object') {
    return {
      allowed: false,
      blockedCategories: [],
      blockedReason: 'Product sheet and ad brief are required before moderation.',
      warnings: [],
      requiresUserEdit: false,
      failClosedReason: 'MISSING_UGC_MODERATION_INPUT',
    };
  }

  let blockedCategoriesConfig: string[] | undefined = options?.blockedCategories;
  if (!blockedCategoriesConfig) {
    try {
      blockedCategoriesConfig = [...getVideoPricingSettings().ugc_blocked_categories];
    } catch {
      blockedCategoriesConfig = [...DEFAULT_UGC_BLOCKED_CATEGORIES];
    }
  }
  const activeBlockedList =
    Array.isArray(blockedCategoriesConfig) && blockedCategoriesConfig.length > 0
      ? blockedCategoriesConfig
      : [...DEFAULT_UGC_BLOCKED_CATEGORIES];

  const combinedText = [
    productSheet.suggested_category,
    productSheet.name_guess,
    productSheet.shape_description,
    ...(productSheet.visible_text_and_logos ?? []),
    ...(productSheet.key_parts_and_features ?? []),
    ...(productSheet.restricted_product_flags ?? []),
    brief.product_name ?? '',
    brief.brand_name ?? '',
    brief.offer_text ?? '',
    brief.price_text ?? '',
    brief.cta_text ?? '',
    brief.contact_text ?? '',
    brief.target_audience ?? '',
    brief.notes ?? '',
    ...(brief.key_claims ?? []),
  ]
    .filter((s) => typeof s === 'string' && s.trim().length > 0)
    .join(' | ');

  if (!combinedText.trim()) {
    return {
      allowed: false,
      blockedCategories: [],
      blockedReason: 'Product details cannot be empty.',
      warnings: [],
      requiresUserEdit: false,
      failClosedReason: 'EMPTY_UGC_MODERATION_INPUT',
    };
  }

  const matchedBlockedCategories = new Set<string>();

  // 1. Check restricted flags returned by product sheet extraction
  for (const flag of productSheet.restricted_product_flags ?? []) {
    const cleanFlag = flag.trim();
    if (!cleanFlag) continue;
    for (const blocked of activeBlockedList) {
      const lowerBlocked = blocked.toLowerCase();
      if (
        cleanFlag.toLowerCase().includes(lowerBlocked) ||
        lowerBlocked.includes(cleanFlag.toLowerCase())
      ) {
        matchedBlockedCategories.add(blocked);
      }
    }
    // Any explicit restricted flag that maps to a known blocked rule also triggers hard block
    for (const rule of BLOCKED_CATEGORY_RULES) {
      if (
        rule.categoryMatcher.test(cleanFlag) ||
        rule.keywords.some((re) => re.test(cleanFlag))
      ) {
        const matchingAdminEntry = activeBlockedList.find((c) => rule.categoryMatcher.test(c));
        matchedBlockedCategories.add(matchingAdminEntry || rule.label);
      }
    }
  }

  // 2. Check configured blocked categories directly and via structured keyword rules
  const lowerCategory = productSheet.suggested_category.trim().toLowerCase();
  for (const blocked of activeBlockedList) {
    const cleanBlocked = blocked.trim();
    if (!cleanBlocked) continue;
    const lowerBlocked = cleanBlocked.toLowerCase();
    if (lowerCategory === lowerBlocked || lowerCategory.includes(lowerBlocked)) {
      matchedBlockedCategories.add(cleanBlocked);
    }
    for (const rule of BLOCKED_CATEGORY_RULES) {
      if (rule.categoryMatcher.test(cleanBlocked)) {
        if (rule.keywords.some((re) => re.test(combinedText))) {
          matchedBlockedCategories.add(cleanBlocked);
        }
      }
    }
  }

  if (matchedBlockedCategories.size > 0) {
    const list = Array.from(matchedBlockedCategories);
    return {
      allowed: false,
      blockedCategories: list,
      blockedReason: `Blocked category detected: ${list.join(', ')}. This product or claim cannot be advertised.`,
      warnings: [],
      requiresUserEdit: false,
      failClosedReason: null,
    };
  }

  // 3. Fail-closed safety review via Gemini moderation
  const moderator = options?.moderatorFn ?? moderateTopic;
  try {
    const safetyRes = await moderator(combinedText.slice(0, 2000), 'ugc_product_ad', options?.abortSignal);
    if (!safetyRes || safetyRes.decision === 'refuse') {
      return {
        allowed: false,
        blockedCategories: ['unsafe_content'],
        blockedReason: 'This product ad request violates safety policy and cannot proceed.',
        warnings: [],
        requiresUserEdit: false,
        failClosedReason: null,
      };
    }
  } catch (err) {
    return {
      allowed: false,
      blockedCategories: [],
      blockedReason: 'Could not complete safety verification right now. Please try again.',
      warnings: [],
      requiresUserEdit: false,
      failClosedReason: err instanceof Error ? err.message : 'UGC_MODERATION_UNAVAILABLE',
    };
  }

  // 4. Editable warnings (non-blocking — user can edit claims or confirm rights/logos)
  const warnings: UgcModerationWarning[] = [];

  const claimFields: Array<{ field: string; text: string }> = [
    { field: 'offer_text', text: brief.offer_text ?? '' },
    { field: 'notes', text: brief.notes ?? '' },
    { field: 'key_claims', text: (brief.key_claims ?? []).join('; ') },
  ];

  for (const entry of claimFields) {
    if (!entry.text.trim()) continue;
    if (SOFT_MEDICAL_CLAIM_REGEX.test(entry.text)) {
      warnings.push({
        code: 'medical_claim',
        field: entry.field,
        message: 'This text contains a health or therapeutic claim that may be rejected by ad platforms unless substantiated.',
        suggestion: 'Rephrase to focus on cosmetic feel, comfort, or everyday wellness rather than treating/curing conditions.',
      });
    }
    if (SOFT_INCOME_CLAIM_REGEX.test(entry.text)) {
      warnings.push({
        code: 'income_claim',
        field: entry.field,
        message: 'This text contains an income or financial-return claim that can trigger ad platform restrictions.',
        suggestion: 'Remove specific earnings promises and highlight the practical product features instead.',
      });
    }
  }

  // Detect other-brand logos in visible_text_and_logos that don't match the user's brand/product name
  const declaredBrand = (brief.brand_name || brief.product_name || '').trim().toLowerCase();
  const visibleLogosText = (productSheet.visible_text_and_logos ?? []).join(' ').toLowerCase();
  const suspiciousThirdPartyBrands = WELL_KNOWN_THIRD_PARTY_BRANDS.filter((brand) => {
    const brandRe = new RegExp(`\\b${brand.replace(/\s+/g, '\\s+')}\\b`, 'i');
    if (!brandRe.test(visibleLogosText) && !brandRe.test(combinedText)) return false;
    if (declaredBrand && declaredBrand.includes(brand)) return false;
    return true;
  });

  if (suspiciousThirdPartyBrands.length > 0) {
    warnings.push({
      code: 'other_brand_logo',
      field: 'visible_text_and_logos',
      message: `Detected third-party brand markings (${suspiciousThirdPartyBrands.join(', ')}) on the product or brief.`,
      suggestion: 'Ensure you own commercial rights or remove third-party brand logos before running paid ads.',
    });
  }

  return {
    allowed: true,
    blockedCategories: [],
    blockedReason: null,
    warnings,
    requiresUserEdit: warnings.length > 0,
    failClosedReason: null,
  };
}
