import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildAssFilterExpr,
  buildMultiSceneAssContent,
  getCaptionFontsDir,
  resolveAssCaptionFont,
  verifyBundledCaptionFonts,
} from '../renderer.ts';
import {
  CAPTION_FONT_OPTIONS,
  CAPTION_FONTS,
  CAPTION_PRESET_OPTIONS,
  getCaptionMaxWords,
  getEffectiveCaptionPreset,
  resolveCaptionFontForScript,
} from '../../src/shared/renderSpec.ts';
import { CAPTION_PRESETS, type WordTimestamp } from '../../src/shared/types.ts';

const SAMPLE_NARRATION = 'Focus builds momentum fast';
const SAMPLE_WORD_TIMINGS: WordTimestamp[] = [
  { word: 'Focus', start_ms: 0, end_ms: 400 },
  { word: 'builds', start_ms: 400, end_ms: 900 },
  { word: 'momentum', start_ms: 900, end_ms: 1500 },
  { word: 'fast', start_ms: 1500, end_ms: 2000 },
];

function extractDialogueLines(assContent: string): string[] {
  return assContent
    .split('\n')
    .filter((line) => line.startsWith('Dialogue: '));
}

function extractStyleLine(assContent: string): string {
  const line = assContent.split('\n').find((l) => l.startsWith('Style: '));
  assert.ok(line, 'Expected ASS document to contain a Style: line');
  return line;
}

test('All 13 caption presets are registered, never silently replaced, and have positive word caps', () => {
  assert.equal(CAPTION_PRESETS.length, 13);
  assert.equal(CAPTION_PRESET_OPTIONS.length, 13);

  for (const preset of CAPTION_PRESETS) {
    assert.equal(
      getEffectiveCaptionPreset({ caption_preset: preset }, { caption_preset: 'bold_pop' }),
      preset,
      `Scene preset ${preset} must not be silently replaced`,
    );
    assert.equal(
      getEffectiveCaptionPreset({ caption_preset: null }, { caption_preset: preset }),
      preset,
      `Project preset ${preset} must not be silently replaced`,
    );
    assert.ok(getCaptionMaxWords(preset, '9:16') >= 1);
    assert.ok(getCaptionMaxWords(preset, '16:9') >= 1);
  }
});

