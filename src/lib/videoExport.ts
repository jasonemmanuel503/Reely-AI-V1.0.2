import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import type { AspectRatio, CaptionPreset, SceneItem } from '../shared/types';
import { ensureCaptionFontLoaded } from './captionFonts';
import { drawCaptionOnCanvas, getEffectiveCaptionPreset } from './captions';
import {
  computeSceneTransformValues,
  drawAtmosphereVignetteOnCanvas,
  drawNoiseOverlayToCanvas,
  getAtmosphereImageFilter,
  normalizeSceneEffects,
} from './sceneEffects';

import {
  AUDIO_MIX_SPEC,
  getRenderDimensions,
  RENDER_FPS,
  WATERMARK_TEXT,
} from '../shared/renderSpec';

export interface ExportReelOptions {
  title: string;
  scenes: SceneItem[];
  captionPreset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  captionsEnabled?: boolean;
  aspectRatio?: AspectRatio;
  musicUrl?: string | null;
  musicVolume?: number; // 0..1, default 0.25
  isWatermarked?: boolean;
  onProgress?: (pct: number) => void;
}

export interface ExportReelResult {
  blob: Blob;
  filename: string;
  mimeType: string;
}

function sanitizeFilename(title: string): string {
  return (title || 'reely-video')
    .replace(/[^a-z0-9-_]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'reely_video';
}

async function fetchAndDecodeAudio(
  ctx: BaseAudioContext,
  url: string,
): Promise<AudioBuffer | null> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const ab = await resp.arrayBuffer();
    if (ab.byteLength < 44) return null;
    return await ctx.decodeAudioData(ab.slice(0));
  } catch (err) {
    console.warn('[videoExport] failed decoding audio:', url, err);
    return null;
  }
}

