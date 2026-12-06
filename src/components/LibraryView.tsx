import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  FileEdit,
  Film,
  FolderUp,
  Megaphone,
  Pencil,
  RefreshCw,
  Trash2,
  User,
  UserPlus,
  Users,
  Video,
} from 'lucide-react';
import { ApiError, apiFetch } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import { formatDurationSeconds } from '../shared/credits.ts';
import { deriveDraftTitle, getTotalStepsForDraftKind } from '../shared/drafts.ts';
import type {
  CharacterItem,
  CreationDraft,
  DraftKind,
  ProjectItem,
  StyleItem,
  UploadItem,
} from '../shared/types.ts';
import { MediaUploader } from './MediaUploader.tsx';
import {
  EmptyState,
  ModalSheet,
  PrimaryButton,
  SecondaryButton,
  SegmentedControl,
  SelectField,
  TextInput,
} from './ui/Primitives.tsx';

type CharacterModalMode = 'create' | 'edit' | 'view_preset';

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.round((ts - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  try {
    const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
    if (abs < 60) return rtf.format(diffSec, 'second');
    if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
    if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
    if (abs < 86400 * 30) return rtf.format(Math.round(diffSec / 86400), 'day');
  } catch {
    // Fallback below
  }
  return new Date(ts).toLocaleDateString();
}

function getDraftKindLabel(kind: DraftKind): string {
  switch (kind) {
    case 'video':
      return t('drafts.kindVideo');
    case 'avatar':
      return t('drafts.kindAvatar');
    case 'ugc':
      return t('drafts.kindUgc');
    case 'reel':
    default:
      return t('drafts.kindReel');
  }
}

export const LibraryView: React.FC<{
  projects: ProjectItem[];
  drafts?: CreationDraft[];
  draftRetentionDays?: number;
  characters: CharacterItem[];
  styles: StyleItem[];
  onOpenProject: (p: ProjectItem) => void;
  onResumeDraft?: (draft: CreationDraft) => void;
  onDeleteDraft?: (draft: CreationDraft) => Promise<void> | void;
  onRefreshProjects: () => void;
  onCharactersChanged: () => Promise<void> | void;
  onStartCreate: () => void;
}> = ({
  projects,
  drafts = [],
  draftRetentionDays = 90,
  characters,
  styles,
  onOpenProject,
  onResumeDraft,
  onDeleteDraft,
  onRefreshProjects,
  onCharactersChanged,
  onStartCreate,
}) => {
  const [tab, setTab] = useState<'reels' | 'drafts' | 'characters' | 'uploads'>('reels');
  const [statusFilter, setStatusFilter] = useState<'all' | 'ready' | 'creating' | 'stopped_partial' | 'failed'>('all');
  const [styleFilter, setStyleFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [rightsChecked, setRightsChecked] = useState(false);
  const [trainingConsent, setTrainingConsent] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [confirmOverwriteProjectId, setConfirmOverwriteProjectId] = useState<string | null>(null);
  const [confirmDeleteProjectId, setConfirmDeleteProjectId] = useState<string | null>(null);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [confirmDeleteDraftId, setConfirmDeleteDraftId] = useState<string | null>(null);
  const [deletingDraftId, setDeletingDraftId] = useState<string | null>(null);

  // Character CRUD modal state
  const [charModalOpen, setCharModalOpen] = useState(false);
  const [charModalMode, setCharModalMode] = useState<CharacterModalMode>('create');
  const [editingChar, setEditingChar] = useState<CharacterItem | null>(null);
  const [charName, setCharName] = useState('');
  const [charStyle, setCharStyle] = useState(styles[0]?.id ?? '');
  const [charAge, setCharAge] = useState('25-32');
  const [charGender, setCharGender] = useState('Neutral');
  const [charHair, setCharHair] = useState('Short curls');
  const [charOutfit, setCharOutfit] = useState('Dark jacket and scarf');
  const [charMood, setCharMood] = useState('Calm');
  const [charSig, setCharSig] = useState('Silver watch');
  const [charSaving, setCharSaving] = useState(false);
  const [charDeletingId, setCharDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [charError, setCharError] = useState<string | null>(null);
  const [charNotice, setCharNotice] = useState<string | null>(null);

  const styleMap = useMemo(() => {
    const map = new Map<string, StyleItem>();
    for (const st of styles) map.set(st.id, st);
    return map;
  }, [styles]);

  const loadUploads = async () => {
    setActionError(null);
    try {
      const list = await apiFetch<UploadItem[]>('/api/uploads');
      setUploads(list);
    } catch (err) {
      setActionError(err instanceof ApiError ? t(err.errorKey) : t('errors.networkError'));
    }
  };

  useEffect(() => {
    if (tab === 'uploads') void loadUploads();
  }, [tab]);

  const filteredReels = projects.filter((p) => {
    if (statusFilter !== 'all' && p.status !== statusFilter) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return p.title.toLowerCase().includes(q) || p.topic.toLowerCase().includes(q);
    }
    return true;
  });

  const filteredCharacters = characters.filter((c) => {
    if (styleFilter !== 'all' && c.style_id !== styleFilter) return false;
    return true;
  });

  const openCreateCharacter = () => {
    setCharModalMode('create');
    setEditingChar(null);
    setCharName('');
    setCharStyle(styles[0]?.id ?? '');
    setCharAge('25-32');
    setCharGender('Neutral');
    setCharHair('Short dark curls');
    setCharOutfit('Dark jacket and flowing scarf');
    setCharMood('Calm and focused');
    setCharSig('Silver watch');
    setCharError(null);
    setConfirmDeleteId(null);
    setCharModalOpen(true);
  };

  const openCharacterModal = (c: CharacterItem) => {
    setEditingChar(c);
    setCharModalMode(c.is_preset ? 'view_preset' : 'edit');
    setCharName(c.is_preset ? `${c.name} Custom` : c.name);
    setCharStyle(c.style_id || styles[0]?.id || '');
    setCharAge(c.age_range);
    setCharGender(c.gender);
    setCharHair(c.hair);
    setCharOutfit(c.outfit);
    setCharMood(c.mood);
    setCharSig(c.signature_item);
    setCharError(null);
    setConfirmDeleteId(null);
    setCharModalOpen(true);
  };

  const handleSubmitCharacter = async (e: React.FormEvent) => {
    e.preventDefault();
    setCharError(null);
    setCharSaving(true);
    try {
      const payload = {
        name: charName.trim(),
        style_id: charStyle,
        age_range: charAge.trim(),
        gender: charGender.trim(),
        hair: charHair.trim(),
        outfit: charOutfit.trim(),
        mood: charMood.trim(),
        signature_item: charSig.trim(),
      };

      if (charModalMode === 'edit' && editingChar && !editingChar.is_preset) {
        await apiFetch<CharacterItem>(`/api/characters/${editingChar.id}`, {
          method: 'PATCH',
          timeoutMs: 60_000,
          body: JSON.stringify(payload),
        });
        await onCharactersChanged();
        setCharNotice(t('library.characterUpdated'));
      } else {
        await apiFetch<CharacterItem>('/api/characters', {
          method: 'POST',
          timeoutMs: 60_000,
          body: JSON.stringify(payload),
        });
        await onCharactersChanged();
        setCharNotice(t('library.characterSaved'));
      }
      setCharModalOpen(false);
    } catch (err) {
      setCharError(err instanceof ApiError ? err.errorKey : 'library.characterError');
    } finally {
      setCharSaving(false);
    }
  };

  const handleDeleteCharacter = async (id: string) => {
    setCharError(null);
    setCharDeletingId(id);
    try {
      await apiFetch(`/api/characters/${id}`, { method: 'DELETE' });
      await onCharactersChanged();
      setConfirmDeleteId(null);
      if (editingChar?.id === id) {
        setCharModalOpen(false);
      }
      setCharNotice(t('library.characterDeleted'));
    } catch (err) {
      setCharError(err instanceof ApiError ? err.errorKey : 'library.characterError');
    } finally {
      setCharDeletingId(null);
    }
  };

  const handleDeleteUpload = async (id: string) => {
    setActionError(null);
    try {
      await apiFetch(`/api/uploads/${id}`, { method: 'DELETE' });
      await loadUploads();
    } catch (err) {
      setActionError(err instanceof ApiError ? t(err.errorKey) : t('errors.networkError'));
    }
  };

  const handleRetryProject = async (proj: ProjectItem, confirmOverwrite = false) => {
    setActionError(null);
    if (proj.project_kind === 'video') {
      try {
        await apiFetch(`/api/videos/${proj.id}/retry`, {
          method: 'POST',
          timeoutMs: 45_000,
          body: JSON.stringify({}),
        });
        onRefreshProjects();
        onOpenProject({ ...proj, status: 'creating' });
      } catch (err) {
        if (err instanceof ApiError && err.status === 402) {
          const needed = Number(err.data?.needed ?? 0);
          const available = Number(err.data?.available ?? 0);
          setActionError(t('video.retryInsufficient', { needed, available }));
        } else {
          setActionError(err instanceof ApiError ? t(err.errorKey) : t('pipeline.errorGeneric'));
        }
      }
      return;
    }

    try {
      await apiFetch(`/api/projects/${proj.id}/retry`, {
        method: 'POST',
        timeoutMs: 45_000,
        body: JSON.stringify(confirmOverwrite ? { confirm_overwrite: true } : {}),
      });
      setConfirmOverwriteProjectId(null);
      onRefreshProjects();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.requiresConfirm) {
        setConfirmOverwriteProjectId(proj.id);
      } else {
        setActionError(err instanceof ApiError ? t(err.errorKey) : t('pipeline.errorGeneric'));
      }
    }
  };

  const handleDeleteProject = async (proj: ProjectItem) => {
    if (proj.status === 'creating') {
      setActionError(t('reel.deleteWhileCreatingError'));
      return;
    }
    setActionError(null);
    setActionNotice(null);
    setDeletingProjectId(proj.id);
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(proj.id)}`, { method: 'DELETE' });
      setConfirmDeleteProjectId(null);
      setActionNotice(t('reel.projectDeleted'));
      onRefreshProjects();
    } catch (err) {
      setActionError(err instanceof ApiError ? t(err.errorKey) : t('errors.networkError'));
    } finally {
      setDeletingProjectId(null);
    }
  };

  const handleDeleteDraftItem = async (draft: CreationDraft) => {
    if (!onDeleteDraft) return;
    setActionError(null);
    setActionNotice(null);
    setDeletingDraftId(draft.id);
    try {
      await onDeleteDraft(draft);
      setConfirmDeleteDraftId(null);
      setActionNotice(t('library.draftDeleted'));
    } catch (err) {
      setActionError(err instanceof ApiError ? t(err.errorKey) : t('errors.networkError'));
    } finally {
      setDeletingDraftId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">{t('library.title')}</h1>
        <SegmentedControl<'reels' | 'drafts' | 'characters' | 'uploads'>
          value={tab}
          onChange={(next) => {
            setActionError(null);
            setActionNotice(null);
            setTab(next);
          }}
          options={[
            { value: 'reels', label: t('library.tabReels') },
            {
              value: 'drafts',
              label: drafts.length > 0 ? `${t('library.tabDrafts')} (${drafts.length})` : t('library.tabDrafts'),
            },
            { value: 'characters', label: t('library.tabCharacters') },
            { value: 'uploads', label: t('library.tabUploads') },
          ]}
        />
      </div>

      {actionNotice && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#15803D] dark:text-[#4ADE80] text-sm font-medium flex items-center justify-between gap-3"
        >
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {actionNotice}
          </span>
          <button
            type="button"
            onClick={() => setActionNotice(null)}
            className="text-xs font-semibold underline"
          >
            {t('common.dismiss')}
          </button>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171] text-sm font-medium flex items-center justify-between gap-3"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            {actionError}
          </span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-xs font-semibold underline"
          >
            {t('common.dismiss')}
          </button>
        </div>
      )}

      {tab === 'reels' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
            <div className="flex-1 max-w-sm">
              <TextInput
                id="lib-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('library.searchPlaceholder')}
              />
            </div>
            <SegmentedControl<'all' | 'ready' | 'creating' | 'stopped_partial' | 'failed'>
              value={statusFilter}
              onChange={setStatusFilter}
              options={[
                { value: 'all', label: t('library.filterAll') },
                { value: 'ready', label: t('library.filterReady') },
                { value: 'creating', label: t('library.filterCreating') },
                { value: 'stopped_partial', label: t('library.filterStopped') },
                { value: 'failed', label: t('library.filterFailed') },
              ]}
            />
          </div>

          {filteredReels.length === 0 ? (
            <EmptyState
              icon={<Film className="w-6 h-6" />}
              title={t('library.emptyReels')}
              body={t('home.emptyBody')}
              action={<PrimaryButton onClick={onStartCreate}>{t('nav.create')}</PrimaryButton>}
            />
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 items-start">
              {filteredReels.map((proj) => {
                const isLandscape = proj.aspect_ratio === '16:9';
                const durLabel =
                  proj.length_tier > 90
                    ? formatDurationSeconds(proj.length_tier * 1000)
                    : `${proj.length_tier}s`;
                const isNew = proj.status === 'ready' && Boolean(proj.completed_unseen);
                return (
                  <div
                    key={proj.id}
                    className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden flex flex-col justify-between"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenProject(proj)}
                      className="text-left flex-1"
                    >
                      <div
                        className={`${
                          isLandscape ? 'aspect-video' : 'aspect-[9/14]'
                        } bg-[#1C1917] overflow-hidden relative`}
                      >
                        {proj.thumbnail_url ? (
                          <img
                            src={proj.thumbnail_url}
                            alt={proj.title}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-white/50">
                            <Film className="w-8 h-8" />
                          </div>
                        )}
                        {isNew && (
                          <span className="absolute top-2.5 left-2.5 px-2 py-0.5 rounded-md bg-[#E5540A] text-white text-[11px] font-bold shadow-sm">
                            {t('home.newBadge')}
                          </span>
                        )}
                      </div>
                      <div className="p-3.5 space-y-1">
                        <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {proj.title}
                        </p>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                          {[
                            proj.project_kind === 'talking_avatar'
                              ? t('nav.avatarStudio')
                              : proj.project_kind === 'video'
                                ? t('nav.video')
                                : proj.project_kind === 'ugc'
                                  ? t('nav.ugc')
                                  : '',
                            durLabel,
                            proj.aspect_ratio ?? '9:16',
                            proj.status === 'stopped_partial' ? t('home.stoppedStatus') : proj.status,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                    </button>
                    <div className="px-3.5 pb-3.5 space-y-2">
                      {(proj.status === 'failed' ||
                        (proj.project_kind === 'video' && proj.status === 'stopped_partial')) && (
                        <button
                          type="button"
                          onClick={() => void handleRetryProject(proj)}
                          className="w-full min-h-[38px] rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] text-xs font-semibold flex items-center justify-center gap-1.5"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>
                            {proj.status === 'stopped_partial'
                              ? t('video.retryRemainingBtn')
                              : t('common.retry')}
                          </span>
                        </button>
                      )}

                      {confirmDeleteProjectId === proj.id ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={deletingProjectId === proj.id}
                            onClick={() => void handleDeleteProject(proj)}
                            className="flex-1 min-h-[36px] px-2.5 rounded-xl bg-[#DC2626] text-white text-xs font-semibold hover:bg-[#B91C1C] disabled:opacity-60"
                          >
                            {t('common.confirm')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteProjectId(null)}
                            className="min-h-[36px] px-2.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2]"
                          >
                            {t('common.cancel')}
                          </button>
                        </div>
                      ) : proj.status === 'creating' ? (
                        <button
                          type="button"
                          disabled
                          title={t('library.deleteProjectBlockedCreating')}
                          className="w-full min-h-[36px] px-2.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-medium text-[#6B6560]/60 dark:text-[#B0A8A2]/60 flex items-center justify-center gap-1.5 cursor-not-allowed"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{t('library.deleteProjectBlockedCreating')}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteProjectId(proj.id)}
                          className="w-full min-h-[36px] px-2.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] hover:border-[#DC2626]/35 flex items-center justify-center gap-1.5 transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{t('library.deleteProjectBtn')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'drafts' && (
        <div className="space-y-4">
          <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
            {t('drafts.retentionNote', { days: draftRetentionDays })}
          </p>
          {drafts.length === 0 ? (
            <EmptyState
              icon={<FileEdit className="w-6 h-6" />}
              title={t('library.emptyDrafts')}
              body={t('library.emptyDraftsBody')}
              action={<PrimaryButton onClick={onStartCreate}>{t('nav.create')}</PrimaryButton>}
            />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 items-start">
              {drafts.map((draft) => {
                const totalSteps = getTotalStepsForDraftKind(draft.kind);
                const draftTitle = deriveDraftTitle(draft.kind, draft.payload, draft.title);
                const confirming = confirmDeleteDraftId === draft.id;
                return (
                  <div
                    key={draft.id}
                    className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden flex flex-col justify-between"
                  >
                    <div className="p-4 flex items-start gap-3.5">
                      <div className="w-14 h-16 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden shrink-0 flex items-center justify-center">
                        {draft.thumbnail_url ? (
                          <img
                            src={draft.thumbnail_url}
                            alt={draftTitle}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : draft.kind === 'video' ? (
                          <Video className="w-5 h-5 text-[#E5540A]" />
                        ) : draft.kind === 'avatar' ? (
                          <User className="w-5 h-5 text-[#E5540A]" />
                        ) : draft.kind === 'ugc' ? (
                          <Megaphone className="w-5 h-5 text-[#E5540A]" />
                        ) : (
                          <FileEdit className="w-5 h-5 text-[#E5540A]" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] text-[11px] font-semibold">
                            {getDraftKindLabel(draft.kind)}
                          </span>
                          {totalSteps > 1 && (
                            <span className="text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                              {t('drafts.stepLabel', { step: draft.step, total: totalSteps })}
                            </span>
                          )}
                        </div>
                        <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {draftTitle}
                        </p>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                          {formatRelativeTime(draft.updated_at)}
                        </p>
                      </div>
                    </div>

                    <div className="px-4 pb-4 flex items-center gap-2">
                      {onResumeDraft && (
                        <PrimaryButton
                          onClick={() => onResumeDraft(draft)}
                          className="flex-1 min-h-[38px] py-1.5 text-xs"
                        >
                          {t('library.resumeDraft')}
                        </PrimaryButton>
                      )}
                      {onDeleteDraft &&
                        (confirming ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={deletingDraftId === draft.id}
                              onClick={() => void handleDeleteDraftItem(draft)}
                              className="min-h-[38px] px-3 rounded-xl bg-[#DC2626] text-white text-xs font-semibold hover:bg-[#B91C1C] disabled:opacity-60"
                            >
                              {t('common.confirm')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteDraftId(null)}
                              className="min-h-[38px] px-2.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2]"
                            >
                              {t('common.cancel')}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteDraftId(draft.id)}
                            aria-label={t('common.delete')}
                            className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/15"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'characters' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="w-full sm:w-64">
              <SelectField
                id="char-style-filter"
                value={styleFilter}
                onChange={(e) => setStyleFilter(e.target.value)}
              >
                <option value="all">{t('library.filterAllStyles')}</option>
                {styles.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </SelectField>
            </div>
            <PrimaryButton onClick={openCreateCharacter}>
              <UserPlus className="w-4 h-4" />
              <span>{t('library.createCharacter')}</span>
            </PrimaryButton>
          </div>

          {charNotice && (
            <div className="p-3.5 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#16A34A] dark:text-[#4ADE80] text-sm font-medium flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{charNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setCharNotice(null)}
                className="text-xs font-semibold hover:underline"
              >
                {t('common.close')}
              </button>
            </div>
          )}

          {charError && !charModalOpen && (
            <div className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171] text-sm font-medium">
              {t(charError)}
            </div>
          )}

          {filteredCharacters.length === 0 ? (
            <EmptyState
              icon={<Users className="w-6 h-6" />}
              title={t('library.tabCharacters')}
              body={t('library.emptyCharacters')}
              action={
                <PrimaryButton onClick={openCreateCharacter}>
                  <UserPlus className="w-4 h-4" />
                  <span>{t('library.createCharacter')}</span>
                </PrimaryButton>
              }
            />
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
              {filteredCharacters.map((c) => {
                const stName = styleMap.get(c.style_id)?.name ?? '';
                const confirming = confirmDeleteId === c.id;
                return (
                  <div
                    key={c.id}
                    className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden flex flex-col justify-between"
                  >
                    <button
                      type="button"
                      onClick={() => openCharacterModal(c)}
                      className="text-left flex-1 group"
                    >
                      <div className="aspect-[3/4] bg-[#FAFAF9] dark:bg-[#1F1B18] overflow-hidden">
                        <img
                          src={c.master_asset_url}
                          alt={c.name}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        />
                      </div>
                      <div className="p-3.5 space-y-1">
                        <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {c.name}
                        </p>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                          {[
                            stName,
                            c.mood,
                            c.is_preset
                              ? t('library.characterPresetLabel')
                              : t('library.characterCustomLabel'),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                    </button>

                    <div className="px-3.5 pb-3.5 flex items-center justify-between gap-2">
                      {c.is_preset ? (
                        <button
                          type="button"
                          onClick={() => openCharacterModal(c)}
                          className="w-full min-h-[36px] px-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] inline-flex items-center justify-center gap-1.5"
                        >
                          <Copy className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C]" />
                          <span>{t('library.customizePreset')}</span>
                        </button>
                      ) : confirming ? (
                        <div className="w-full flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleDeleteCharacter(c.id)}
                            disabled={charDeletingId === c.id}
                            className="flex-1 min-h-[36px] px-2.5 rounded-xl bg-[#DC2626] text-white text-xs font-semibold hover:bg-[#B91C1C] disabled:opacity-60"
                          >
                            {t('common.confirm')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="min-h-[36px] px-2.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2]"
                          >
                            {t('common.cancel')}
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => openCharacterModal(c)}
                            className="flex-1 min-h-[36px] px-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] inline-flex items-center justify-center gap-1.5"
                          >
                            <Pencil className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C]" />
                            <span>{t('library.editCharacter')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(c.id)}
                            className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/15"
                            aria-label={t('common.delete')}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'uploads' && (
        <div className="space-y-4">
          <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="space-y-2.5">
              <label className="flex items-start gap-2.5 text-sm text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer">
                <input
                  type="checkbox"
                  checked={rightsChecked}
                  onChange={(e) => setRightsChecked(e.target.checked)}
                  className="mt-1 accent-[#E5540A]"
                />
                <span>{t('wizard.rightsCheckbox')}</span>
              </label>

              <label className="flex items-start gap-2.5 text-xs text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724]">
                <input
                  type="checkbox"
                  checked={trainingConsent}
                  onChange={(e) => setTrainingConsent(e.target.checked)}
                  className="mt-0.5 accent-[#E5540A]"
                />
                <span className="leading-snug">{t('uploads.trainingConsentLabel')}</span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <MediaUploader
                kind="audio"
                rightsConfirmed={rightsChecked}
                trainingConsent={trainingConsent}
                label={t('wizard.uploadMusic')}
                onUploaded={() => {
                  void loadUploads();
                }}
              />
              <MediaUploader
                kind="image"
                rightsConfirmed={rightsChecked}
                trainingConsent={trainingConsent}
                label={t('wizard.uploadImage')}
                onUploaded={() => {
                  void loadUploads();
                }}
              />
            </div>
          </div>

          {uploads.length === 0 ? (
            <EmptyState
              icon={<FolderUp className="w-6 h-6" />}
              title={t('library.tabUploads')}
              body={t('library.emptyUploads')}
            />
          ) : (
            <div className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724] rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
              {uploads.map((u) => (
                <div
                  key={u.id}
                  className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {u.kind === 'image' && u.url && (
                      <img
                        src={u.url}
                        alt={u.filename}
                        referrerPolicy="no-referrer"
                        className="w-12 h-12 rounded-lg object-cover shrink-0 bg-[#EAE7E3] dark:bg-[#2D2724]"
                      />
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">{u.filename}</p>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                        {u.kind} · {Math.round(u.size / 1024)} KB
                        {u.duration_s ? ` · ${u.duration_s}s` : ''}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    {(u.kind === 'audio' || u.kind === 'voice') && u.url && (
                      <audio controls src={u.url} className="h-8 max-w-[200px]" />
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDeleteUpload(u.id)}
                      className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/15"
                      aria-label={t('common.delete')}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Confirm overwrite modal when retrying a ready project */}
      <ModalSheet
        open={confirmOverwriteProjectId !== null}
        onClose={() => setConfirmOverwriteProjectId(null)}
        title={t('reel.retryReadyWarning')}
      >
        <div className="space-y-4">
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.retryConfirmOverwrite')}</p>
          <div className="flex gap-3">
            <SecondaryButton
              onClick={() => setConfirmOverwriteProjectId(null)}
              className="flex-1"
            >
              {t('common.cancel')}
            </SecondaryButton>
            <PrimaryButton
              onClick={() => {
                if (!confirmOverwriteProjectId) return;
                const found = projects.find((p) => p.id === confirmOverwriteProjectId);
                void handleRetryProject(
                  found ?? ({ id: confirmOverwriteProjectId, project_kind: 'reel' } as ProjectItem),
                  true,
                );
              }}
              className="flex-1"
            >
              {t('common.confirm')}
            </PrimaryButton>
          </div>
        </div>
      </ModalSheet>

      <ModalSheet
        open={charModalOpen}
        onClose={() => setCharModalOpen(false)}
        title={
          charModalMode === 'edit'
            ? t('library.editCharacter')
            : charModalMode === 'view_preset'
            ? t('library.viewCharacter')
            : t('library.createCharacter')
        }
      >
        <form onSubmit={(e) => void handleSubmitCharacter(e)} className="space-y-3.5">
          {editingChar && (
            <div className="flex items-center gap-3.5 p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
              <img
                src={editingChar.master_asset_url}
                alt={editingChar.name}
                referrerPolicy="no-referrer"
                className="w-14 h-18 rounded-lg object-cover shrink-0 bg-[#EAE7E3] dark:bg-[#2D2724]"
              />
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                {editingChar.description_card}
              </p>
            </div>
          )}

          {charError && (
            <div className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171] text-xs font-medium">
              {t(charError)}
            </div>
          )}

          <TextInput
            id="lib-char-name"
            label={t('wizard.characterName')}
            value={charName}
            onChange={(e) => setCharName(e.target.value)}
            required
          />
          <SelectField
            id="lib-char-style"
            label={t('wizard.lookHeading')}
            value={charStyle}
            onChange={(e) => setCharStyle(e.target.value)}
          >
            {styles.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </SelectField>
          <div className="grid grid-cols-2 gap-3">
            <TextInput
              id="lib-char-age"
              label={t('wizard.characterAge')}
              value={charAge}
              onChange={(e) => setCharAge(e.target.value)}
              required
            />
            <TextInput
              id="lib-char-gender"
              label={t('wizard.characterGender')}
              value={charGender}
              onChange={(e) => setCharGender(e.target.value)}
              required
            />
          </div>
          <TextInput
            id="lib-char-hair"
            label={t('wizard.characterHair')}
            value={charHair}
            onChange={(e) => setCharHair(e.target.value)}
            required
          />
          <TextInput
            id="lib-char-outfit"
            label={t('wizard.characterOutfit')}
            value={charOutfit}
            onChange={(e) => setCharOutfit(e.target.value)}
            required
          />
          <TextInput
            id="lib-char-mood"
            label={t('wizard.characterMood')}
            value={charMood}
            onChange={(e) => setCharMood(e.target.value)}
            required
          />
          <TextInput
            id="lib-char-sig"
            label={t('wizard.characterSignature')}
            value={charSig}
            onChange={(e) => setCharSig(e.target.value)}
            required
          />

          <div className="flex gap-2.5 pt-1">
            {charModalMode === 'edit' && editingChar && !editingChar.is_preset && (
              <SecondaryButton
                type="button"
                disabled={charSaving || charDeletingId === editingChar.id}
                onClick={() => void handleDeleteCharacter(editingChar.id)}
                className="text-[#DC2626] dark:text-[#F87171] border-[#DC2626]/30 hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/15"
              >
                <Trash2 className="w-4 h-4" />
                <span>{t('common.delete')}</span>
              </SecondaryButton>
            )}
            <PrimaryButton type="submit" loading={charSaving} className="flex-1">
              {charSaving
                ? t('library.savingChanges')
                : charModalMode === 'edit'
                ? t('library.updateCharacter')
                : charModalMode === 'view_preset'
                ? t('library.customizePreset')
                : t('wizard.characterSave')}
            </PrimaryButton>
          </div>
        </form>
      </ModalSheet>
    </div>
  );
};