test('Golden ASS output for every new caption preset with fixed word timings', () => {
  const renderGolden = (preset: (typeof CAPTION_PRESETS)[number], captionFont = 'Poppins') =>
    buildMultiSceneAssContent({
      width: 1080,
      height: 1920,
      aspectRatio: '9:16',
      preset,
      captionFont,
      languageCode: 'en',
      segments: [
        {
          startSec: 0,
          durationSec: 2,
          narrationText: SAMPLE_NARRATION,
          voiceSeconds: 2,
          wordTimings: SAMPLE_WORD_TIMINGS,
        },
      ],
    });

  // 1. word_pop
  assert.deepEqual(extractDialogueLines(renderGolden('word_pop')), [
    'Dialogue: 0,0:00:00.00,0:00:00.40,Default,,0,0,0,,{\\fscx76\\fscy76\\t(0,95,\\fscx118\\fscy118)\\t(95,210,\\fscx100\\fscy100)\\bord8\\shad3}FOCUS',
    'Dialogue: 0,0:00:00.40,0:00:00.90,Default,,0,0,0,,{\\fscx76\\fscy76\\t(0,95,\\fscx118\\fscy118)\\t(95,210,\\fscx100\\fscy100)\\bord8\\shad3}BUILDS',
    'Dialogue: 0,0:00:00.90,0:00:01.50,Default,,0,0,0,,{\\fscx76\\fscy76\\t(0,95,\\fscx118\\fscy118)\\t(95,210,\\fscx100\\fscy100)\\bord8\\shad3}MOMENTUM',
    'Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,{\\fscx76\\fscy76\\t(0,95,\\fscx118\\fscy118)\\t(95,210,\\fscx100\\fscy100)\\bord8\\shad3}FAST',
  ]);

  // 2. word_highlight
  assert.deepEqual(extractDialogueLines(renderGolden('word_highlight')), [
    'Dialogue: 0,0:00:00.00,0:00:00.40,Default,,0,0,0,,{\\c&H0015CCFA&\\fscx108\\fscy108}Focus{\\c&H00FFFFFF&\\fscx100\\fscy100} builds momentum fast',
    'Dialogue: 0,0:00:00.40,0:00:00.90,Default,,0,0,0,,Focus {\\c&H0015CCFA&\\fscx108\\fscy108}builds{\\c&H00FFFFFF&\\fscx100\\fscy100} momentum fast',
    'Dialogue: 0,0:00:00.90,0:00:01.50,Default,,0,0,0,,Focus builds {\\c&H0015CCFA&\\fscx108\\fscy108}momentum{\\c&H00FFFFFF&\\fscx100\\fscy100} fast',
    'Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,Focus builds momentum {\\c&H0015CCFA&\\fscx108\\fscy108}fast{\\c&H00FFFFFF&\\fscx100\\fscy100}',
  ]);

  // 3. karaoke_fill
  assert.deepEqual(extractDialogueLines(renderGolden('karaoke_fill')), [
    'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\kf40}Focus {\\kf50}builds {\\kf60}momentum {\\kf50}fast',
  ]);

  // 4. viral_stroke
  assert.deepEqual(extractDialogueLines(renderGolden('viral_stroke')), [
    'Dialogue: 0,0:00:00.00,0:00:00.40,Default,,0,0,0,,{\\c&H0047E0FD&\\bord10\\shad4\\fscx110\\fscy110}FOCUS{\\c&H00FFFFFF&\\fscx100\\fscy100} BUILDS MOMENTUM',
    'Dialogue: 0,0:00:00.40,0:00:00.90,Default,,0,0,0,,FOCUS {\\c&H0047E0FD&\\bord10\\shad4\\fscx110\\fscy110}BUILDS{\\c&H00FFFFFF&\\fscx100\\fscy100} MOMENTUM',
    'Dialogue: 0,0:00:00.90,0:00:01.50,Default,,0,0,0,,FOCUS BUILDS {\\c&H0047E0FD&\\bord10\\shad4\\fscx110\\fscy110}MOMENTUM{\\c&H00FFFFFF&\\fscx100\\fscy100}',
    'Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,{\\c&H0047E0FD&\\bord10\\shad4\\fscx110\\fscy110}FAST{\\c&H00FFFFFF&\\fscx100\\fscy100}',
  ]);

  // 5. typewriter
  assert.deepEqual(extractDialogueLines(renderGolden('typewriter')), [
    'Dialogue: 0,0:00:00.00,0:00:00.40,Default,,0,0,0,,F{\\alpha&HFF&\\t(80,160,\\alpha&H00&)}o{\\alpha&HFF&\\t(160,240,\\alpha&H00&)}c{\\alpha&HFF&\\t(240,320,\\alpha&H00&)}u{\\alpha&HFF&\\t(320,400,\\alpha&H00&)}s{\\c&H001A6AFF&}|{\\c&H00FFFFFF&}',
    'Dialogue: 0,0:00:00.40,0:00:00.90,Default,,0,0,0,,Focus b{\\alpha&HFF&\\t(83,167,\\alpha&H00&)}u{\\alpha&HFF&\\t(167,250,\\alpha&H00&)}i{\\alpha&HFF&\\t(250,333,\\alpha&H00&)}l{\\alpha&HFF&\\t(333,417,\\alpha&H00&)}d{\\alpha&HFF&\\t(417,500,\\alpha&H00&)}s{\\c&H001A6AFF&}|{\\c&H00FFFFFF&}',
    'Dialogue: 0,0:00:00.90,0:00:01.50,Default,,0,0,0,,Focus builds m{\\alpha&HFF&\\t(75,150,\\alpha&H00&)}o{\\alpha&HFF&\\t(150,225,\\alpha&H00&)}m{\\alpha&HFF&\\t(225,300,\\alpha&H00&)}e{\\alpha&HFF&\\t(300,375,\\alpha&H00&)}n{\\alpha&HFF&\\t(375,450,\\alpha&H00&)}t{\\alpha&HFF&\\t(450,525,\\alpha&H00&)}u{\\alpha&HFF&\\t(525,600,\\alpha&H00&)}m{\\c&H001A6AFF&}|{\\c&H00FFFFFF&}',
    'Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,Focus builds momentum f{\\alpha&HFF&\\t(125,250,\\alpha&H00&)}a{\\alpha&HFF&\\t(250,375,\\alpha&H00&)}s{\\alpha&HFF&\\t(375,500,\\alpha&H00&)}t{\\c&H001A6AFF&}|{\\c&H00FFFFFF&}',
  ]);

  // 6. word_bubble
  assert.deepEqual(extractDialogueLines(renderGolden('word_bubble')), [
    'Dialogue: 0,0:00:00.00,0:00:00.40,Default,,0,0,0,,{\\3c&H001A6AFF&\\bord14}Focus{\\3c&H201B1818&\\bord11}  {\\3c&H201B1818&\\bord11}builds  {\\3c&H201B1818&\\bord11}momentum',
    'Dialogue: 0,0:00:00.40,0:00:00.90,Default,,0,0,0,,{\\3c&H201B1818&\\bord11}Focus  {\\3c&H001A6AFF&\\bord14}builds{\\3c&H201B1818&\\bord11}  {\\3c&H201B1818&\\bord11}momentum',
    'Dialogue: 0,0:00:00.90,0:00:01.50,Default,,0,0,0,,{\\3c&H201B1818&\\bord11}Focus  {\\3c&H201B1818&\\bord11}builds  {\\3c&H001A6AFF&\\bord14}momentum{\\3c&H201B1818&\\bord11}',
    'Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,{\\3c&H001A6AFF&\\bord14}fast{\\3c&H201B1818&\\bord11}',
  ]);

  // 7. glow_word
  assert.deepEqual(extractDialogueLines(renderGolden('glow_word')), [
    'Dialogue: 0,0:00:00.00,0:00:00.40,Default,,0,0,0,,{\\blur8\\bord6\\3c&H00F8BD38&\\c&H00FFE66D&\\fscx108\\fscy108}Focus{\\blur0\\bord5\\3c&H200B0909&\\c&H00F8FAFC&\\fscx100\\fscy100} builds momentum',
    'Dialogue: 0,0:00:00.40,0:00:00.90,Default,,0,0,0,,Focus {\\blur8\\bord6\\3c&H00F8BD38&\\c&H00FFE66D&\\fscx108\\fscy108}builds{\\blur0\\bord5\\3c&H200B0909&\\c&H00F8FAFC&\\fscx100\\fscy100} momentum',
    'Dialogue: 0,0:00:00.90,0:00:01.50,Default,,0,0,0,,Focus builds {\\blur8\\bord6\\3c&H00F8BD38&\\c&H00FFE66D&\\fscx108\\fscy108}momentum{\\blur0\\bord5\\3c&H200B0909&\\c&H00F8FAFC&\\fscx100\\fscy100}',
    'Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,{\\blur8\\bord6\\3c&H00F8BD38&\\c&H00FFE66D&\\fscx108\\fscy108}fast{\\blur0\\bord5\\3c&H200B0909&\\c&H00F8FAFC&\\fscx100\\fscy100}',
  ]);

  // 8. stacked_active
  assert.deepEqual(extractDialogueLines(renderGolden('stacked_active')), [
    'Dialogue: 0,0:00:00.00,0:00:00.40,Default,,0,0,0,,{\\fs64\\b1\\c&H001A6AFF&\\fscx108\\fscy108}Focus{\\fs44\\c&H00FFFFFF&\\fscx100\\fscy100} builds\\Nmomentum fast',
    'Dialogue: 0,0:00:00.40,0:00:00.90,Default,,0,0,0,,Focus {\\fs64\\b1\\c&H001A6AFF&\\fscx108\\fscy108}builds{\\fs44\\c&H00FFFFFF&\\fscx100\\fscy100}\\Nmomentum fast',
    'Dialogue: 0,0:00:00.90,0:00:01.50,Default,,0,0,0,,Focus builds\\N{\\fs64\\b1\\c&H001A6AFF&\\fscx108\\fscy108}momentum{\\fs44\\c&H00FFFFFF&\\fscx100\\fscy100} fast',
    'Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,Focus builds\\Nmomentum {\\fs64\\b1\\c&H001A6AFF&\\fscx108\\fscy108}fast{\\fs44\\c&H00FFFFFF&\\fscx100\\fscy100}',
  ]);
});

