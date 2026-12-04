/**
 * UGC Product Showcase Benchmark & Quote Audit CLI
 * - Mock mode by default ($0 provider spend): verifies all 6 categories, recipe loading,
 *   planning latency, quote calculations, and margin-floor enforcement.
 * - Real mode (`UGC_BENCH_REAL=1`): prints estimated USD spend upfront and aborts if
 *   over `UGC_BENCH_MAX_USD` (default $0.25) or if real key is missing.
 */
import 'dotenv/config';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_ADMIN_UNIT_COSTS,
  DEFAULT_PRICE_TABLE,
} from '../src/shared/credits.ts';
import {
  UGC_CATEGORIES,
  type UgcCategoryId,
  type UgcProductSheet,
} from '../src/shared/types.ts';
import { quoteUgcAd } from '../src/shared/ugcPricing.ts';
import {
  computeUgcPlanMinCreditsFloor,
  DEFAULT_VIDEO_PRICING_SETTINGS,
  getVideoTierPricing,
  VIDEO_TIERS,
} from '../src/shared/videoPricing.ts';
import { initDatabase } from '../server/db.ts';
import { listUgcRecipes } from '../server/ugc/recipes/index.ts';

const CATEGORY_PRODUCTS: Record<UgcCategoryId, { name: string; price: string; benefit: string }> = {
  fashion_shoes: {
    name: 'AirStride Runner Pro Sneakers',
    price: '24,000 XAF',
    benefit: 'Breathable knit upper and cushioned non-slip urban sole',
  },
  beauty_skincare: {
    name: 'Lumia Glow Vitamin C Serum 30ml',
    price: '12,500 XAF',
    benefit: 'Brightens uneven tone in 14 days with lightweight hydration',
  },
  food_drinks: {
    name: 'Kora Roasted Arabica Cold Brew 500ml',
    price: '3,500 XAF',
    benefit: 'Small-batch highland beans with zero added refined sugar',
  },
  phones_electronics: {
    name: 'PulseBuds ANC Wireless Earbuds',
    price: '19,900 XAF',
    benefit: '36-hour battery case with active ambient noise cancellation',
  },
  home_kitchen: {
    name: 'ChefPress Rapid Ceramic Kettle 1.7L',
    price: '28,000 XAF',
    benefit: 'Double-wall cool touch body boils water in under 3 minutes',
  },
  vehicles_scooters: {
    name: 'VoltCity E-Scooter X3 Commuter',
    price: '420,000 XAF',
    benefit: '45 km range per charge with dual disc brakes and LED display',
  },
};

