import fs from 'node:fs';
import path from 'node:path';
import type { UgcCategoryId, UgcRecipeSummary } from '../../../src/shared/types.ts';
import { UGC_CATEGORIES } from '../../../src/shared/types.ts';
import { db } from '../../db.ts';
import { UgcRecipeSchema, type UgcRecipe } from './schema.ts';

const RECIPES_DIR = path.resolve(process.cwd(), 'server', 'ugc', 'recipes');

const loadedRecipes: UgcRecipe[] = [];
const recipeById = new Map<string, UgcRecipe>();
const recipeByCategory = new Map<UgcCategoryId, UgcRecipe>();

function loadAllRecipesFromDisk(): void {
  if (loadedRecipes.length > 0) return;
  const files = fs
    .readdirSync(RECIPES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  for (const file of files) {
    const raw = fs.readFileSync(path.join(RECIPES_DIR, file), 'utf8');
    const parsed = UgcRecipeSchema.parse(JSON.parse(raw));
    loadedRecipes.push(parsed);
    recipeById.set(parsed.id, parsed);
    recipeByCategory.set(parsed.category, parsed);
  }
}

function ensureUgcRecipesSeeded(): void {
  loadAllRecipesFromDisk();
  const now = new Date().toISOString();
  const insertIgnore = db.prepare(
    `INSERT OR IGNORE INTO ugc_recipes (id, version, category, ad_type, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const recipe of loadedRecipes) {
    insertIgnore.run(
      recipe.id,
      recipe.version,
      recipe.category,
      recipe.ad_type,
      recipe.enabled_by_default ? 1 : 0,
      now,
    );
  }
}

function getEnabledMap(): Map<string, boolean> {
  ensureUgcRecipesSeeded();
  const rows = db
    .prepare('SELECT id, enabled FROM ugc_recipes')
    .all() as Array<{ id: string; enabled: number }>;
  const map = new Map<string, boolean>();
  for (const r of rows) {
    map.set(r.id, Boolean(r.enabled));
  }
  return map;
}

export function listUgcRecipes(): Array<UgcRecipe & { enabled: boolean }> {
  const enabledMap = getEnabledMap();
  return UGC_CATEGORIES.map((cat) => recipeByCategory.get(cat))
    .filter((r): r is UgcRecipe => Boolean(r))
    .map((r) => ({
      ...r,
      enabled: enabledMap.get(r.id) ?? r.enabled_by_default,
    }));
}

export function listUgcRecipeSummaries(): UgcRecipeSummary[] {
  return listUgcRecipes().map((r) => ({
    id: r.id,
    version: r.version,
    category: r.category,
    ad_type: r.ad_type,
    title: r.title,
    duration_options: [...r.duration_options],
    lighting_options: [...r.lighting_options],
    music_mood_tags: [...r.music_mood_tags],
    qa_checklist_extra: [...r.qa_checklist_extra],
    enabled: r.enabled,
  }));
}

export function getUgcRecipeById(
  id: string | null | undefined,
): (UgcRecipe & { enabled: boolean }) | null {
  if (!id || !id.trim()) return null;
  const enabledMap = getEnabledMap();
  const found = recipeById.get(id.trim());
  if (!found) return null;
  return {
    ...found,
    enabled: enabledMap.get(found.id) ?? found.enabled_by_default,
  };
}

export function getUgcRecipeByCategory(
  category: string | null | undefined,
): (UgcRecipe & { enabled: boolean }) | null {
  if (!category || !category.trim()) return null;
  const enabledMap = getEnabledMap();
  const found = recipeByCategory.get(category.trim() as UgcCategoryId);
  if (!found) return null;
  return {
    ...found,
    enabled: enabledMap.get(found.id) ?? found.enabled_by_default,
  };
}

export function setUgcRecipeEnabled(
  id: string,
  enabled: boolean,
): (UgcRecipe & { enabled: boolean }) | null {
  const recipe = getUgcRecipeById(id);
  if (!recipe) return null;
  db.prepare('UPDATE ugc_recipes SET enabled = ?, updated_at = ? WHERE id = ?').run(
    enabled ? 1 : 0,
    new Date().toISOString(),
    recipe.id,
  );
  return {
    ...recipe,
    enabled,
  };
}
