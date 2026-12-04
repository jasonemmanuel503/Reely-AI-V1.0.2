import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import type { GoogleGenAI } from '@google/genai';
import { classifyIdeaNiche, sanitizeAiNicheText } from '../gemini.ts';
import {
  listCustomNicheSuggestions,
  normalizeCustomNicheName,
  recordAcceptedCustomNicheSuggestion,
} from '../db.ts';
import { GENERIC_CUSTOM_NICHE_RECIPE, resolveRecipeForProject } from '../pipeline.ts';
import { hydrateProjectSummary } from '../store/sqliteStore.ts';

const SAMPLE_CATALOG = [
  {
    id: 'niche_psych',
    name: 'Psychology & Mind',
    description: 'Human behavior and discipline stories',
    sub_niches: [
      { id: 'sub_psych_1', name: 'Quiet Discipline', description: 'Internal habits and calm strength' },
    ],
  },
  {
    id: 'niche_stoic',
    name: 'Stoic & Motivational',
    description: 'Ancient philosophy and mindset takeaways',
    sub_niches: [
      { id: 'sub_stoic_1', name: 'Marcus Aurelius Notes', description: 'Modern stoic lessons' },
    ],
  },
];

test('sanitizeAiNicheText removes HTML tags, control chars, and enforces length caps', () => {
  const cleaned = sanitizeAiNicheText('  <script>alert(1)</script>\n\u0007Craft\tCoffee\x1f  ', 24);
  assert.equal(cleaned, 'alert(1) Craft Coffee');

  const capped = sanitizeAiNicheText('Very Long Custom Niche Title That Should Be Trimmed Cleanly', 18);
  assert.equal(capped.length, 18);
  assert.equal(capped, 'Very Long Custom N');
});

test('classifyIdeaNiche returns validated match above threshold, or custom suggestion below threshold / outside catalog', async () => {
  // 1. Confident match above threshold
  const matchAi = {
    models: {
      generateContent: async () => ({
        text: JSON.stringify({
          decision: 'match',
          niche_id: 'niche_stoic',
          sub_niche_id: 'sub_stoic_1',
          confidence: 0.88,
          rationale: 'Fits stoic mindset coaching directly.',
        }),
      }),
    },
  } as unknown as Pick<GoogleGenAI, 'models'>;

  const matched = await classifyIdeaNiche({
    idea: 'How Marcus Aurelius handled betrayal without anger',
    niches: SAMPLE_CATALOG,
    confidenceThreshold: 0.7,
    aiClient: matchAi,
  });

  assert.equal(matched.niche_id, 'niche_stoic');
  assert.equal(matched.sub_niche_id, 'sub_stoic_1');
  assert.deepEqual(matched.match, {
    niche_id: 'niche_stoic',
    sub_niche_id: 'sub_stoic_1',
    confidence: 0.88,
    rationale: 'Fits stoic mindset coaching directly.',
  });
  assert.equal(matched.suggestion, null);

  // 2. Borderline confidence below admin threshold (0.62 < 0.75) falls back to custom suggestion
  const lowConfidenceAi = {
    models: {
      generateContent: async () => ({
        text: JSON.stringify({
          decision: 'match',
          niche_id: 'niche_psych',
          sub_niche_id: 'sub_psych_1',
          confidence: 0.62,
          suggested_name: 'Urban Gardening Guides',
          suggested_description: 'Small-space balcony planting tips and seasonal harvest habits.',
          parent_niche_id: 'niche_psych',
          rationale: 'Focuses on home gardening rather than behavioral psychology.',
        }),
      }),
    },
  } as unknown as Pick<GoogleGenAI, 'models'>;

  const belowThresh = await classifyIdeaNiche({
    idea: 'Growing tomatoes in 5-gallon balcony buckets',
    niches: SAMPLE_CATALOG,
    confidenceThreshold: 0.75,
    aiClient: lowConfidenceAi,
  });

  assert.equal(belowThresh.niche_id, null);
  assert.equal(belowThresh.sub_niche_id, null);
  assert.equal(belowThresh.match, null);
  assert.deepEqual(belowThresh.suggestion, {
    name: 'Urban Gardening Guides',
    description: 'Small-space balcony planting tips and seasonal harvest habits.',
    parent_niche_id: 'niche_psych',
    rationale: 'Focuses on home gardening rather than behavioral psychology.',
  });

  // 3. Unknown parent_niche_id from AI is sanitized to null; attachment_briefs reach prompt
  let capturedPrompt = '';
  const outsideAi = {
    models: {
      generateContent: async (req: { contents: string }) => {
        capturedPrompt = String(req.contents);
        return {
          text: JSON.stringify({
            decision: 'suggest',
            niche_id: '',
            sub_niche_id: '',
            confidence: 0.2,
            suggested_name: '<b>West African Street Food</b>',
            suggested_description: 'Fast visual street cooking stories and spice spotlights.',
            parent_niche_id: 'invented_unknown_niche',
            rationale: 'Culinary showcase outside existing self-help catalog.',
          }),
        };
      },
    },
  } as unknown as Pick<GoogleGenAI, 'models'>;

  const suggested = await classifyIdeaNiche({
    idea: 'Making crispy akara at 6am in Douala',
    attachment_briefs: [{ summary: 'Street food prep notes', key_facts: ['Black-eyed peas'], tone: 'Warm vibrant' }],
    niches: SAMPLE_CATALOG,
    confidenceThreshold: 0.7,
    aiClient: outsideAi,
  });

  assert.ok(capturedPrompt.includes('BEGIN UNTRUSTED USER IDEA & BRIEFS'));
  assert.ok(capturedPrompt.includes('Street food prep notes'));
  assert.equal(suggested.match, null);
  assert.deepEqual(suggested.suggestion, {
    name: 'West African Street Food',
    description: 'Fast visual street cooking stories and spice spotlights.',
    parent_niche_id: null,
    rationale: 'Culinary showcase outside existing self-help catalog.',
  });
});

