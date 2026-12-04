import React from 'react';
import {
  ArrowRight,
  AudioLines,
  CheckCheck,
  FileEdit,
  Film,
  Loader2,
  Megaphone,
  PauseCircle,
  Phone,
  Plus,
  Sparkles,
  Trash2,
  User,
  Video,
} from 'lucide-react';
import { t } from '../lib/i18n.ts';
import { formatDurationSeconds } from '../shared/credits.ts';
import {
  DEFAULT_LIPSYNC_MAX_CLIP_SECONDS,
  LIPSYNC_MODELS,
} from '../shared/lipsyncModels.ts';
import { deriveDraftTitle, getTotalStepsForDraftKind } from '../shared/drafts.ts';
import type {
  CharacterItem,
  CreationDraft,
  CreditBalance,
  LipSyncCatalogConfig,
  Niche,
  ProjectItem,
  UgcPublicCatalog,
  UserProfile,
  VideoPublicCatalog,
  WizardDraft,
} from '../shared/types.ts';
import { EmptyState, PrimaryButton, SecondaryButton } from './ui/Primitives.tsx';
import { StyleCoverPreview } from './ui/StyleCoverPreview.tsx';

export const HomeView: React.FC<{
  user: UserProfile;
  balance: CreditBalance;
  niches: Niche[];
  projects: ProjectItem[];
  characters?: CharacterItem[];
  lipsyncConfig?: LipSyncCatalogConfig;
  videoCatalog?: VideoPublicCatalog;
  ugcCatalog?: UgcPublicCatalog;
  ugcAccessible?: boolean;
  activeDrafts?: CreationDraft[];
  wizardDraft?: WizardDraft | null;
  onResumeDraft?: (draft: CreationDraft) => void;
  onDiscardDraft?: (draft: CreationDraft) => void;
  onMarkAllSeen?: () => void;
  onStartCreate: (nicheId?: string) => void;
  onStartTalkingReel?: () => void;
  onOpenAvatarStudio?: () => void;
  onOpenVideoStudio?: () => void;
  onOpenUgcStudio?: () => void;
  onOpenProject: (project: ProjectItem) => void;
  onGoCredits: () => void;
  onGoLibrary: () => void;
  onVerifyPhone: () => void;
}> = ({
  user,
  balance,
  niches,
  projects,
  characters = [],
  lipsyncConfig,
  videoCatalog,
  ugcCatalog,
  ugcAccessible = false,
  activeDrafts = [],
  wizardDraft = null,
  onResumeDraft,
  onDiscardDraft,
  onMarkAllSeen,
  onStartCreate,
  onStartTalkingReel,
  onOpenAvatarStudio,
  onOpenVideoStudio,
  onOpenUgcStudio,
  onOpenProject,
  onGoCredits,
  onGoLibrary,
  onVerifyPhone,
}) => {
  const recent = projects.slice(0, 4);
  const inProgressProjects = projects.filter((p) => p.status === 'creating');
  const stoppedPartialProjects = projects.filter((p) => p.status === 'stopped_partial');
  const unseenCompletedProjects = projects.filter(
    (p) => p.status === 'ready' && Boolean(p.completed_unseen),
  );
  const showContinueSection =
    inProgressProjects.length > 0 ||
    stoppedPartialProjects.length > 0 ||
    unseenCompletedProjects.length > 0;

  const lipsyncModels = lipsyncConfig?.models?.length
    ? lipsyncConfig.models
    : LIPSYNC_MODELS.map((m) => ({ ...m, credits_per_sec: m.defaultCreditsPerSec }));
  const minLipSyncCreditsPerSec = Math.min(...lipsyncModels.map((m) => m.credits_per_sec));
  const lipSyncCapSec = lipsyncConfig?.max_clip_seconds ?? DEFAULT_LIPSYNC_MAX_CLIP_SECONDS;
  const featuredCharacters = characters.slice(0, 3);

  const topDraft: CreationDraft | null =
    activeDrafts[0] ??
    (wizardDraft
      ? {
          id: wizardDraft.id,
          user_id: wizardDraft.user_id,
          kind: 'reel',
          step: wizardDraft.step || 1,
          payload: (wizardDraft.payload ?? {}) as Record<string, unknown>,
          title: deriveDraftTitle('reel', (wizardDraft.payload ?? {}) as Record<string, unknown>),
          thumbnail_url: null,
          status: 'active',
          created_at: wizardDraft.updated_at,
          updated_at: wizardDraft.updated_at,
        }
      : null);

  const draftKindLabel = topDraft
    ? topDraft.kind === 'video'
      ? t('drafts.kindVideo')
      : topDraft.kind === 'avatar'
        ? t('drafts.kindAvatar')
        : topDraft.kind === 'ugc'
          ? t('drafts.kindUgc')
          : t('drafts.kindReel')
    : '';
  const draftTotalSteps = topDraft ? getTotalStepsForDraftKind(topDraft.kind) : 1;
  const draftLabel = topDraft
    ? deriveDraftTitle(topDraft.kind, topDraft.payload, topDraft.title)
    : t('home.draftUntitled');

  return (
    <div className="space-y-8">
      {/* Banners */}
      {!user.phone_verified && (
        <div className="p-4 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-white dark:bg-[#171412] text-[#E5540A] dark:text-[#FF8C4C] flex items-center justify-center shrink-0">
              <Phone className="w-4 h-4" />
            </div>
            <p className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">{t('home.verifyPhoneBanner')}</p>
          </div>
          <PrimaryButton onClick={onVerifyPhone}>{t('home.verifyPhoneAction')}</PrimaryButton>
        </div>
      )}

      {balance.renewal_due_soon && balance.active_plan_name && (
        <div className="p-4 rounded-2xl bg-white dark:bg-[#171412] border border-[#FFB27A] dark:border-[#8A3D19] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
            {t('home.renewalBanner', { plan: balance.active_plan_name })}
          </p>
          <SecondaryButton onClick={onGoCredits}>{t('home.renewNow')}</SecondaryButton>
        </div>
      )}

      {/* Continue where you left off: background jobs & newly completed projects */}
      {showContinueSection && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#FFB27A] dark:border-[#8A3D19] space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('home.continueTitle')}
              </h2>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">{t('home.continueSubtitle')}</p>
            </div>
            {unseenCompletedProjects.length > 0 && onMarkAllSeen && (
              <button
                type="button"
                onClick={onMarkAllSeen}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                <span>{t('home.markAllSeen')}</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {inProgressProjects.map((proj) => {
              const pct = proj.job?.progress ?? proj.job?.progress_pct ?? 8;
              const stepKey = proj.job?.message_key ?? 'pipeline.step_validate';
              const eta =
                proj.job?.eta_seconds && proj.job.eta_seconds > 0
                  ? t('pipeline.etaRemaining', {
                      time: formatDurationSeconds(proj.job.eta_seconds * 1000),
                    })
                  : null;
              return (
                <button
                  key={proj.id}
                  type="button"
                  onClick={() => onOpenProject(proj)}
                  className="text-left p-4 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC]/50 dark:hover:bg-[#2A1810]/60 transition-all space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] text-[11px] font-semibold">
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>{t('home.inProgressStatus')}</span>
                        </span>
                        <span className="text-xs font-mono font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                          {pct}%
                        </span>
                      </div>
                      <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate mt-1.5">
                        {proj.title}
                      </p>
                    </div>
                    <span className="text-xs font-semibold text-[#E5540A] dark:text-[#FF8C4C] shrink-0">
                      {t('home.viewProgress')}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden">
                    <div
                      className="h-full bg-[#FF6A1A] transition-all duration-500"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    <span className="truncate">{t(stepKey)}</span>
                    {eta && <span className="font-mono tabular-nums shrink-0">{eta}</span>}
                  </div>
                </button>
              );
            })}

            {stoppedPartialProjects.map((proj) => {
              const durLabel =
                proj.length_tier > 90
                  ? formatDurationSeconds(proj.length_tier * 1000)
                  : `${proj.length_tier}s`;
              return (
                <button
                  key={proj.id}
                  type="button"
                  onClick={() => onOpenProject(proj)}
                  className="text-left p-4 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] transition-all flex items-center gap-3.5"
                >
                  <div className="w-12 h-16 rounded-lg overflow-hidden bg-[#1C1917] shrink-0 flex items-center justify-center">
                    {proj.thumbnail_url ? (
                      <img
                        src={proj.thumbnail_url}
                        alt={proj.title}
                        width={96}
                        height={128}
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <PauseCircle className="w-5 h-5 text-white/60" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0 space-y-1">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#EAE7E3] dark:bg-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] text-[11px] font-semibold">
                      <PauseCircle className="w-3 h-3" />
                      <span>{t('home.stoppedStatus')}</span>
                    </span>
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
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                  <span className="text-xs font-semibold text-[#E5540A] dark:text-[#FF8C4C] shrink-0 inline-flex items-center gap-1">
                    <span>{t('home.openToView')}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </span>
                </button>
              );
            })}

            {unseenCompletedProjects.map((proj) => {
              const durLabel =
                proj.length_tier > 90
                  ? formatDurationSeconds(proj.length_tier * 1000)
                  : `${proj.length_tier}s`;
              return (
                <button
                  key={proj.id}
                  type="button"
                  onClick={() => onOpenProject(proj)}
                  className="text-left p-4 rounded-xl border border-[#16A34A]/35 bg-[#16A34A]/5 dark:bg-[#16A34A]/10 hover:border-[#E5540A] transition-all flex items-center gap-3.5"
                >
                  <div className="w-12 h-16 rounded-lg overflow-hidden bg-[#1C1917] shrink-0 flex items-center justify-center">
                    {proj.thumbnail_url ? (
                      <img
                        src={proj.thumbnail_url}
                        alt={proj.title}
                        width={96}
                        height={128}
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <Film className="w-5 h-5 text-white/60" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#E5540A] text-white text-[11px] font-bold">
                        <Sparkles className="w-3 h-3" />
                        <span>{t('home.newBadge')}</span>
                      </span>
                      <span className="text-[11px] font-medium text-[#15803D] dark:text-[#4ADE80]">
                        {t('home.completedReadyBadge')}
                      </span>
                    </div>
                    <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                      {proj.title}
                    </p>
                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                      {durLabel} · {proj.aspect_ratio ?? '9:16'}
                    </p>
                  </div>
                  <span className="text-xs font-semibold text-[#E5540A] dark:text-[#FF8C4C] shrink-0 inline-flex items-center gap-1">
                    <span>{t('home.openToView')}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Continue saved draft */}
      {topDraft && onResumeDraft && (
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#FFB27A] dark:border-[#8A3D19] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#E5540A] dark:text-[#FF8C4C] flex items-center justify-center shrink-0">
              <FileEdit className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] text-[11px] font-semibold">
                  {draftKindLabel}
                </span>
                <p className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('home.draftHeading')}
                  {draftTotalSteps > 1
                    ? ` · ${t('drafts.stepLabel', { step: topDraft.step, total: draftTotalSteps })}`
                    : ''}
                </p>
              </div>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate mt-0.5">{draftLabel}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <PrimaryButton onClick={() => onResumeDraft(topDraft)}>
              {t('home.draftResume')}
            </PrimaryButton>
            {onDiscardDraft && (
              <SecondaryButton onClick={() => onDiscardDraft(topDraft)} aria-label={t('home.draftDiscard')}>
                <Trash2 className="w-4 h-4" />
                <span>{t('common.discard')}</span>
              </SecondaryButton>
            )}
          </div>
        </div>
      )}

      {/* Top Grid: Balance + Quick Create */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-4 p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-col justify-between space-y-5">
          <div>
            <p className="text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2]">{t('home.balanceLabel')}</p>
            <p className="mt-2 font-display text-4xl font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
              {balance.total.toLocaleString('en-US')}
            </p>
            <p className="mt-1 text-xs text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
              {t('billing.planCredits')}: {balance.plan_credits} · {t('billing.topupCredits')}:{' '}
              {balance.topup_credits + balance.free_credits}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <PrimaryButton onClick={() => onStartCreate()} className="flex-1">
              <Plus className="w-4 h-4" />
              <span>{t('nav.create')}</span>
            </PrimaryButton>
            <SecondaryButton onClick={onGoCredits}>{t('home.buyCredits')}</SecondaryButton>
          </div>
        </div>

        <div className="lg:col-span-8 p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('home.quickCreateTitle')}
            </h2>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('home.quickCreateSubtitle')}</p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {niches.slice(0, 4).map((niche) => (
              <button
                key={niche.id}
                type="button"
                onClick={() => onStartCreate(niche.id)}
                className="p-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] text-left transition-all flex items-center justify-between gap-3 min-h-[68px]"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-11 rounded-lg overflow-hidden shrink-0 border border-[#EAE7E3] dark:border-[#2D2724]">
                    <StyleCoverPreview
                      coverUrl={niche.cover_thumb_url || niche.cover_asset_url}
                      placeholder={niche.cover_placeholder}
                      name={niche.name}
                      slug={niche.slug}
                      compact
                      fetchPriority="low"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                      {niche.name}
                    </p>
                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate mt-0.5">{niche.description}</p>
                  </div>
                </div>
                <ArrowRight className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C] shrink-0" />
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* UGC Product Ads Spotlight (enabled by default; admins keep preview access if toggled off) */}
      {ugcAccessible && onOpenUgcStudio && (
        <section className="p-5 sm:p-6 rounded-2xl border border-[#FFB27A] dark:border-[#8A3D19] bg-gradient-to-r from-[#FFF4EC] via-white to-white dark:from-[#2A1810] dark:via-[#171412] dark:to-[#171412] flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-2 min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Megaphone className="w-4 h-4 text-[#E5540A] shrink-0" />
              <h2 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('home.ugcCardTitle')}
              </h2>
              {ugcCatalog && !ugcCatalog.enabled && (
                <span className="text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                  · {t('home.ugcAdminPreview')}
                </span>
              )}
            </div>
            <p className="text-sm text-[#44403C] dark:text-[#D6CFC9] max-w-2xl leading-relaxed">
              {t('home.ugcCardDesc')}
            </p>
            <p className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
              {t('home.ugcCardMeta', {
                credits: ugcCatalog?.plan_credits ?? 30,
              })}
            </p>
          </div>
          <PrimaryButton onClick={onOpenUgcStudio} className="min-h-[44px] shrink-0">
            <Megaphone className="w-4 h-4" />
            <span>{t('home.ugcCardCta')}</span>
            <ArrowRight className="w-4 h-4" />
          </PrimaryButton>
        </section>
      )}

      {/* Prominent AI Video Spotlight */}
      {videoCatalog?.enabled && onOpenVideoStudio && (
        <section className="p-5 sm:p-6 rounded-2xl border border-[#FFB27A] dark:border-[#8A3D19] bg-gradient-to-r from-[#FFF4EC] via-white to-white dark:from-[#2A1810] dark:via-[#171412] dark:to-[#171412] flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-2 min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#E5540A] text-white text-[11px] font-bold tracking-wide uppercase">
                <Video className="w-3 h-3" />
                <span>{t('home.videoCardBadge')}</span>
              </span>
              <h2 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('home.videoCardTitle')}
              </h2>
              {videoCatalog.allowance_remaining.free_clip_available && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80] text-[11px] font-semibold">
                  {t('home.videoCardFreeReady', { sec: videoCatalog.free_limits.clip_seconds })}
                </span>
              )}
            </div>
            <p className="text-sm text-[#44403C] dark:text-[#D6CFC9] max-w-2xl leading-relaxed">
              {t('home.videoCardDesc')}
            </p>
            <p className="text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] tabular-nums">
              {t('home.videoCardMeta', {
                credits: Math.min(...videoCatalog.tiers.map((tier) => tier.credits_per_sec)),
                max: videoCatalog.max_duration_seconds,
              })}
            </p>
          </div>
          <PrimaryButton onClick={onOpenVideoStudio} className="min-h-[44px] shrink-0">
            <Video className="w-4 h-4" />
            <span>{t('home.videoCardCta')}</span>
            <ArrowRight className="w-4 h-4" />
          </PrimaryButton>
        </section>
      )}

      {/* New Feature Spotlight: Talking Character (Lip Sync) */}
      <section className="p-5 sm:p-6 rounded-2xl border border-[#FFB27A] dark:border-[#8A3D19] bg-gradient-to-br from-white via-white to-[#FFF4EC]/80 dark:from-[#171412] dark:via-[#171412] dark:to-[#2A1810]/90 flex flex-col lg:flex-row lg:items-center justify-between gap-5">
        <div className="space-y-2.5 min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#E5540A] text-white text-[11px] font-bold tracking-wide uppercase">
              <Sparkles className="w-3 h-3" />
              <span>{t('home.newBadge')}</span>
            </span>
            <h2 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('home.lipsyncFeatureTitle')}
            </h2>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
              <AudioLines className="w-3 h-3 text-[#E5540A] dark:text-[#FF8C4C]" />
              <span>{t('home.lipsyncFeatureLearnTag')}</span>
            </span>
          </div>

          <p className="text-sm text-[#44403C] dark:text-[#D6CFC9] max-w-2xl leading-relaxed">
            {t('home.lipsyncFeatureDesc')}
          </p>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#6B6560] dark:text-[#B0A8A2]">
            <span className="font-semibold text-[#B8420A] dark:text-[#FF8C4C] tabular-nums">
              {t('home.lipsyncFeatureRate', {
                credits: minLipSyncCreditsPerSec,
                cap: lipSyncCapSec,
              })}
            </span>
            <span className="text-[#D6D3D1] dark:text-[#57534E]">•</span>
            <span>
              <span className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">{t('home.lipsyncFeatureModelsLabel')}</span>{' '}
              {lipsyncModels.map((m) => m.shortLabel).join(' · ')}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap sm:flex-nowrap items-center gap-4 shrink-0">
          {featuredCharacters.length > 0 && (
            <div className="flex items-center -space-x-2.5">
              {featuredCharacters.map((char) => (
                <div
                  key={char.id}
                  title={char.name}
                  className="w-10 h-10 rounded-full overflow-hidden border-2 border-white dark:border-[#171412] bg-[#FAFAF9] dark:bg-[#1F1B18] shadow-sm flex items-center justify-center shrink-0"
                >
                  {char.master_asset_url ? (
                    <img
                      src={char.master_asset_url}
                      alt={char.name}
                      width={40}
                      height={40}
                      loading="lazy"
                      decoding="async"
                      fetchPriority="low"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <User className="w-4 h-4 text-[#78716C] dark:text-[#B0A8A2]" />
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 w-full sm:w-auto">
            <PrimaryButton
              onClick={onOpenAvatarStudio ?? onStartTalkingReel ?? (() => onStartCreate())}
              className="min-h-[44px]"
            >
              <AudioLines className="w-4 h-4" />
              <span>{t('home.lipsyncFeatureCta')}</span>
              <ArrowRight className="w-4 h-4" />
            </PrimaryButton>
            {onStartTalkingReel && (
              <SecondaryButton onClick={onStartTalkingReel} className="min-h-[44px]">
                <span>{t('home.lipsyncFeatureMultiSceneCta')}</span>
              </SecondaryButton>
            )}
          </div>
        </div>
      </section>

      {/* Recent Reels */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
            {t('home.recentReelsTitle')}
          </h2>
          {projects.length > 0 && (
            <button
              type="button"
              onClick={onGoLibrary}
              className="text-sm font-semibold text-[#B8420A] dark:text-[#FF8C4C] hover:underline min-h-[44px]"
            >
              {t('home.viewAll')}
            </button>
          )}
        </div>

        {recent.length === 0 ? (
          <EmptyState
            icon={<Film className="w-6 h-6" />}
            title={t('home.emptyTitle')}
            body={t('home.emptyBody')}
            action={
              <PrimaryButton onClick={() => onStartCreate()}>
                {t('home.emptyAction')}
              </PrimaryButton>
            }
          />
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 items-start">
            {recent.map((proj) => {
              const isLandscape = proj.aspect_ratio === '16:9';
              const durLabel =
                proj.length_tier > 90
                  ? formatDurationSeconds(proj.length_tier * 1000)
                  : `${proj.length_tier}s`;
              const isNew = proj.status === 'ready' && Boolean(proj.completed_unseen);
              return (
                  <button
                    key={proj.id}
                    type="button"
                    onClick={() => onOpenProject(proj)}
                    className="group text-left rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden hover:border-[#FFB27A] dark:hover:border-[#8A3D19] transition-all"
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
                          width={isLandscape ? 320 : 270}
                          height={isLandscape ? 180 : 420}
                          loading="lazy"
                          decoding="async"
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-white/60">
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
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
