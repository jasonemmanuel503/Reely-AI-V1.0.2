/**
 * One-time admin script to pre-generate all active voice previews and store them
 * in Supabase Storage (`voice-previews/{voiceId}.wav`).
 * Skips any voice that is already cached so quota is never wasted.
 *
 * Usage: npm run pregen:voices
 */
import 'dotenv/config';
import { db, initDatabase } from '../server/db.ts';
import { synthesizeSceneVoiceWav } from '../server/gemini.ts';
import { getCachedVoicePreview, saveCachedVoicePreview } from '../server/store/supabaseStore.ts';

const SAMPLE_BY_LANG: Record<string, string> = {
  en: 'Every great story begins with one quiet moment you almost missed.',
  fr: 'Chaque grande histoire commence par un silence que tu as failli ignorer.',
  es: 'Cada gran historia comienza con un instante que casi dejaste pasar.',
  it: 'Ogni grande storia inizia con un attimo di silenzio che stavi per perdere.',
  de: 'Jede große Geschichte beginnt mit einem stillen Moment, den du fast übersehen hast.',
  pt: 'Toda grande história começa com um instante silencioso que quase passou despercebido.',
};

async function main() {
  initDatabase();
  const voices = db
    .prepare('SELECT id, name, language, prebuilt_gemini_voice, description FROM voices WHERE active = 1')
    .all() as Array<{
    id: string;
    name: string;
    language: string;
    prebuilt_gemini_voice: string;
    description: string;
  }>;

  console.log(`[pregen:voices] Checking ${voices.length} active voices...`);
  let generated = 0;
  let cached = 0;
  let failed = 0;

  for (const voice of voices) {
    const existing = await getCachedVoicePreview(voice.id);
    if (existing) {
      cached += 1;
      console.log(`  [cached] ${voice.id} (${voice.name})`);
      continue;
    }

    try {
      const sampleText = SAMPLE_BY_LANG[voice.language] || SAMPLE_BY_LANG.en;
      const { wavBuffer } = await synthesizeSceneVoiceWav({
        text: sampleText,
        prebuiltVoiceName: voice.prebuilt_gemini_voice,
        narratorStyle: voice.description || 'Clear, expressive storyteller',
        voiceSpeed: 1.0,
      });
      await saveCachedVoicePreview(voice.id, wavBuffer);
      generated += 1;
      console.log(`  [generated] ${voice.id} (${voice.name}) — ${wavBuffer.length} bytes`);
      // Gentle pacing between calls to respect Gemini TTS RPM limits
      await new Promise((r) => setTimeout(r, 1200));
    } catch (err) {
      failed += 1;
      console.error(`  [failed] ${voice.id} (${voice.name}):`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`[pregen:voices] Done: ${generated} generated, ${cached} already cached, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[pregen:voices] Fatal error:', err);
  process.exit(1);
});