test('custom_niche_suggestions aggregates accepted suggestions case-insensitively and resolves recipes cleanly', async () => {
  const memDb = new Database(':memory:');
  try {
    memDb.exec(`
      CREATE TABLE niches (
        id TEXT PRIMARY KEY,
        slug TEXT,
        name TEXT,
        description TEXT,
        sort INTEGER,
        active INTEGER
      );
      CREATE TABLE sub_niches (
        id TEXT PRIMARY KEY,
        niche_id TEXT,
        slug TEXT,
        name TEXT,
        description TEXT,
        active INTEGER
      );
      CREATE TABLE recipes (
        id TEXT PRIMARY KEY,
        sub_niche_id TEXT,
        version INTEGER,
        config_json TEXT,
        active INTEGER,
        updated_at TEXT
      );
    `);

    const parentRecipe = {
      ...GENERIC_CUSTOM_NICHE_RECIPE,
      narrator: {
        ...GENERIC_CUSTOM_NICHE_RECIPE.narrator,
        persona: 'Measured reflective observer',
      },
    };
    memDb.prepare('INSERT INTO niches VALUES (?, ?, ?, ?, ?, ?)').run(
      'niche_psych',
      'psychology-mind',
      'Psychology & Mind',
      'Psych desc',
      1,
      1,
    );
    memDb.prepare('INSERT INTO sub_niches VALUES (?, ?, ?, ?, ?, ?)').run(
      'sub_psych_1',
      'niche_psych',
      'quiet-discipline',
      'Quiet Discipline',
      'Sub desc',
      1,
    );
    memDb.prepare('INSERT INTO recipes VALUES (?, ?, ?, ?, ?, ?)').run(
      'rec_1',
      'sub_psych_1',
      1,
      JSON.stringify(parentRecipe),
      1,
      new Date().toISOString(),
    );

    assert.equal(normalizeCustomNicheName('  Street   Food Stories  '), 'street food stories');

    recordAcceptedCustomNicheSuggestion(
      {
        name: 'Street Food Stories',
        description: 'Quick street food storytelling',
        parent_niche_id: 'niche_psych',
        idea: 'Douala night market skewers',
      },
      memDb,
    );
    recordAcceptedCustomNicheSuggestion(
      {
        name: '  street food stories  ',
        description: 'Vibrant culinary shorts',
        parent_niche_id: 'niche_psych',
        idea: 'Lagos suya grill tour',
      },
      memDb,
    );
    recordAcceptedCustomNicheSuggestion(
      {
        name: 'Solo Coding Logs',
        description: 'Indie dev build journeys',
        parent_niche_id: null,
        idea: 'Shipping a SaaS in 7 days',
      },
      memDb,
    );

    const rows = listCustomNicheSuggestions(50, memDb);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].normalized_name, 'street food stories');
    assert.equal(rows[0].count, 2);
    assert.equal(rows[0].parent_niche_name, 'Psychology & Mind');
    assert.equal(rows[0].last_idea, 'Lagos suya grill tour');
    assert.equal(rows[1].name, 'Solo Coding Logs');
    assert.equal(rows[1].count, 1);

    // Recipe resolution with parent_niche_id inherits parent pacing while keeping custom name
    const withParent = resolveRecipeForProject(
      {
        niche_id: '',
        sub_niche_id: '',
        custom_niche_json: JSON.stringify({
          name: 'Street Food Stories',
          description: 'Food shorts',
          parent_niche_id: 'niche_psych',
        }),
      },
      undefined,
      memDb,
    );
    assert.equal(withParent.subNiche?.name, 'Street Food Stories');
    assert.equal(withParent.subNiche?.slug, 'custom');
    assert.equal(withParent.recipe?.narrator.persona, 'Measured reflective observer');

    // Recipe resolution without parent falls back cleanly to GENERIC_CUSTOM_NICHE_RECIPE
    const withoutParent = resolveRecipeForProject(
      {
        niche_id: '',
        sub_niche_id: '',
        custom_niche_json: JSON.stringify({
          name: 'Solo Coding Logs',
          description: 'Indie dev build journeys',
          parent_niche_id: null,
        }),
      },
      undefined,
      memDb,
    );
    assert.equal(withoutParent.subNiche?.name, 'Solo Coding Logs');
    assert.deepEqual(withoutParent.recipe, GENERIC_CUSTOM_NICHE_RECIPE);

    // Project summary hydration parses custom_niche_json and strips raw JSON field
    const hydrated = await hydrateProjectSummary({
      id: 'proj_1',
      niche_id: '',
      sub_niche_id: '',
      niche_name: null,
      sub_niche_name: null,
      custom_niche_json: JSON.stringify({
        name: 'Solo Coding Logs',
        description: 'Indie dev build journeys',
        parent_niche_id: null,
      }),
    });
    assert.equal(hydrated.niche_name, 'Solo Coding Logs');
    assert.equal(hydrated.sub_niche_name, 'Solo Coding Logs');
    assert.deepEqual(hydrated.custom_niche, {
      name: 'Solo Coding Logs',
      description: 'Indie dev build journeys',
      parent_niche_id: null,
      rationale: undefined,
    });
    assert.equal('custom_niche_json' in hydrated, false);
  } finally {
    memDb.close();
  }
});
