import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { RENDER_FPS } from '../../src/shared/renderSpec.ts';
import type {
  UgcAspectRatio,
  UgcCameraMove,
  UgcOverlaySpec,
  UgcShotPlanItem,
} from '../../src/shared/types.ts';
import { saveGeneratedVideoFromFile } from '../store/supabaseStore.ts';
import {
  reframeMaster916ToAspect,
  renderUgcOverlaysToMp4,
  UGC_OUTPUT_SIZES,
} from './overlays.ts';

const execFileAsync = promisify(execFile);

function buildFallbackMotionFilter(
  cameraMove: UgcCameraMove | undefined,
  width: number,
  height: number,
  durationSec: number,
  fps: number,
): string {
  const frames = Math.max(fps, Math.round(durationSec * fps));
  const move = cameraMove ?? 'push_in';

  // Upscale cleanly first so zoompan stays sharp with zero jitter
  const scaleLead = `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,crop=${width * 2}:${height * 2}`;

  let zoomExpr = `min(zoom+0.0015,1.16)`;
  let xExpr = `iw/2-(iw/zoom/2)`;
  let yExpr = `ih/2-(ih/zoom/2)`;

  if (move === 'pull_back_reveal') {
    zoomExpr = `if(eq(on,1),1.16,max(1.0,zoom-0.0015))`;
  } else if (move === 'orbit_left' || move === 'macro_slide') {
    zoomExpr = `1.12`;
    xExpr = `(iw-iw/zoom)*(1-on/${frames})`;
  } else if (move === 'orbit_right' || move === 'parallax') {
    zoomExpr = `1.12`;
    xExpr = `(iw-iw/zoom)*(on/${frames})`;
  } else if (move === 'top_down_tilt') {
    zoomExpr = `1.12`;
    yExpr = `(ih-ih/zoom)*(on/${frames})`;
  }

  return `${scaleLead},zoompan=z='${zoomExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${width}x${height}:fps=${fps},setsar=1,format=yuv420p`;
}

/**
 * Generates an animated-still MP4 fallback clip from an approved keyframe image (silent).
 */
export async function renderAnimatedStillFallbackClip(params: {
  imageBuffer: Buffer;
  imageMimeType?: string;
  durationSec: number;
  cameraMove?: UgcCameraMove;
  aspectRatio?: UgcAspectRatio;
  outputPath?: string;
}): Promise<{ buffer: Buffer; durationSec: number }> {
  const dims = UGC_OUTPUT_SIZES[params.aspectRatio ?? '9:16'];
  const durationSec = Math.max(1, Number(params.durationSec || 4));
  const ext = (params.imageMimeType || '').includes('png') ? 'png' : 'jpg';

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-ugc-fallback-'));
  try {
    const imgPath = path.join(tmpDir, `keyframe.${ext}`);
    const outPath = params.outputPath ?? path.join(tmpDir, 'fallback.mp4');
    await fsp.writeFile(imgPath, params.imageBuffer);

    const vf = buildFallbackMotionFilter(
      params.cameraMove,
      dims.width,
      dims.height,
      durationSec,
      RENDER_FPS,
    );

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-loop',
        '1',
        '-i',
        imgPath,
        '-vf',
        vf,
        '-t',
        durationSec.toFixed(3),
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        outPath,
      ],
      { timeout: 60_000 },
    );

    const buffer = await fsp.readFile(outPath);
    return { buffer, durationSec };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface AssembleUgcShotMedia {
  shot: UgcShotPlanItem;
  clipBuffer: Buffer;
}

export interface AssembleUgcOutputsResult {
  master916Ref: string;
  feed45Ref: string;
  square11Ref: string;
  durationSec: number;
}

/**
 * Concatenates silent per-shot clips, mixes voiceover + optional ad-safe music + optional SFX,
 * burns safe-zoned overlays onto 9:16 master, reframes into 4:5 and 1:1 with aspect-tailored overlays,
 * and saves all three final MP4 artifacts.
 */