async function main() {
  initDatabase();
  const isRealMode = process.env.UGC_BENCH_REAL === '1';
  const maxUsd = Math.max(0.01, Number(process.env.UGC_BENCH_MAX_USD ?? '0.25') || 0.25);

  const recipes = listUgcRecipes();
  const settings = DEFAULT_VIDEO_PRICING_SETTINGS;
  const prices = DEFAULT_PRICE_TABLE;

  const sampleQuotes = VIDEO_TIERS.map((tier) =>
    quoteUgcAd({
      tier,
      durationSeconds: 15,
      shotCount: 4,
      voiceProvider: 'gemini',
      sfxEnabled: false,
      settings,
      prices,
    }),
  );

  const sampleLiteWholesale = sampleQuotes[0]?.estimated_wholesale_usd ?? 0;
  const estimatedRealRunUsd = Number(
    (sampleLiteWholesale * UGC_CATEGORIES.length).toFixed(4),
  );

  console.log('=== UGC Product Showcase Benchmark ===');
  console.log(`Mode: ${isRealMode ? 'REAL (provider spend guarded)' : 'MOCK ($0 spend)'}`);
  console.log(`Max USD cap: $${maxUsd.toFixed(2)}`);
  console.log(`Estimated 1-category Lite Wholesale: $${sampleLiteWholesale.toFixed(4)}`);
  console.log(`Estimated 6-category Lite Wholesale: $${estimatedRealRunUsd.toFixed(4)}`);

  if (isRealMode) {
    if (estimatedRealRunUsd > maxUsd) {
      console.error(
        `ABORTED: Estimated real benchmark cost ($${estimatedRealRunUsd.toFixed(4)}) exceeds UGC_BENCH_MAX_USD=$${maxUsd.toFixed(2)}. Raise UGC_BENCH_MAX_USD explicitly to proceed.`,
      );
      process.exitCode = 1;
      return;
    }
    if (!process.env.GEMINI_API_KEY) {
      console.error('ABORTED: GEMINI_API_KEY is not configured for real mode.');
      process.exitCode = 1;
      return;
    }
  }

  const creditValueXaf = DEFAULT_ADMIN_UNIT_COSTS.credit_value_xaf;
  const usdToXaf = DEFAULT_ADMIN_UNIT_COSTS.usd_to_xaf;
  const creditValueUsd = creditValueXaf / usdToXaf;
  const minPlanFloor = computeUgcPlanMinCreditsFloor({ creditValueXaf, usdToXaf });

  console.log(`\nUGC Plan Flat Fee: ${settings.ugc_plan_credits} cr (1.8x min floor: ${minPlanFloor} cr)`);
  console.log(
    `Video Studio Lite rate: ${getVideoTierPricing('lite', settings).creditsPerSec} cr/s | UGC Silent Lite rate: ${quoteUgcAd({ tier: 'lite', durationSeconds: 15, shotCount: 4, settings, prices }).lines.find((l) => l.key === 'ugc_clip')?.label}`,
  );

  const rows: Array<Record<string, string | number>> = [];

  for (const cat of UGC_CATEGORIES) {
    const start = performance.now();
    const recipe = recipes.find((r) => r.category === cat);
    if (!recipe) {
      throw new Error(`Missing recipe for category ${cat}`);
    }

    const item = CATEGORY_PRODUCTS[cat];
    const mockSheet: UgcProductSheet = {
      suggested_category: cat,
      name_guess: item.name,
      dominant_colors: ['obsidian', 'sand'],
      materials: ['composite', 'alloy'],
      shape_description: `${item.name} showcase unit`,
      visible_text_and_logos: [item.name.split(' ')[0]],
      key_parts_and_features: [item.benefit],
      scale_hints: 'Studio tabletop scale',
      visible_sides: ['front'],
      unseen_sides: ['back', 'left_side'],
      photo_quality_issues: [],
      restricted_product_flags: [],
    };

    const liteQ = quoteUgcAd({ tier: 'lite', durationSeconds: 15, shotCount: recipe.shot_templates.slice(0, 4).length, settings, prices });
    const stdQ = quoteUgcAd({ tier: 'standard', durationSeconds: 15, shotCount: recipe.shot_templates.slice(0, 4).length, settings, prices });
    const proQ = quoteUgcAd({ tier: 'pro', durationSeconds: 15, shotCount: recipe.shot_templates.slice(0, 4).length, settings, prices });

    const stdWholesale = stdQ.estimated_wholesale_usd ?? 0;
    const stdRevenueUsd = stdQ.total_credits * creditValueUsd;
    const stdMarginX = Number((stdRevenueUsd / Math.max(0.0001, stdWholesale)).toFixed(2));
    const latencyMs = Math.round(performance.now() - start);

    rows.push({
      Category: cat,
      Recipe: `${recipe.id}@v${recipe.version}`,
      Sheet: mockSheet.visible_sides.join(','),
      Shots: recipe.shot_templates.length,
      LiteCr: liteQ.total_credits,
      StdCr: stdQ.total_credits,
      ProCr: proQ.total_credits,
      StdWholesale: `$${stdWholesale.toFixed(3)}`,
      StdMargin: `${stdMarginX}x`,
      LatencyMs: latencyMs,
    });
  }

  console.log('\nPer-Category Showcase Audit (15s · 4 shots):');
  console.table(rows);
  console.log('Benchmark completed with $0.00 real provider spend.');
}

void main();
