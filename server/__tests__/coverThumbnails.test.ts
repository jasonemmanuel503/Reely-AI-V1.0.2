import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  COVER_THUMB_MAX_WIDTH,
  COVER_THUMB_TARGET_BYTES,
  createCoverThumbnailAndPlaceholder,
} from '../styleCovers.ts';
import { hydrateNicheRows, hydrateStyleRows } from '../store/sqliteStore.ts';

test('createCoverThumbnailAndPlaceholder produces 3:4 WebP <= 480px and <= 30 KB plus LQIP placeholder', async () => {
  const samplePath = path.resolve(
    process.cwd(),
    'src/assets/images/ghibli_character_portrait_1795355968900.jpg',
  );
  const inputBuffer = await fsp.readFile(samplePath);
  assert.ok(inputBuffer.length > 500_000, 'Expected heavy raw fixture image (> 500 KB)');

  const { thumb, placeholderDataUri } = await createCoverThumbnailAndPlaceholder(
    inputBuffer,
    'image/jpeg',
  );

  assert.equal(thumb.mimeType, 'image/webp');
  assert.equal(thumb.ext, 'webp');
  assert.ok(thumb.width <= COVER_THUMB_MAX_WIDTH, `Expected width <= 480, got ${thumb.width}`);
  assert.ok(
    thumb.buffer.length <= COVER_THUMB_TARGET_BYTES,
    `Expected thumb <= ${COVER_THUMB_TARGET_BYTES} B, got ${thumb.buffer.length} B`,
  );
  assert.ok(
    Math.abs(thumb.width / thumb.height - 0.75) < 0.02,
    `Expected 3:4 aspect ratio, got ${thumb.width}x${thumb.height}`,
  );
  assert.ok(
    placeholderDataUri.startsWith('data:image/webp;base64,'),
    'Expected WebP base64 LQIP data URI',
  );
  assert.ok(
    placeholderDataUri.length < 1024,
    `Expected tiny LQIP placeholder (< 1 KB), got ${placeholderDataUri.length} chars`,
  );

  assert.equal(thumb.buffer.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(thumb.buffer.subarray(8, 12).toString('ascii'), 'WEBP');
});

test('hydrateStyleRows and hydrateNicheRows emit versioned immutable cover URLs and gate pending covers to admin', async () => {
  const styles = await hydrateStyleRows([
    {
      id: 'style-1',
      slug: 'japanese_anime',
      name: 'Japanese Anime',
      difficulty: 'medium',
      description: 'Cel shaded',
      style_card: '{}',
      cover_asset_url: 'storage://assets/styles/covers/japanese_anime-v2-full.webp',
      cover_thumb_url: 'storage://assets/styles/covers/japanese_anime-v2-thumb.webp',
      cover_placeholder: 'data:image/webp;base64,AAAA',
      cover_status: 'generated',
      cover_version: 2,
      cover_pending_url: 'storage://assets/styles/covers/japanese_anime-v3-full.webp',
      cover_pending_thumb_url: 'storage://assets/styles/covers/japanese_anime-v3-thumb.webp',
      cover_pending_placeholder: 'data:image/webp;base64,BBBB',
      cover_pending_version: 3,
      image_cost_multiplier: 1,
      consistency_pass_rate: 90,
      active: 1,
    },
    {
      id: 'style-2',
      slug: 'stickman',
      name: 'Stickman',
      difficulty: 'easy',
      description: 'Ink',
      style_card: '{}',
      cover_asset_url: '',
      cover_thumb_url: '',
      cover_placeholder: '',
      cover_status: 'missing',
      cover_version: 0,
      image_cost_multiplier: 1,
      consistency_pass_rate: 95,
      active: 1,
    },
  ]);

  assert.equal(styles[0].cover_asset_url, '/api/covers/style/japanese_anime/v2/full.webp');
  assert.equal(styles[0].cover_thumb_url, '/api/covers/style/japanese_anime/v2/thumb.webp');
  assert.equal(styles[0].cover_placeholder, 'data:image/webp;base64,AAAA');
  assert.equal(styles[0].cover_status, 'approved');
  assert.equal('cover_pending_url' in styles[0], false);
  assert.equal(styles[1].cover_thumb_url, '');
  assert.equal(styles[1].cover_status, 'missing');

  const adminStyles = await hydrateStyleRows(
    [
      {
        id: 'style-1',
        slug: 'japanese_anime',
        name: 'Japanese Anime',
        difficulty: 'medium',
        description: 'Cel shaded',
        style_card: '{}',
        cover_asset_url: 'storage://assets/styles/covers/japanese_anime-v2-full.webp',
        cover_thumb_url: 'storage://assets/styles/covers/japanese_anime-v2-thumb.webp',
        cover_placeholder: 'data:image/webp;base64,AAAA',
        cover_status: 'generated',
        cover_version: 2,
        cover_pending_url: 'storage://assets/styles/covers/japanese_anime-v3-full.webp',
        cover_pending_thumb_url: 'storage://assets/styles/covers/japanese_anime-v3-thumb.webp',
        cover_pending_placeholder: 'data:image/webp;base64,BBBB',
        cover_pending_version: 3,
        image_cost_multiplier: 1,
        consistency_pass_rate: 90,
        active: 1,
      },
    ],
    { includeAdminPending: true },
  );
  assert.equal(adminStyles[0].cover_status, 'generated');
  assert.equal(adminStyles[0].cover_pending_url, '/api/covers/style/japanese_anime/v3/pending-full.webp');
  assert.equal(adminStyles[0].cover_pending_thumb_url, '/api/covers/style/japanese_anime/v3/pending-thumb.webp');

  const niches = await hydrateNicheRows([
    {
      id: 'niche-1',
      slug: 'psychology-mind',
      name: 'Psychology & Mind',
      description: 'Behavioral insights',
      cover_asset_url: 'storage://assets/niches/covers/psychology-mind-v1-full.webp',
      cover_thumb_url: 'storage://assets/niches/covers/psychology-mind-v1-thumb.webp',
      cover_placeholder: 'data:image/webp;base64,CCCC',
      cover_status: 'approved',
      cover_version: 1,
      active: 1,
    },
  ]);
  assert.equal(niches[0].cover_asset_url, '/api/covers/niche/psychology-mind/v1/full.webp');
  assert.equal(niches[0].cover_thumb_url, '/api/covers/niche/psychology-mind/v1/thumb.webp');
  assert.equal(niches[0].cover_placeholder, 'data:image/webp;base64,CCCC');
  assert.equal(niches[0].cover_status, 'approved');
});
