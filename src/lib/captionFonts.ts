import { getCaptionFontOption, normalizeCaptionFont } from '../shared/renderSpec';

const loadedFamilies = new Set<string>();
const inFlightLoads = new Map<string, Promise<void>>();

/**
 * Loads the requested curated Google Font on demand using the CSS Font Loading API
 * (`FontFace` with `display: 'swap'` backed by local bundled `/fonts/*.ttf` assets).
 * Does not eagerly load all 16 fonts on first paint and deduplicates concurrent requests.
 */
export async function ensureCaptionFontLoaded(family: string | null | undefined): Promise<boolean> {
  if (typeof window === 'undefined' || typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) {
    return false;
  }

  const normalized = normalizeCaptionFont(family);
  const opt = getCaptionFontOption(normalized);
  if (!opt) {
    try {
      await document.fonts.load(`700 24px "${family || 'Noto Sans'}"`);
      return true;
    } catch {
      return false;
    }
  }

  if (loadedFamilies.has(opt.family)) {
    return true;
  }

  const existingPromise = inFlightLoads.get(opt.family);
  if (existingPromise) {
    await existingPromise;
    return loadedFamilies.has(opt.family);
  }

  const loadPromise = (async () => {
    try {
      const loadFaces = opt.files.map(async (fileSpec) => {
        const fontUrl = `/fonts/${encodeURIComponent(fileSpec.fileName)}`;
        const face = new FontFace(opt.family, `url(${fontUrl})`, {
          weight: String(fileSpec.weight),
          style: fileSpec.style,
          display: 'swap',
        });
        const loaded = await face.load();
        document.fonts.add(loaded);
      });

      await Promise.all(loadFaces);
      await document.fonts.load(`${opt.defaultBoldWeight} 24px "${opt.family}"`).catch(() => {});
      loadedFamilies.add(opt.family);
    } catch (err) {
      console.warn(`[captionFonts] Failed loading "${opt.family}" on demand:`, err);
    } finally {
      inFlightLoads.delete(opt.family);
    }
  })();

  inFlightLoads.set(opt.family, loadPromise);
  await loadPromise;
  return loadedFamilies.has(opt.family);
}

export function isCaptionFontLoaded(family: string | null | undefined): boolean {
  if (!family) return false;
  const opt = getCaptionFontOption(family);
  return opt ? loadedFamilies.has(opt.family) : false;
}