async function loadImage(url: string): Promise<HTMLImageElement | null> {
  if (!url) return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/**
 * Renders full mixed stereo audio offline (all scene voiceovers aligned to exact scene timestamps
 * + looped background music with smooth fade-in, fade-out, and ducking under narration).
 */
async function renderMixedAudioBuffer(params: {
  scenes: SceneItem[];
  musicUrl?: string | null;
  musicVolume: number;
  totalDurationSec: number;
  sampleRate?: number;
}): Promise<AudioBuffer> {
  const sampleRate = params.sampleRate ?? AUDIO_MIX_SPEC.sampleRate;
  const totalFrames = Math.max(sampleRate, Math.ceil(params.totalDurationSec * sampleRate));
  const offline = new OfflineAudioContext(2, totalFrames, sampleRate);

  const voiceBuffers = await Promise.all(
    params.scenes.map((sc) => (sc.audio_url ? fetchAndDecodeAudio(offline, sc.audio_url) : Promise.resolve(null))),
  );
  const musicBuffer = params.musicUrl ? await fetchAndDecodeAudio(offline, params.musicUrl) : null;

  let cursorSec = 0;
  const voiceWindows: Array<{ start: number; end: number }> = [];

  for (let i = 0; i < params.scenes.length; i++) {
    const sc = params.scenes[i];
    const sceneDurSec = Math.max(0.5, sc.duration_ms / 1000);
    const vBuf = voiceBuffers[i];
    if (vBuf) {
      const src = offline.createBufferSource();
      src.buffer = vBuf;
      const gain = offline.createGain();
      gain.gain.value = 1.0;
      src.connect(gain);
      gain.connect(offline.destination);
      src.start(cursorSec);
      voiceWindows.push({ start: cursorSec, end: Math.min(params.totalDurationSec, cursorSec + vBuf.duration) });
    }
    cursorSec += sceneDurSec;
  }

  if (musicBuffer && params.musicVolume > 0.005) {
    const musicSrc = offline.createBufferSource();
    musicSrc.buffer = musicBuffer;
    musicSrc.loop = true;

    const musicGain = offline.createGain();
    const baseVol = Math.max(0, Math.min(1, params.musicVolume));
    const duckedVol = baseVol * AUDIO_MIX_SPEC.musicDuckedRatio;
    const fadeInDur = Math.min(AUDIO_MIX_SPEC.fadeInMaxSec, params.totalDurationSec * AUDIO_MIX_SPEC.fadeInMaxFraction);
    const fadeOutStart = Math.max(fadeInDur, params.totalDurationSec - AUDIO_MIX_SPEC.fadeOutMaxSec);

    musicGain.gain.setValueAtTime(0.0001, 0);
    musicGain.gain.linearRampToValueAtTime(voiceWindows.length > 0 ? duckedVol : baseVol, fadeInDur);

    for (const win of voiceWindows) {
      if (win.start > fadeInDur && win.start < fadeOutStart) {
        musicGain.gain.setTargetAtTime(duckedVol, win.start, 0.08);
      }
      if (win.end > fadeInDur && win.end < fadeOutStart) {
        musicGain.gain.setTargetAtTime(baseVol, win.end, 0.12);
      }
    }

    musicGain.gain.setValueAtTime(baseVol, fadeOutStart);
    musicGain.gain.linearRampToValueAtTime(0.0001, params.totalDurationSec);

    musicSrc.connect(musicGain);
    musicGain.connect(offline.destination);
    musicSrc.start(0);
    musicSrc.stop(params.totalDurationSec);
  }

  return await offline.startRendering();
}

function drawSceneFrame(
  ctx: CanvasRenderingContext2D,
  params: {
    width: number;
    height: number;
    scene: SceneItem;
    image: HTMLImageElement | null;
    progress: number;
    globalTimeSec: number;
    captionPreset: CaptionPreset;
    captionFont?: string | null;
    languageCode?: string | null;
    captionsEnabled?: boolean;
    aspectRatio: AspectRatio;
    isWatermarked: boolean;
    noiseScratchCanvas?: HTMLCanvasElement | null;
  },
) {
  const {
    width,
    height,
    scene,
    image,
    progress,
    globalTimeSec,
    captionPreset,
    captionFont = null,
    languageCode = null,
    captionsEnabled = true,
    aspectRatio,
    isWatermarked,
    noiseScratchCanvas,
  } = params;

  const effects = normalizeSceneEffects(scene);

  ctx.fillStyle = '#09090B';
  ctx.fillRect(0, 0, width, height);

  if (image && image.naturalWidth > 0) {
    const transform = computeSceneTransformValues({
      preset: scene.motion_preset,
      progress,
      timeSec: globalTimeSec,
      shakeEnabled: effects.shake_enabled,
      shakeIntensity: effects.shake_intensity,
    });

    const imgRatio = image.naturalWidth / image.naturalHeight;
    const canvasRatio = width / height;
    let drawW = width;
    let drawH = height;
    if (imgRatio > canvasRatio) {
      drawH = height;
      drawW = height * imgRatio;
    } else {
      drawW = width;
      drawH = width / imgRatio;
    }

    ctx.save();
    ctx.translate(
      width / 2 + (transform.translateXPct / 100) * width,
      height / 2 + (transform.translateYPct / 100) * height,
    );
    ctx.rotate((transform.rotateDeg * Math.PI) / 180);
    ctx.scale(transform.scale, transform.scale);
    ctx.filter = getAtmosphereImageFilter(effects.noise_atmosphere);
    ctx.drawImage(image, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
  }

  // Shared atmosphere vignette matching preview
  drawAtmosphereVignetteOnCanvas(ctx, width, height, effects.noise_atmosphere);

  // Shared procedural noise grain matching preview color, size, density, and opacity
  drawNoiseOverlayToCanvas(
    ctx,
    width,
    height,
    effects,
    Math.floor(globalTimeSec * 16),
    noiseScratchCanvas,
  );

  // Bottom legibility gradient + Shared 5-preset caption renderer (when captions are enabled)
  if (captionsEnabled && scene.narration_text) {
    const legGrad = ctx.createLinearGradient(0, height * 0.62, 0, height);
    legGrad.addColorStop(0, 'rgba(0,0,0,0)');
    legGrad.addColorStop(1, 'rgba(0,0,0,0.65)');
    ctx.fillStyle = legGrad;
    ctx.fillRect(0, height * 0.62, width, height * 0.38);

    drawCaptionOnCanvas(ctx, {
      width,
      height,
      narrationText: scene.narration_text,
      progress,
      preset: getEffectiveCaptionPreset(scene, { caption_preset: captionPreset }),
      captionFont,
      languageCode,
      aspectRatio,
      wordTimings: scene.word_timings,
      durationMs: scene.duration_ms,
    });
  }

  if (isWatermarked) {
    const s = Math.min(width, height) / 1080;
    ctx.save();
    ctx.font = `700 ${Math.round(28 * s)}px "Plus Jakarta Sans", sans-serif`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(WATERMARK_TEXT, width - Math.round(36 * s), Math.round(36 * s));
    ctx.restore();
  }
}

export function getExportResolutionCandidates(aspectRatio: AspectRatio = '9:16') {
  const full = getRenderDimensions(aspectRatio);
  return aspectRatio === '16:9'
    ? [
        { width: full.width, height: full.height, codec: 'avc1.4d002a', bitrate: 6_500_000 },
        { width: 1280, height: 720, codec: 'avc1.42001f', bitrate: 3_500_000 },
      ]
    : [
        { width: full.width, height: full.height, codec: 'avc1.4d002a', bitrate: 5_500_000 },
        { width: 720, height: 1280, codec: 'avc1.42001f', bitrate: 3_000_000 },
      ];
}

async function exportViaWebCodecsMp4(
  options: ExportReelOptions,
  images: Array<HTMLImageElement | null>,
  mixedAudio: AudioBuffer,
  totalDurationSec: number,
): Promise<ExportReelResult> {
  const fps = RENDER_FPS;
  const totalFrames = Math.max(1, Math.ceil(totalDurationSec * fps));
  const aspectRatio: AspectRatio = options.aspectRatio === '16:9' ? '16:9' : '9:16';

  // Try 1080p first (1920x1080 for 16:9, 1080x1920 for 9:16); fall back to 720p if codec profile rejects 1080p
  const resolutions = getExportResolutionCandidates(aspectRatio);

  let chosen = resolutions[0];
  for (const res of resolutions) {
    const support = await VideoEncoder.isConfigSupported({
      codec: res.codec,
      width: res.width,
      height: res.height,
      bitrate: res.bitrate,
      framerate: fps,
    });
    if (support.supported) {
      chosen = res;
      break;
    }
  }

  const audioSupport = await AudioEncoder.isConfigSupported({
    codec: 'mp4a.40.2',
    numberOfChannels: 2,
    sampleRate: mixedAudio.sampleRate,
    bitrate: 128_000,
  });
  const includeAudio = Boolean(audioSupport.supported);

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width: chosen.width,
      height: chosen.height,
    },
    ...(includeAudio
      ? {
          audio: {
            codec: 'aac',
            numberOfChannels: 2,
            sampleRate: mixedAudio.sampleRate,
          },
        }
      : {}),
    fastStart: 'in-memory',
  });

  let encodeError: Error | null = null;

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  });

  videoEncoder.configure({
    codec: chosen.codec,
    width: chosen.width,
    height: chosen.height,
    bitrate: chosen.bitrate,
    framerate: fps,
  });

  let audioEncoder: AudioEncoder | null = null;
  if (includeAudio) {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (err) => {
        encodeError = err instanceof Error ? err : new Error(String(err));
      },
    });
    audioEncoder.configure({
      codec: 'mp4a.40.2',
      numberOfChannels: 2,
      sampleRate: mixedAudio.sampleRate,
      bitrate: 128_000,
    });
  }

  const canvas = document.createElement('canvas');
  canvas.width = chosen.width;
  canvas.height = chosen.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  const noiseScratchCanvas = document.createElement('canvas');

  // Precompute scene start/end times
  const timeline: Array<{ startSec: number; endSec: number; scene: SceneItem; image: HTMLImageElement | null }> = [];
  let tCursor = 0;
  for (let i = 0; i < options.scenes.length; i++) {
    const dur = Math.max(0.5, options.scenes[i].duration_ms / 1000);
    timeline.push({ startSec: tCursor, endSec: tCursor + dur, scene: options.scenes[i], image: images[i] });
    tCursor += dur;
  }

  // Deterministic frame-by-frame render (30fps)
  for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
    if (encodeError) throw encodeError;
    const tSec = frameIdx / fps;
    const entry =
      timeline.find((e) => tSec >= e.startSec && tSec < e.endSec) ?? timeline[timeline.length - 1];
    const progress = Math.max(
      0,
      Math.min(1, (tSec - entry.startSec) / Math.max(0.1, entry.endSec - entry.startSec)),
    );

    drawSceneFrame(ctx, {
      width: chosen.width,
      height: chosen.height,
      scene: entry.scene,
      image: entry.image,
      progress,
      globalTimeSec: tSec,
      captionPreset: options.captionPreset,
      captionFont: options.captionFont,
      languageCode: options.languageCode,
      captionsEnabled: options.captionsEnabled !== false,
      aspectRatio,
      isWatermarked: Boolean(options.isWatermarked),
      noiseScratchCanvas,
    });

    const timestampUs = Math.round((frameIdx * 1_000_000) / fps);
    const durationUs = Math.round(1_000_000 / fps);
    const videoFrame = new VideoFrame(canvas, { timestamp: timestampUs, duration: durationUs });
    videoEncoder.encode(videoFrame, { keyFrame: frameIdx % 60 === 0 });
    videoFrame.close();

    // Yield periodically to keep browser UI & progress bar responsive
    if (frameIdx % 10 === 0) {
      options.onProgress?.(Math.min(82, Math.round(15 + (frameIdx / totalFrames) * 67)));
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  // Encode mixed planar stereo PCM into AAC chunks
  if (audioEncoder) {
    options.onProgress?.(85);
    const left = mixedAudio.getChannelData(0);
    const right = mixedAudio.numberOfChannels > 1 ? mixedAudio.getChannelData(1) : left;
    const chunkFrames = 4096;
    const sampleRate = mixedAudio.sampleRate;

    for (let offset = 0; offset < mixedAudio.length; offset += chunkFrames) {
      if (encodeError) throw encodeError;
      const frameCount = Math.min(chunkFrames, mixedAudio.length - offset);
      const planar = new Float32Array(frameCount * 2);
      planar.set(left.subarray(offset, offset + frameCount), 0);
      planar.set(right.subarray(offset, offset + frameCount), frameCount);

      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate,
        numberOfFrames: frameCount,
        numberOfChannels: 2,
        timestamp: Math.round((offset / sampleRate) * 1_000_000),
        data: planar,
      });
      audioEncoder.encode(audioData);
      audioData.close();
    }
    await audioEncoder.flush();
    audioEncoder.close();
  }

  options.onProgress?.(94);
  await videoEncoder.flush();
  videoEncoder.close();

  if (encodeError) throw encodeError;

  muxer.finalize();
  options.onProgress?.(100);

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  return {
    blob,
    filename: `${sanitizeFilename(options.title)}.mp4`,
    mimeType: 'video/mp4',
  };
}

