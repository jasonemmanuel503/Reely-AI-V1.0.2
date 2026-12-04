/**
 * One-time admin script to generate curated instrumental library tracks via Google Lyria
 * (`lyria-3-clip-preview`), measure real audio duration, upload to Supabase Storage
 * (`music-library`), and insert rows into Supabase `music_tracks`.
 *
 * Never called per reel. Skips tracks that already exist in `music_tracks`.
 * Usage: npm run gen:music
 */
import 'dotenv/config';
import { generateLyriaTrack } from '../server/gemini.ts';
import { detectRealFileType, measureAudioDurationSec } from '../server/mediaValidate.ts';
import { getMusicTrackById, upsertMusicTrack } from '../server/store/supabaseStore.ts';
import { BUCKETS, uploadBufferToStorage } from '../server/supabase.ts';

export interface CuratedTrackSpec {
  id: string;
  title: string;
  moodTags: string[];
  nicheTags: string[];
  bpm: number;
  prompt: string;
}

export const CURATED_LYRIA_SPECS: CuratedTrackSpec[] = [
  {
    id: 'mus_dawn_rise',
    title: 'Dawn Horizon',
    moodTags: ['building cinematic', 'inspiring'],
    nicheTags: ['motivation-quotes', 'stoic-wisdom'],
    bpm: 88,
    prompt: 'Inspiring cinematic orchestral build with warm cello, subtle pulse, crisp piano arpeggios, rising hopeful brass swell, 88 BPM',
  },
  {
    id: 'mus_iron_focus',
    title: 'Iron Discipline',
    moodTags: ['building cinematic', 'firm'],
    nicheTags: ['motivation-quotes'],
    bpm: 96,
    prompt: 'Driving minimalist motivational instrumental, deep muted percussion, staccato strings, modern bass pulse, confident and focused, 96 BPM',
  },
  {
    id: 'mus_glass_rain',
    title: 'Quiet Window',
    moodTags: ['warm piano', 'soft piano ambient'],
    nicheTags: ['emotional-storytelling', 'loneliness-inner-life'],
    bpm: 72,
    prompt: 'Intimate felt piano solo with gentle warm pad accompaniment, soft melancholic melody, emotional storytelling score, 72 BPM',
  },
  {
    id: 'mus_twilight_letters',
    title: 'Twilight Letters',
    moodTags: ['warm piano', 'intimate'],
    nicheTags: ['emotional-storytelling'],
    bpm: 76,
    prompt: 'Warm nostalgic acoustic guitar fingerpicking and soft Rhodes keys with light cello harmony, tender documentary feel, 76 BPM',
  },
  {
    id: 'mus_evening_coffee',
    title: 'Evening Coffee',
    moodTags: ['minimal ambient', 'conversational'],
    nicheTags: ['human-relationships'],
    bpm: 90,
    prompt: 'Warm lo-fi chillhop instrumental, brushed snare groove, mellow Rhodes electric piano chords, deep subtle bass, conversational mood, 90 BPM',
  },
  {
    id: 'mus_open_honesty',
    title: 'Unspoken Truth',
    moodTags: ['minimal ambient', 'reflective'],
    nicheTags: ['human-relationships', 'loneliness-inner-life'],
    bpm: 82,
    prompt: 'Clean modern indie ambient instrumental, muted electric guitar plucks, soft synth shimmer, steady gentle kick, reflective tone, 82 BPM',
  },
  {
    id: 'mus_still_night',
    title: 'Still Room at Midnight',
    moodTags: ['soft piano ambient', 'quiet'],
    nicheTags: ['loneliness-inner-life'],
    bpm: 66,
    prompt: 'Slow atmospheric ambient piano and distant warm strings, spacious reverb, peaceful nocturnal solitude, 66 BPM',
  },
  {
    id: 'mus_marble_dusk',
    title: 'Marble Dusk',
    moodTags: ['epic strings calm', 'stoic'],
    nicheTags: ['stoic-wisdom'],
    bpm: 78,
    prompt: 'Noble stoic chamber strings with deep contrabass and solemn French horn motif, calm timeless gravitas, 78 BPM',
  },
  {
    id: 'mus_ancient_courtyard',
    title: 'Courtyard Shadows',
    moodTags: ['epic strings calm', 'philosophical'],
    nicheTags: ['stoic-wisdom'],
    bpm: 80,
    prompt: 'Classical cello ostinato with delicate harp and subtle frame drum, contemplative ancient philosophy underscore, 80 BPM',
  },
  {
    id: 'mus_hollow_corridor',
    title: 'Hollow Corridor',
    moodTags: ['low suspense drone', 'mystery'],
    nicheTags: ['midnight-mystery'],
    bpm: 64,
    prompt: 'Dark suspenseful mystery underscore, low bowed contrabass tension, sparse eerie piano notes, distant clock ticking pulse, 64 BPM',
  },
  {
    id: 'mus_lantern_fog',
    title: 'Lantern in the Fog',
    moodTags: ['low suspense drone', 'tense'],
    nicheTags: ['midnight-mystery'],
    bpm: 70,
    prompt: 'Atmospheric gothic mystery score, tremolo strings, dark ambient sub bass, mysterious celesta motif, haunting suspense, 70 BPM',
  },
  {
    id: 'mus_sunlit_bridge',
    title: 'Sunlit Bridge',
    moodTags: ['uplifting adventure', 'warm'],
    nicheTags: ['character-fables'],
    bpm: 104,
    prompt: 'Whimsical animated film adventure score, light pizzicato strings, playful woodwinds, warm acoustic guitar and tambourine, 104 BPM',
  },
  {
    id: 'mus_paper_kite',
    title: 'Paper Kite Fable',
    moodTags: ['uplifting adventure', 'heartfelt'],
    nicheTags: ['character-fables'],
    bpm: 98,
    prompt: 'Heartwarming pastoral animated film orchestral waltz, bright piano melody, gentle flute and sweeping warm strings, 98 BPM',
  },
  {
    id: 'mus_golden_hills',
    title: 'Golden Hills at Dawn',
    moodTags: ['reverent acoustic', 'peaceful'],
    nicheTags: ['scripture-reflections'],
    bpm: 74,
    prompt: 'Reverent peaceful worship underscore, warm nylon acoustic guitar, soft cello drone, gentle airy choir pad without words, 74 BPM',
  },
];