export async function assembleUgcAdOutputs(params: {
  ugcId: string;
  shots: AssembleUgcShotMedia[];
  overlaySpec: UgcOverlaySpec;
  voiceBuffer?: Buffer | null;
  musicBuffer?: Buffer | null;
  sfxSegments?: Array<{ offsetSec: number; buffer: Buffer }>;
  logoBuffer?: Buffer | null;
  saveVideoFileFn?: (storagePath: string, filePath: string) => Promise<string>;
}): Promise<AssembleUgcOutputsResult> {
  if (!params.shots.length) {
    throw new Error('UGC_NO_SHOTS_TO_RENDER');
  }

  const saveVideoFile = params.saveVideoFileFn ?? saveGeneratedVideoFromFile;
  const dims916 = UGC_OUTPUT_SIZES['9:16'];
  const totalDurationSec = Math.max(
    1,
    params.shots.reduce((sum, s) => sum + Math.max(1, Number(s.shot.duration_seconds || 4)), 0),
  );

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-ugc-render-'));
  try {
    // 1. Normalize each shot clip to identical resolution/fps and strip ALL native clip audio (-an)
    const normalizedPaths: string[] = [];
    for (let i = 0; i < params.shots.length; i++) {
      const entry = params.shots[i];
      const rawPath = path.join(tmpDir, `raw_${i}.mp4`);
      const normPath = path.join(tmpDir, `norm_${i}.mp4`);
      const shotDur = Math.max(1, Number(entry.shot.duration_seconds || 4));
      await fsp.writeFile(rawPath, entry.clipBuffer);

      const vf = `scale=${dims916.width}:${dims916.height}:force_original_aspect_ratio=increase,crop=${dims916.width}:${dims916.height},fps=${RENDER_FPS},setsar=1,format=yuv420p`;

      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-stream_loop',
          '-1',
          '-i',
          rawPath,
          '-t',
          shotDur.toFixed(3),
          '-vf',
          vf,
          '-an',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-pix_fmt',
          'yuv420p',
          normPath,
        ],
        { timeout: 90_000 },
      );
      normalizedPaths.push(normPath);
    }

    // 2. Concatenate normalized silent shots
    const concatListPath = path.join(tmpDir, 'concat.txt');
    await fsp.writeFile(
      concatListPath,
      normalizedPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8',
    );
    const silentConcatPath = path.join(tmpDir, 'silent_9_16.mp4');
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-c',
        'copy',
        silentConcatPath,
      ],
      { timeout: 60_000 },
    );

    // 3. Mix audio tracks (voiceover + ducked ad-safe music + optional SFX; or silent bed)
    const preOverlay916Path = path.join(tmpDir, 'pre_overlay_9_16.mp4');
    const audioInputs: string[] = [];
    const filterParts: string[] = [];
    const mixLabels: string[] = [];
    let inputIdx = 1; // 0 is silentConcatPath

    if (params.voiceBuffer && params.voiceBuffer.length > 0) {
      const voicePath = path.join(tmpDir, 'voice.wav');
      await fsp.writeFile(voicePath, params.voiceBuffer);
      audioInputs.push('-i', voicePath);
      const label = `a_voice`;
      filterParts.push(
        `[${inputIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${totalDurationSec.toFixed(3)},atrim=0:${totalDurationSec.toFixed(3)},volume=1.0[${label}]`,
      );
      mixLabels.push(`[${label}]`);
      inputIdx++;
    }

    if (params.musicBuffer && params.musicBuffer.length > 0) {
      const musicPath = path.join(tmpDir, 'music.mp3');
      await fsp.writeFile(musicPath, params.musicBuffer);
      audioInputs.push('-stream_loop', '-1', '-i', musicPath);
      const musicVol = params.voiceBuffer ? 0.16 : 0.42;
      const fadeStart = Math.max(0.2, totalDurationSec - 1.2).toFixed(3);
      const label = `a_music`;
      filterParts.push(
        `[${inputIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${totalDurationSec.toFixed(3)},volume=${musicVol},afade=t=out:st=${fadeStart}:d=1.2[${label}]`,
      );
      mixLabels.push(`[${label}]`);
      inputIdx++;
    }

    const sfxList = (params.sfxSegments ?? []).filter((s) => s.buffer && s.buffer.length > 0);
    for (let i = 0; i < sfxList.length; i++) {
      const sfx = sfxList[i];
      const sfxPath = path.join(tmpDir, `sfx_${i}.mp3`);
      await fsp.writeFile(sfxPath, sfx.buffer);
      audioInputs.push('-i', sfxPath);
      const delayMs = Math.max(0, Math.round(sfx.offsetSec * 1000));
      const label = `a_sfx_${i}`;
      filterParts.push(
        `[${inputIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=${delayMs}|${delayMs},apad=whole_dur=${totalDurationSec.toFixed(3)},atrim=0:${totalDurationSec.toFixed(3)},volume=0.45[${label}]`,
      );
      mixLabels.push(`[${label}]`);
      inputIdx++;
    }

    if (mixLabels.length === 0) {
      // Synthesize quiet silent stereo bed so all social exports have a valid AAC track
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          silentConcatPath,
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=44100:cl=stereo',
          '-t',
          totalDurationSec.toFixed(3),
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-shortest',
          preOverlay916Path,
        ],
        { timeout: 60_000 },
      );
    } else if (mixLabels.length === 1) {
      filterParts.push(`${mixLabels[0]}anull[a_out]`);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          silentConcatPath,
          ...audioInputs,
          '-filter_complex',
          filterParts.join(';'),
          '-map',
          '0:v',
          '-map',
          '[a_out]',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-t',
          totalDurationSec.toFixed(3),
          preOverlay916Path,
        ],
        { timeout: 90_000 },
      );
    } else {
      filterParts.push(
        `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:normalize=0[a_out]`,
      );
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          silentConcatPath,
          ...audioInputs,
          '-filter_complex',
          filterParts.join(';'),
          '-map',
          '0:v',
          '-map',
          '[a_out]',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-t',
          totalDurationSec.toFixed(3),
          preOverlay916Path,
        ],
        { timeout: 90_000 },
      );
    }

    // Optional local logo file
    let logoPath: string | null = null;
    if (params.logoBuffer && params.logoBuffer.length > 0) {
      logoPath = path.join(tmpDir, 'brand_logo.png');
      await fsp.writeFile(logoPath, params.logoBuffer);
    }

    // 4. Master 9:16 overlays
    const final916Path = path.join(tmpDir, 'master_9_16.mp4');
    await renderUgcOverlaysToMp4({
      inputPath: preOverlay916Path,
      outputPath: final916Path,
      spec: { ...params.overlaySpec, aspectRatio: '9:16' },
      durationSec: totalDurationSec,
      logoPath,
    });

    // 5. Reframe 4:5 and 1:1 from clean pre-overlay visual/audio and burn aspect-tailored safe overlays
    const feed45RawPath = path.join(tmpDir, 'feed_4_5_raw.mp4');
    const final45Path = path.join(tmpDir, 'feed_4_5.mp4');
    await reframeMaster916ToAspect({
      inputPath: preOverlay916Path,
      outputPath: feed45RawPath,
      targetAspectRatio: '4:5',
    });
    await renderUgcOverlaysToMp4({
      inputPath: feed45RawPath,
      outputPath: final45Path,
      spec: { ...params.overlaySpec, aspectRatio: '4:5' },
      durationSec: totalDurationSec,
      logoPath,
    });

    const square11RawPath = path.join(tmpDir, 'square_1_1_raw.mp4');
    const final11Path = path.join(tmpDir, 'square_1_1.mp4');
    await reframeMaster916ToAspect({
      inputPath: preOverlay916Path,
      outputPath: square11RawPath,
      targetAspectRatio: '1:1',
    });
    await renderUgcOverlaysToMp4({
      inputPath: square11RawPath,
      outputPath: final11Path,
      spec: { ...params.overlaySpec, aspectRatio: '1:1' },
      durationSec: totalDurationSec,
      logoPath,
    });

    // 6. Persist outputs to storage
    const stamp = `${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const [master916Ref, feed45Ref, square11Ref] = await Promise.all([
      saveVideoFile(`ugc/${params.ugcId}/final_9_16_${stamp}.mp4`, final916Path),
      saveVideoFile(`ugc/${params.ugcId}/final_4_5_${stamp}.mp4`, final45Path),
      saveVideoFile(`ugc/${params.ugcId}/final_1_1_${stamp}.mp4`, final11Path),
    ]);

    return {
      master916Ref,
      feed45Ref,
      square11Ref,
      durationSec: totalDurationSec,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