test('Per-word presets fall back cleanly to even timing when wordTimings is omitted', () => {
  const ass = buildMultiSceneAssContent({
    width: 1080,
    height: 1920,
    aspectRatio: '9:16',
    preset: 'word_pop',
    captionFont: 'Poppins',
    languageCode: 'en',
    segments: [
      {
        startSec: 0,
        durationSec: 2,
        narrationText: SAMPLE_NARRATION,
        voiceSeconds: 2,
        wordTimings: null,
      },
    ],
  });
  const lines = extractDialogueLines(ass);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Dialogue: 0,0:00:00\.00,0:00:00\.50,/);
  assert.match(lines[1], /^Dialogue: 0,0:00:00\.50,0:00:01\.00,/);
  assert.match(lines[2], /^Dialogue: 0,0:00:01\.00,0:00:01\.50,/);
  assert.match(lines[3], /^Dialogue: 0,0:00:01\.50,0:00:02\.00,/);
});

test('All 16 curated caption fonts are bundled on disk and pass startup verification', () => {
  assert.equal(CAPTION_FONTS.length, 16);
  assert.equal(CAPTION_FONT_OPTIONS.length, 16);

  const verification = verifyBundledCaptionFonts();
  assert.equal(verification.ok, true, `Missing font files: ${JSON.stringify(verification.missingFiles)}`);
  assert.equal(verification.availableFamilies.length, 16);
  assert.ok(fs.existsSync(verification.fontsDir));
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'FONT_LICENSES.md')));

  const assFilter = buildAssFilterExpr('captions.ass', getCaptionFontsDir());
  assert.match(assFilter, /^ass=captions\.ass:fontsdir=/);
});