async function exportViaMediaRecorderFallback(
  options: ExportReelOptions,
  images: Array<HTMLImageElement | null>,
  mixedAudio: AudioBuffer,
  totalDurationSec: number,
): Promise<ExportReelResult> {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('UNSUPPORTED_BROWSER');
  }

  const aspectRatio: AspectRatio = options.aspectRatio === '16:9' ? '16:9' : '9:16';
  const width = aspectRatio === '16:9' ? 1280 : 720;
  const height = aspectRatio === '16:9' ? 720 : 1280;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  const noiseScratchCanvas = document.createElement('canvas');

  const audioCtx = new AudioContext();
  const dest = audioCtx.createMediaStreamDestination();
  const src = audioCtx.createBufferSource();
  src.buffer = mixedAudio;
  src.connect(dest);

  const videoStream = canvas.captureStream(30);
  const combinedStream = new MediaStream([
    ...videoStream.getVideoTracks(),
    ...dest.stream.getAudioTracks(),
  ]);

  const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
    ? 'video/webm;codecs=vp9,opus'
    : 'video/webm';

  const recorder = new MediaRecorder(combinedStream, { mimeType, videoBitsPerSecond: 3_000_000 });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  const timeline: Array<{ startSec: number; endSec: number; scene: SceneItem; image: HTMLImageElement | null }> = [];
  let tCursor = 0;
  for (let i = 0; i < options.scenes.length; i++) {
    const dur = Math.max(0.5, options.scenes[i].duration_ms / 1000);
    timeline.push({ startSec: tCursor, endSec: tCursor + dur, scene: options.scenes[i], image: images[i] });
    tCursor += dur;
  }

  const done = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' }));
    recorder.onerror = (e) => reject(e);
  });

  recorder.start(250);
  src.start();
  const startTime = performance.now();

  await new Promise<void>((resolve) => {
    const tick = () => {
      const elapsedSec = (performance.now() - startTime) / 1000;
      if (elapsedSec >= totalDurationSec) {
        resolve();
        return;
      }
      const entry =
        timeline.find((e) => elapsedSec >= e.startSec && elapsedSec < e.endSec) ?? timeline[timeline.length - 1];
      const progress = Math.max(
        0,
        Math.min(1, (elapsedSec - entry.startSec) / Math.max(0.1, entry.endSec - entry.startSec)),
      );
      drawSceneFrame(ctx, {
        width,
        height,
        scene: entry.scene,
        image: entry.image,
        progress,
        globalTimeSec: elapsedSec,
        captionPreset: options.captionPreset,
        captionFont: options.captionFont,
        languageCode: options.languageCode,
        captionsEnabled: options.captionsEnabled !== false,
        aspectRatio,
        isWatermarked: Boolean(options.isWatermarked),
        noiseScratchCanvas,
      });
      options.onProgress?.(Math.min(95, Math.round(15 + (elapsedSec / totalDurationSec) * 80)));
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  recorder.stop();
  src.stop();
  await audioCtx.close();

  const blob = await done;
  options.onProgress?.(100);
  return {
    blob,
    filename: `${sanitizeFilename(options.title)}.webm`,
    mimeType: 'video/webm',
  };
}

export async function exportReelVideo(options: ExportReelOptions): Promise<ExportReelResult> {
  if (!options.scenes || options.scenes.length === 0) {
    throw new Error('No scenes available to export.');
  }

  options.onProgress?.(3);
  const totalDurationSec = Math.max(
    1,
    options.scenes.reduce((acc, s) => acc + Math.max(500, s.duration_ms), 0) / 1000,
  );

  // Preload all scene images, selected caption font, and mix full audio offline in parallel
  const fontReadyPromise =
    options.captionsEnabled !== false && options.captionFont
      ? ensureCaptionFontLoaded(options.captionFont).then(async () => {
          if (typeof document !== 'undefined' && document.fonts?.ready) {
            await document.fonts.ready;
          }
        })
      : Promise.resolve();

  const [images, mixedAudio] = await Promise.all([
    Promise.all(options.scenes.map((sc) => loadImage(sc.image_url))),
    renderMixedAudioBuffer({
      scenes: options.scenes,
      musicUrl: options.musicUrl,
      musicVolume: options.musicVolume ?? 0.25,
      totalDurationSec,
    }),
    fontReadyPromise,
  ]);

  options.onProgress?.(15);

  const hasWebCodecs =
    typeof VideoEncoder !== 'undefined' &&
    typeof AudioEncoder !== 'undefined' &&
    typeof VideoFrame !== 'undefined' &&
    typeof AudioData !== 'undefined';

  if (hasWebCodecs) {
    try {
      return await exportViaWebCodecsMp4(options, images, mixedAudio, totalDurationSec);
    } catch (err) {
      console.warn('[videoExport] WebCodecs MP4 failed, attempting MediaRecorder fallback:', err);
    }
  }

  return await exportViaMediaRecorderFallback(options, images, mixedAudio, totalDurationSec);
}
