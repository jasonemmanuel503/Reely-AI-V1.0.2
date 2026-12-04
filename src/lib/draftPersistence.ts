import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiFetch, getAuthToken } from './api.ts';
import {
  deriveDraftTitle,
  getPayloadByteSize,
  isDraftMeaningful,
  MAX_DRAFT_PROMPT_CHARS,
  reconcileDraftCandidate,
  sanitizeDraftPayload,
} from '../shared/drafts.ts';
import type { CreationDraft, DraftKind } from '../shared/types.ts';

export type DraftSaveStatus = 'idle' | 'saving' | 'saved' | 'offline';

export interface LocalDraftSnapshot {
  id: string;
  userId: string;
  kind: DraftKind;
  step: number;
  title: string;
  thumbnail_url: string | null;
  payload: Record<string, unknown>;
  updated_at: string;
}

export interface LocalPromptSnapshot {
  text: string;
  updated_at: string;
  draftId: string | null;
}

const PROMPT_KEY_PREFIX = 'reely:prompt:';
const DRAFT_KEY_PREFIX = 'reely:draft:';
const DRAFT_LATEST_PREFIX = 'reely:draft_latest:';

/** Keepalive fetch has a ~64 KB body limit in browsers; leave headroom for headers/envelope. */
const MAX_KEEPALIVE_BODY_BYTES = 56 * 1024;

function getSafeStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Private browsing or restricted iframe
  }
  return null;
}

export function buildPromptStorageKey(userId: string, kind: DraftKind, slot = 'main'): string {
  const safeUser = userId.trim() || 'anon';
  const safeSlot = slot.trim() || 'main';
  return `${PROMPT_KEY_PREFIX}${safeUser}:${kind}:${safeSlot}`;
}

export function buildDraftStorageKey(userId: string, kind: DraftKind, draftId: string): string {
  const safeUser = userId.trim() || 'anon';
  return `${DRAFT_KEY_PREFIX}${safeUser}:${kind}:${draftId}`;
}

export function buildLatestDraftPointerKey(userId: string, kind: DraftKind): string {
  const safeUser = userId.trim() || 'anon';
  return `${DRAFT_LATEST_PREFIX}${safeUser}:${kind}`;
}

export function generateClientDraftId(kind: DraftKind): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `d_${kind}_${rand}`;
}

export function clampPromptText(text: string): string {
  if (typeof text !== 'string') return '';
  return text.length > MAX_DRAFT_PROMPT_CHARS ? text.slice(0, MAX_DRAFT_PROMPT_CHARS) : text;
}

export function saveLocalPrompt(
  userId: string,
  kind: DraftKind,
  slot: string,
  text: string,
  draftId: string | null = null,
): LocalPromptSnapshot | null {
  if (!userId) return null;
  const storage = getSafeStorage();
  if (!storage) return null;
  const clamped = clampPromptText(text);
  const key = buildPromptStorageKey(userId, kind, slot);
  try {
    if (!clamped.trim()) {
      storage.removeItem(key);
      return null;
    }
    const snap: LocalPromptSnapshot = {
      text: clamped,
      updated_at: new Date().toISOString(),
      draftId,
    };
    storage.setItem(key, JSON.stringify(snap));
    return snap;
  } catch {
    return null;
  }
}

export function loadLocalPrompt(
  userId: string,
  kind: DraftKind,
  slot = 'main',
): LocalPromptSnapshot | null {
  if (!userId) return null;
  const storage = getSafeStorage();
  if (!storage) return null;
  const key = buildPromptStorageKey(userId, kind, slot);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalPromptSnapshot>;
    if (typeof parsed.text !== 'string' || !parsed.text.trim()) return null;
    return {
      text: clampPromptText(parsed.text),
      updated_at:
        typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date(0).toISOString(),
      draftId: typeof parsed.draftId === 'string' && parsed.draftId ? parsed.draftId : null,
    };
  } catch {
    return null;
  }
}