test('ASS Style line uses selected caption font when bundled, and falls back to Noto Sans when missing', async () => {
  for (const fontName of ['Poppins', 'Playfair Display', 'Anton']) {
    const ass = buildMultiSceneAssContent({
      width: 1080,
      height: 1920,
      aspectRatio: '9:16',
      preset: 'word_highlight',
      captionFont: fontName,
      languageCode: 'en',
      fontsDir: getCaptionFontsDir(),
      segments: [
        {
          startSec: 0,
          durationSec: 2,
          narrationText: SAMPLE_NARRATION,
          wordTimings: SAMPLE_WORD_TIMINGS,
        },
      ],
    });
    const styleLine = extractStyleLine(ass);
    assert.ok(
      styleLine.startsWith(`Style: Default,${fontName},`),
      `Expected Style line to start with "Style: Default,${fontName}," but got: ${styleLine}`,
    );
  }

  // Simulate missing font directory and verify warning + fallback to Noto Sans
  const emptyFontDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-empty-fonts-'));
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((a) => String(a)).join(' '));
  };

  try {
    const emptyCheck = verifyBundledCaptionFonts(emptyFontDir);
    assert.equal(emptyCheck.ok, false);
    assert.ok(emptyCheck.missingFiles.length > 0);

    const resolution = resolveAssCaptionFont({
      requestedFont: 'Poppins',
      languageCode: 'en',
      fontsDir: emptyFontDir,
    });
    assert.equal(resolution.fontName, 'Noto Sans');
    assert.equal(resolution.fellBackToNoto, true);
    assert.equal(resolution.reason, 'missing_font_file');

    const assWithMissingFont = buildMultiSceneAssContent({
      width: 1080,
      height: 1920,
      aspectRatio: '9:16',
      preset: 'word_highlight',
      captionFont: 'Poppins',
      languageCode: 'en',
      fontsDir: emptyFontDir,
      availableFonts: new Set<string>(),
      segments: [
        {
          startSec: 0,
          durationSec: 2,
          narrationText: SAMPLE_NARRATION,
          wordTimings: SAMPLE_WORD_TIMINGS,
        },
      ],
    });
    assert.ok(extractStyleLine(assWithMissingFont).startsWith('Style: Default,Noto Sans,'));
    assert.ok(warnings.some((w) => w.includes('Noto Sans')));
  } finally {
    console.warn = origWarn;
    await fsp.rm(emptyFontDir, { recursive: true, force: true });
  }
});

test('Non-Latin scripts automatically fall back to script-matched Noto font', () => {
  const arResolution = resolveCaptionFontForScript({
    chosenFont: 'Poppins',
    languageCode: 'ar',
  });
  assert.equal(arResolution.fellBackToNoto, true);
  assert.equal(arResolution.effectiveFont, 'Noto Sans Arabic');

  const hiResolution = resolveCaptionFontForScript({
    chosenFont: 'Montserrat',
    languageCode: 'hi',
  });
  assert.equal(hiResolution.fellBackToNoto, true);
  assert.equal(hiResolution.effectiveFont, 'Noto Sans Devanagari');

  const assArabic = buildMultiSceneAssContent({
    width: 1080,
    height: 1920,
    aspectRatio: '9:16',
    preset: 'word_highlight',
    captionFont: 'Poppins',
    languageCode: 'ar',
    segments: [
      {
        startSec: 0,
        durationSec: 2,
        narrationText: 'الانضباط الصامت يصنع الفرق',
      },
    ],
  });
  assert.ok(extractStyleLine(assArabic).startsWith('Style: Default,Noto Sans Arabic,'));
});