async function main() {
  console.log(`[gen:music] Seeding ${CURATED_LYRIA_SPECS.length} curated instrumental library tracks...`);
  let generated = 0;
  let skipped = 0;
  let failed = 0;

  for (const spec of CURATED_LYRIA_SPECS) {
    const existing = await getMusicTrackById(spec.id);
    if (existing) {
      skipped += 1;
      console.log(`  [exists] ${spec.id} (${spec.title})`);
      continue;
    }

    try {
      const { buffer, mimeType, model } = await generateLyriaTrack({
        prompt: spec.prompt,
        fullLength: false,
      });
      const detected = detectRealFileType(buffer) || (mimeType.includes('wav') ? 'audio/wav' : 'audio/mpeg');
      const durationS = measureAudioDurationSec(buffer, detected) ?? 30;
      const ext = detected === 'audio/wav' ? 'wav' : 'mp3';
      const storagePath = `library/${spec.id}.${ext}`;

      await uploadBufferToStorage({
        bucket: BUCKETS.MUSIC_LIBRARY,
        storagePath,
        buffer,
        contentType: detected,
        upsert: true,
      });

      await upsertMusicTrack({
        id: spec.id,
        title: spec.title,
        moodTags: spec.moodTags,
        nicheTags: spec.nicheTags,
        bpm: spec.bpm,
        durationS,
        storageBucket: BUCKETS.MUSIC_LIBRARY,
        storagePath,
        source: 'library',
        userId: null,
        licenseNote: `Generated once with ${model} for Reely AI library`,
        active: true,
      });

      generated += 1;
      console.log(`  [generated] ${spec.id} (${spec.title}) — ${durationS}s (${buffer.length} bytes)`);
      await new Promise((r) => setTimeout(r, 1500));
    } catch (err) {
      failed += 1;
      console.error(`  [failed] ${spec.id} (${spec.title}):`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`[gen:music] Done: ${generated} generated, ${skipped} already existed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

// Run only when invoked directly from CLI
const isDirect = process.argv[1]?.includes('generate-music-library');
if (isDirect) {
  main().catch((err) => {
    console.error('[gen:music] Fatal error:', err);
    process.exit(1);
  });
}