export function clearLocalPrompt(userId: string, kind: DraftKind, slot = 'main'): void {
  if (!userId) return;
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.removeItem(buildPromptStorageKey(userId, kind, slot));
  } catch {
    // Ignore storage errors
  }
}

export function saveLocalDraftSnapshot(snapshot: LocalDraftSnapshot): LocalDraftSnapshot | null {
  if (!snapshot.userId || !snapshot.id) return null;
  const storage = getSafeStorage();
  if (!storage) return null;
  const sanitized = sanitizeDraftPayload(snapshot.payload);
  const normalized: LocalDraftSnapshot = {
    ...snapshot,
    title: deriveDraftTitle(snapshot.kind, sanitized, snapshot.title),
    payload: sanitized,
    updated_at: snapshot.updated_at || new Date().toISOString(),
  };
  try {
    storage.setItem(
      buildDraftStorageKey(normalized.userId, normalized.kind, normalized.id),
      JSON.stringify(normalized),
    );
    storage.setItem(
      buildLatestDraftPointerKey(normalized.userId, normalized.kind),
      normalized.id,
    );
    return normalized;
  } catch {
    return null;
  }
}

export function loadLocalDraftSnapshot(
  userId: string,
  kind: DraftKind,
  draftId?: string | null,
): LocalDraftSnapshot | null {
  if (!userId) return null;
  const storage = getSafeStorage();
  if (!storage) return null;
  try {
    let targetId = draftId ?? null;
    if (!targetId) {
      targetId = storage.getItem(buildLatestDraftPointerKey(userId, kind));
    }
    if (!targetId) return null;
    const raw = storage.getItem(buildDraftStorageKey(userId, kind, targetId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalDraftSnapshot>;
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.payload !== 'object' || !parsed.payload) {
      return null;
    }
    const sanitized = sanitizeDraftPayload(parsed.payload as Record<string, unknown>);
    return {
      id: parsed.id,
      userId,
      kind,
      step: Math.max(1, Math.min(10, Math.round(Number(parsed.step) || 1))),
      title: deriveDraftTitle(kind, sanitized, typeof parsed.title === 'string' ? parsed.title : undefined),
      thumbnail_url: typeof parsed.thumbnail_url === 'string' ? parsed.thumbnail_url : null,
      payload: sanitized,
      updated_at:
        typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export function clearLocalDraftSnapshot(
  userId: string,
  kind: DraftKind,
  draftId?: string | null,
): void {
  if (!userId) return;
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    const pointerKey = buildLatestDraftPointerKey(userId, kind);
    const latestId = storage.getItem(pointerKey);
    if (draftId) {
      storage.removeItem(buildDraftStorageKey(userId, kind, draftId));
    }
    if (!draftId || latestId === draftId) {
      if (latestId) {
        storage.removeItem(buildDraftStorageKey(userId, kind, latestId));
      }
      storage.removeItem(pointerKey);
    }
  } catch {
    // Ignore storage errors
  }
}

export function listLocalDraftSnapshotsForUser(userId: string): LocalDraftSnapshot[] {
  if (!userId) return [];
  const storage = getSafeStorage();
  if (!storage) return [];
  const prefix = `${DRAFT_KEY_PREFIX}${userId}:`;
  const results: LocalDraftSnapshot[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const raw = storage.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as Partial<LocalDraftSnapshot>;
        if (!parsed?.id || !parsed.kind || !parsed.payload) continue;
        const sanitized = sanitizeDraftPayload(parsed.payload as Record<string, unknown>);
        if (!isDraftMeaningful(parsed.kind, sanitized, Number(parsed.step) || 1)) continue;
        results.push({
          id: parsed.id,
          userId,
          kind: parsed.kind,
          step: Math.max(1, Math.min(10, Math.round(Number(parsed.step) || 1))),
          title: deriveDraftTitle(
            parsed.kind,
            sanitized,
            typeof parsed.title === 'string' ? parsed.title : undefined,
          ),
          thumbnail_url: typeof parsed.thumbnail_url === 'string' ? parsed.thumbnail_url : null,
          payload: sanitized,
          updated_at:
            typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date(0).toISOString(),
        });
      } catch {
        // Ignore corrupted entries
      }
    }
  } catch {
    return results;
  }
  return results.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
}

export function reconcileServerDraftsWithLocal(
  userId: string,
  serverDrafts: CreationDraft[],
): CreationDraft[] {
  const byId = new Map<string, CreationDraft>();
  for (const srv of serverDrafts) {
    const local = loadLocalDraftSnapshot(userId, srv.kind, srv.id);
    if (local) {
      const rec = reconcileDraftCandidate(
        {
          id: local.id,
          kind: local.kind,
          step: local.step,
          payload: local.payload,
          title: local.title,
          updated_at: local.updated_at,
        },
        {
          id: srv.id,
          kind: srv.kind,
          step: srv.step,
          payload: srv.payload,
          title: srv.title,
          updated_at: srv.updated_at,
        },
      );
      if (rec.localIsNewer && rec.chosen) {
        byId.set(srv.id, {
          ...srv,
          step: rec.chosen.step,
          payload: rec.chosen.payload,
          title: rec.chosen.title ?? srv.title,
          thumbnail_url: local.thumbnail_url ?? srv.thumbnail_url,
          updated_at: rec.chosen.updated_at,
        });
        continue;
      }
    }
    byId.set(srv.id, srv);
  }

  for (const local of listLocalDraftSnapshotsForUser(userId)) {
    if (!byId.has(local.id)) {
      byId.set(local.id, {
        id: local.id,
        user_id: userId,
        kind: local.kind,
        step: local.step,
        payload: local.payload,
        title: local.title,
        thumbnail_url: local.thumbnail_url,
        status: 'active',
        created_at: local.updated_at,
        updated_at: local.updated_at,
      });
    }
  }

  return Array.from(byId.values()).sort(
    (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
  );
}

export function placeCaretAtEnd(el: HTMLTextAreaElement | HTMLInputElement | null): void {
  if (!el) return;
  try {
    const len = el.value.length;
    el.setSelectionRange(len, len);
  } catch {
    // Ignore non-selectable input types
  }
}

export function upsertDraftWithKeepalive(
  draftId: string,
  body: {
    kind: DraftKind;
    step: number;
    payload: Record<string, unknown>;
    title?: string;
    thumbnail_url?: string | null;
    expected_updated_at?: string;
  },
): void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return;
  const serialized = JSON.stringify({
    ...body,
    payload: sanitizeDraftPayload(body.payload),
  });
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'ReelyAI',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const canKeepalive = getPayloadByteSize(serialized) <= MAX_KEEPALIVE_BODY_BYTES;
  void fetch(`/api/drafts/${encodeURIComponent(draftId)}`, {
    method: 'PUT',
    keepalive: canKeepalive,
    credentials: 'include',
    headers,
    body: serialized,
  }).catch(() => {});
}

export async function upsertServerDraft(
  draftId: string,
  body: {
    kind: DraftKind;
    step: number;
    payload: Record<string, unknown>;
    title?: string;
    thumbnail_url?: string | null;
    expected_updated_at?: string;
  },
): Promise<CreationDraft> {
  const res = await apiFetch<{ draft: CreationDraft }>(
    `/api/drafts/${encodeURIComponent(draftId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({
        ...body,
        payload: sanitizeDraftPayload(body.payload),
      }),
    },
  );
  return res.draft;
}

export interface UseDraftAutosaveOptions {
  userId?: string;
  kind: DraftKind;
  initialDraftId?: string | null;
  initialUpdatedAt?: string | null;
  step: number;
  payload: Record<string, unknown>;
  title?: string;
  thumbnailUrl?: string | null;
  /** Prompt fields mirrored immediately (300ms) into localStorage for rapid recovery. */
  promptSlots?: Array<{ slot: string; text: string }>;
  /** Disable server saves temporarily (e.g. while hydration or submission is actively converting). */
  disabled?: boolean;
  onDraftIdAssigned?: (draftId: string) => void;
  onDraftSaved?: (draft: CreationDraft) => void;
}

export function useDraftAutosave(opts: UseDraftAutosaveOptions) {
  const {
    userId = '',
    kind,
    initialDraftId = null,
    initialUpdatedAt = null,
    step,
    payload,
    title,
    thumbnailUrl = null,
    promptSlots = [],
    disabled = false,
    onDraftIdAssigned,
    onDraftSaved,
  } = opts;

  const [draftId, setDraftId] = useState<string | null>(initialDraftId);
  const [saveStatus, setSaveStatus] = useState<DraftSaveStatus>('idle');
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(initialUpdatedAt);

  const draftIdRef = useRef<string | null>(initialDraftId);
  const serverUpdatedAtRef = useRef<string | null>(initialUpdatedAt);
  const disabledRef = useRef<boolean>(disabled);
  const convertedRef = useRef<boolean>(false);
  const hasUserMutationRef = useRef<boolean>(false);
  const lastSerializedRef = useRef<string>('');
  const latestStateRef = useRef({
    userId,
    kind,
    step,
    payload,
    title,
    thumbnailUrl,
    promptSlots,
  });

  latestStateRef.current = {
    userId,
    kind,
    step,
    payload,
    title,
    thumbnailUrl,
    promptSlots,
  };
  disabledRef.current = disabled;

  useEffect(() => {
    if (initialDraftId && initialDraftId !== draftIdRef.current) {
      draftIdRef.current = initialDraftId;
      setDraftId(initialDraftId);
    }
    if (initialUpdatedAt && !serverUpdatedAtRef.current) {
      serverUpdatedAtRef.current = initialUpdatedAt;
      setLastSavedAt(initialUpdatedAt);
    }
  }, [initialDraftId, initialUpdatedAt]);

  const ensureDraftId = useCallback((): string | null => {
    const st = latestStateRef.current;
    if (!st.userId) return null;
    if (!isDraftMeaningful(st.kind, st.payload, st.step)) {
      return draftIdRef.current;
    }
    if (!draftIdRef.current) {
      const nextId = generateClientDraftId(st.kind);
      draftIdRef.current = nextId;
      setDraftId(nextId);
      onDraftIdAssigned?.(nextId);
    }
    return draftIdRef.current;
  }, [onDraftIdAssigned]);

  const persistLocalNow = useCallback(() => {
    const st = latestStateRef.current;
    if (!st.userId || convertedRef.current) return null;
    const cleaned = sanitizeDraftPayload(st.payload);
    const id = ensureDraftId();
    for (const entry of st.promptSlots) {
      saveLocalPrompt(st.userId, st.kind, entry.slot, entry.text, id);
    }
    if (!id || !isDraftMeaningful(st.kind, cleaned, st.step)) {
      return null;
    }
    const snap = saveLocalDraftSnapshot({
      id,
      userId: st.userId,
      kind: st.kind,
      step: st.step,
      title: deriveDraftTitle(st.kind, cleaned, st.title),
      thumbnail_url: st.thumbnailUrl ?? null,
      payload: cleaned,
      updated_at: new Date().toISOString(),
    });
    return snap;
  }, [ensureDraftId]);

  const flushServerNow = useCallback(
    async (useKeepalive = false) => {
      if (disabledRef.current || convertedRef.current) return;
      const st = latestStateRef.current;
      if (!st.userId) return;
      const cleaned = sanitizeDraftPayload(st.payload);
      if (!isDraftMeaningful(st.kind, cleaned, st.step)) return;
      const id = ensureDraftId();
      if (!id) return;

      const resolvedTitle = deriveDraftTitle(st.kind, cleaned, st.title);
      const serialized = JSON.stringify({ step: st.step, payload: cleaned, title: resolvedTitle });
      if (serialized === lastSerializedRef.current && useKeepalive) {
        return;
      }

      persistLocalNow();

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setSaveStatus('offline');
        return;
      }

      const body = {
        kind: st.kind,
        step: st.step,
        payload: cleaned,
        title: resolvedTitle,
        thumbnail_url: st.thumbnailUrl ?? null,
        expected_updated_at: serverUpdatedAtRef.current ?? undefined,
      };

      if (useKeepalive) {
        lastSerializedRef.current = serialized;
        upsertDraftWithKeepalive(id, body);
        return;
      }

      setSaveStatus('saving');
      try {
        const saved = await upsertServerDraft(id, body);
        lastSerializedRef.current = serialized;
        serverUpdatedAtRef.current = saved.updated_at;
        setLastSavedAt(saved.updated_at);
        setSaveStatus('saved');
        onDraftSaved?.(saved);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          // Retry once without stale expected_updated_at so local newer user edits win cleanly
          try {
            const retried = await upsertServerDraft(id, {
              ...body,
              expected_updated_at: undefined,
            });
            lastSerializedRef.current = serialized;
            serverUpdatedAtRef.current = retried.updated_at;
            setLastSavedAt(retried.updated_at);
            setSaveStatus('saved');
            onDraftSaved?.(retried);
            return;
          } catch {
            // Fall through to offline/local safe indicator
          }
        }
        setSaveStatus('offline');
      }
    },
    [ensureDraftId, onDraftSaved, persistLocalNow],
  );

  // 300ms fast local persistence for prompt boxes and draft snapshot
  const serializedWatch = JSON.stringify({
    step,
    payload: sanitizeDraftPayload(payload),
    prompts: promptSlots,
    title: title ?? '',
  });

  useEffect(() => {
    if (disabled || convertedRef.current || !userId) return;
    if (!hasUserMutationRef.current) {
      hasUserMutationRef.current = true;
      // On mount, if there is already meaningful initial content and a draftId, seed lastSerializedRef
      // unless user actually edits something right away.
      if (draftIdRef.current && lastSerializedRef.current === '') {
        const cleaned = sanitizeDraftPayload(payload);
        lastSerializedRef.current = JSON.stringify({
          step,
          payload: cleaned,
          title: deriveDraftTitle(kind, cleaned, title),
        });
      }
      return;
    }

    const localTimer = window.setTimeout(() => {
      persistLocalNow();
    }, 300);

    const serverTimer = window.setTimeout(() => {
      void flushServerNow(false);
    }, 800);

    return () => {
      window.clearTimeout(localTimer);
      window.clearTimeout(serverTimer);
    };
  }, [serializedWatch, userId, kind, disabled, persistLocalNow, flushServerNow]);

  // Flush on visibilitychange (hidden), pagehide, and unmount
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        persistLocalNow();
        void flushServerNow(true);
      }
    };
    const onPageHide = () => {
      persistLocalNow();
      void flushServerNow(true);
    };
    const onOnline = () => {
      const st = latestStateRef.current;
      if (st.userId && isDraftMeaningful(st.kind, sanitizeDraftPayload(st.payload), st.step)) {
        void flushServerNow(false);
      }
    };
    const onOffline = () => {
      setSaveStatus('offline');
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (!convertedRef.current && !disabledRef.current) {
        persistLocalNow();
        void flushServerNow(true);
      }
    };
  }, [flushServerNow, persistLocalNow]);

  const markClearedOrConverted = useCallback(
    (clearDraftRecord = true) => {
      convertedRef.current = true;
      const st = latestStateRef.current;
      for (const entry of st.promptSlots) {
        clearLocalPrompt(st.userId, st.kind, entry.slot);
      }
      if (clearDraftRecord) {
        clearLocalDraftSnapshot(st.userId, st.kind, draftIdRef.current);
      }
      setSaveStatus('idle');
    },
    [],
  );

  const resetForNextDraft = useCallback(() => {
    convertedRef.current = false;
    draftIdRef.current = null;
    serverUpdatedAtRef.current = null;
    lastSerializedRef.current = '';
    setDraftId(null);
    setSaveStatus('idle');
    setLastSavedAt(null);
  }, []);

  return {
    draftId,
    saveStatus,
    lastSavedAt,
    persistLocalNow,
    flushNow: () => flushServerNow(false),
    markClearedOrConverted,
    resetForNextDraft,
  };
}
