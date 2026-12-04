import type { MusicTrack } from '../../src/shared/types.ts';
import { listMusicTracksForUser } from '../store/supabaseStore.ts';

export const AD_MUSIC_MOODS = ['upbeat', 'premium', 'warm', 'energetic', 'calm'] as const;
export type AdMusicMood = (typeof AD_MUSIC_MOODS)[number];

export interface PickAdMusicParams {
  mood?: string | null;
  durationS?: number | null;
  bpmRange?: [number, number] | null;
  tracks?: MusicTrack[];
}

export interface PickAdMusicResult {
  track: MusicTrack | null;
  notice: string | null;
}

export async function pickAdMusic(params: PickAdMusicParams): Promise<PickAdMusicResult> {
  const pool = params.tracks ?? (await listMusicTracksForUser(null));
  const eligible = pool.filter(
    (track) =>
      track.active &&
      track.source === 'library' &&
      track.ad_safe === true,
  );

  if (eligible.length === 0) {
    return {
      track: null,
      notice:
        'No library track is currently marked ad-safe for commercial ads. Continue without music or upload your own licensed track.',
    };
  }

  const targetMood = (params.mood || '').trim().toLowerCase();
  const targetDurationS =
    typeof params.durationS === 'number' && Number.isFinite(params.durationS) && params.durationS > 0
      ? params.durationS
      : null;
  const bpmRange =
    Array.isArray(params.bpmRange) &&
    params.bpmRange.length === 2 &&
    Number.isFinite(params.bpmRange[0]) &&
    Number.isFinite(params.bpmRange[1])
      ? [Math.min(params.bpmRange[0], params.bpmRange[1]), Math.max(params.bpmRange[0], params.bpmRange[1])]
      : null;

  const scored = eligible.map((track) => {
    let score = 0;
    const adMoods = (track.ad_moods ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean);
    const fallbackMoods = (track.mood_tags ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean);

    if (targetMood) {
      if (adMoods.includes(targetMood)) {
        score += 100;
      } else if (fallbackMoods.includes(targetMood)) {
        score += 30;
      }
    }

    if (bpmRange) {
      const [minBpm, maxBpm] = bpmRange;
      if (track.bpm >= minBpm && track.bpm <= maxBpm) {
        score += 50;
      } else {
        const distance = track.bpm < minBpm ? minBpm - track.bpm : track.bpm - maxBpm;
        score += Math.max(0, 25 - distance);
      }
    }

    if (targetDurationS !== null) {
      if (track.duration_s >= targetDurationS) {
        // Prefer tracks that cover the full ad duration without excessive length gap
        score += 40 - Math.min(20, Math.abs(track.duration_s - targetDurationS) * 0.25);
      } else {
        score += Math.max(0, 20 - (targetDurationS - track.duration_s));
      }
    }

    return { track, score };
  });

  scored.sort((a, b) => b.score - a.score || a.track.id.localeCompare(b.track.id));
  return {
    track: scored[0].track,
    notice: null,
  };
}
