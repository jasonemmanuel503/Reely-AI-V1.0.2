import {
  clampEffectPct,
  computeSceneTransformValues,
  DEFAULT_SCENE_EFFECTS,
  getAtmosphereParams,
  getCapCutShakeOffsets,
  getEffectiveEffects,
  getNoiseGridDimensions,
  NOISE_COLOR_SWATCHES,
  NOISE_GRID_HEIGHT,
  NOISE_GRID_WIDTH,
  normalizeHexColor,
  normalizeSceneEffects,
  parseHexRgb,
  type SceneEffectValues,
  type SceneTransformValues,
  writeNoiseRgbaBuffer,
} from '../shared/renderSpec.ts';

export {
  clampEffectPct,
  computeSceneTransformValues,
  DEFAULT_SCENE_EFFECTS,
  getCapCutShakeOffsets,
  getEffectiveEffects,
  getNoiseGridDimensions,
  NOISE_COLOR_SWATCHES,
  NOISE_GRID_HEIGHT,
  NOISE_GRID_WIDTH,
  normalizeHexColor,
  normalizeSceneEffects,
  parseHexRgb,
  type SceneEffectValues,
  type SceneTransformValues,
};

export function computeCombinedSceneTransform(params: Parameters<typeof computeSceneTransformValues>[0]): string {
  const t = computeSceneTransformValues(params);
  return `translate(${t.translateXPct.toFixed(3)}%, ${t.translateYPct.toFixed(3)}%) rotate(${t.rotateDeg.toFixed(3)}deg) scale(${t.scale.toFixed(4)})`;
}

export function getAtmosphereImageFilter(atmosphere: number): string {
  const { brightnessFactor, contrastFactor, saturateFactor } = getAtmosphereParams(atmosphere);
  return `brightness(${brightnessFactor.toFixed(3)}) contrast(${contrastFactor.toFixed(3)}) saturate(${saturateFactor.toFixed(3)})`;
}

export function getAtmosphereVignetteBackground(atmosphere: number): string {
  const a = clampEffectPct(atmosphere, 0) / 100;
  if (a <= 0.01) return 'none';
  const atm = getAtmosphereParams(atmosphere);
  return `radial-gradient(ellipse at center, rgba(0,0,0,${atm.centerAlpha.toFixed(3)}) 26%, rgba(0,0,0,${atm.midAlpha.toFixed(3)}) 68%, rgba(0,0,0,${atm.edgeAlpha.toFixed(3)}) 100%)`;
}

export function drawAtmosphereVignetteOnCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  atmosphere: number,
): void {
  const a = clampEffectPct(atmosphere, 0) / 100;
  if (a <= 0.01) return;

  const atm = getAtmosphereParams(atmosphere);
  const grad = ctx.createRadialGradient(
    width / 2,
    height / 2,
    width * 0.18,
    width / 2,
    height / 2,
    Math.hypot(width, height) * 0.56,
  );
  grad.addColorStop(0.26, `rgba(0,0,0,${atm.centerAlpha.toFixed(3)})`);
  grad.addColorStop(0.68, `rgba(0,0,0,${atm.midAlpha.toFixed(3)})`);
  grad.addColorStop(1, `rgba(0,0,0,${atm.edgeAlpha.toFixed(3)})`);

  ctx.save();
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

export function renderNoiseToCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  effects: Pick<SceneEffectValues, 'noise_enabled' | 'noise_color' | 'noise_size' | 'noise_intensity'>,
  seedOffset: number,
): void {
  ctx.clearRect(0, 0, width, height);
  if (!effects.noise_enabled) return;

  const density = clampEffectPct(effects.noise_intensity, 0) / 100;
  if (density <= 0.01) return;

  const imgData = ctx.createImageData(width, height);
  writeNoiseRgbaBuffer(imgData.data, width, height, effects, seedOffset, 1);
  ctx.putImageData(imgData, 0, 0);
}

export function drawNoiseOverlayToCanvas(
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number,
  effects: Pick<
    SceneEffectValues,
    'noise_enabled' | 'noise_color' | 'noise_size' | 'noise_intensity' | 'noise_opacity'
  >,
  seedOffset: number,
  scratchCanvas?: HTMLCanvasElement | null,
): void {
  if (!effects.noise_enabled) return;
  const opacityPct = clampEffectPct(effects.noise_opacity, 0);
  const densityPct = clampEffectPct(effects.noise_intensity, 0);
  if (opacityPct <= 0 || densityPct <= 0) return;

  const grid = getNoiseGridDimensions(width > height ? '16:9' : '9:16');
  const canvas =
    scratchCanvas ??
    (() => {
      const c = document.createElement('canvas');
      c.width = grid.width;
      c.height = grid.height;
      return c;
    })();

  if (canvas.width !== grid.width) canvas.width = grid.width;
  if (canvas.height !== grid.height) canvas.height = grid.height;

  const nCtx = canvas.getContext('2d');
  if (!nCtx) return;

  renderNoiseToCanvas(nCtx, canvas.width, canvas.height, effects, seedOffset);

  targetCtx.save();
  targetCtx.globalAlpha = opacityPct / 100;
  targetCtx.imageSmoothingEnabled = false;
  targetCtx.drawImage(canvas, 0, 0, width, height);
  targetCtx.restore();
}
