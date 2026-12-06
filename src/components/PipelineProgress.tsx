import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  BellRing,
  CheckCircle2,
  Image as ImageIcon,
  Loader2,
  PauseCircle,
  Play,
  Square,
  Video,
  Volume2,
} from 'lucide-react';
import { ApiError, apiFetch, getAuthToken } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import {
  enablePushNotifications,
  getBrowserNotificationPermission,
  isWebNotificationSupported,
  type BrowserNotificationPermission,
} from '../lib/notifications.ts';
import { formatDurationSeconds } from '../shared/credits.ts';
import type {
  ProjectItem,
  StudioActionPayload,
  UpgradeReason,
  VideoProjectDetail,
} from '../shared/types.ts';
import { UpgradePromptModal } from './UpgradePromptModal.tsx';
import { ModalSheet, PrimaryButton, SecondaryButton } from './ui/Primitives.tsx';

const PIPELINE_STEPS = [
  'validate',
  'moderate',
  'hooks',
  'script',
  'editor',
  'scenes',
  'visuals',
  'voice',
  'lipsync',
  'timeline',
  'render',
  'finish',
];

interface SseJobPayload {
  jobId: string;
  projectId: string;
  type: 'generate_reel' | 'render_video';
  status: 'queued' | 'running' | 'stopping' | 'stopped' | 'completed' | 'failed';
  step: string;
  messageKey: string;
  progress: number;
  errorKey: string | null;
  completedUnits?: number;
  totalUnits?: number;
  finishedScenes?: number;
  totalScenes?: number;
  etaSeconds?: number | null;
  projectStatus?: string;
  sceneId?: string;
  sceneIdx?: number;
  mediaKind?: 'image' | 'voice';
  sceneStatus?: string;
  voiceStatus?: string;
  updatedAt: string;
}

const getPendingStopKey = (projectId: string) => `reely_pending_stop_${projectId}`;

export const PipelineProgress: React.FC<{
  projectId: string;
  onFinished: (project: ProjectItem) => void;
  onOpenProject?: (project: ProjectItem) => void;
  onResumed?: () => void;
  onLeaveToLibrary: () => void;
  onRequestUpgrade?: (payload: StudioActionPayload, reason: UpgradeReason) => Promise<void> | void;
}> = ({
  projectId,
  onFinished,
  onOpenProject,
  onResumed,
  onLeaveToLibrary,
  onRequestUpgrade,
}) => {
  const [project, setProject] = useState<ProjectItem | null>(null);
  const [videoDetail, setVideoDetail] = useState<VideoProjectDetail | null>(null);
  const [streamVersion, setStreamVersion] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [retryErrorKey, setRetryErrorKey] = useState<string | null>(null);
  const [retryErrorCustom, setRetryErrorCustom] = useState<string | null>(null);
  const [pollError, setPollError] = useState(false);
  const [notifPerm, setNotifPerm] = useState<BrowserNotificationPermission>(() =>
    getBrowserNotificationPermission(),
  );
  const [enablingNotif, setEnablingNotif] = useState(false);

  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [stoppingRequest, setStoppingRequest] = useState(false);
  const [stopOfflineQueued, setStopOfflineQueued] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [alreadyCompletedNotice, setAlreadyCompletedNotice] = useState(false);
  const [stoppedSceneSummary, setStoppedSceneSummary] = useState<{
    completed: number;
    total: number;
  } | null>(null);

  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [confirmExtraCost, setConfirmExtraCost] = useState<number | null>(null);
  const [upgradePrompt, setUpgradePrompt] = useState<{
    open: boolean;
    needed: number;
    available: number;
  } | null>(null);
  const [upgradeBusy, setUpgradeBusy] = useState(false);

  const pollFailuresRef = useRef(0);
  const finishedNotifiedRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const lastPollAtRef = useRef(0);

  const clearPendingStop = useCallback(() => {
    try {
      localStorage.removeItem(getPendingStopKey(projectId));
    } catch {
      // ignore storage errors
    }
    setStopOfflineQueued(false);
  }, [projectId]);

  const isVideoProject = project?.project_kind === 'video' || Boolean(videoDetail);

  const sendStopRequest = useCallback(async () => {
    setStopError(null);
    setStoppingRequest(true);
    try {
      let useVideoEndpoint = project?.project_kind === 'video' || Boolean(videoDetail);
      if (!project) {
        const probe = await apiFetch<ProjectItem>(`/api/projects/${projectId}`).catch(() => null);
        if (probe?.project_kind === 'video') {
          useVideoEndpoint = true;
        }
      }

      const stopUrl = useVideoEndpoint
        ? `/api/videos/${projectId}/stop`
        : `/api/projects/${projectId}/generation/stop`;

      const res = await apiFetch<{
        ok: boolean;
        status: 'stopping' | 'stopped' | 'already_completed' | 'failed';
        alreadyCompleted?: boolean;
        projectStatus?: string;
        completedScenes?: number;
        totalScenes?: number;
        completedClips?: number;
        totalClips?: number;
      }>(stopUrl, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      clearPendingStop();
      setStopConfirmOpen(false);

      if (res.alreadyCompleted || res.status === 'already_completed') {
        setAlreadyCompletedNotice(true);
        const latest = await apiFetch<ProjectItem>(`/api/projects/${projectId}`).catch(() => null);
        if (latest) {
          setProject(latest);
          if (latest.project_kind === 'video') {
            const vd = await apiFetch<VideoProjectDetail>(`/api/videos/${projectId}`).catch(() => null);
            if (vd) setVideoDetail(vd);
          }
          if (latest.status === 'ready' && !finishedNotifiedRef.current) {
            finishedNotifiedRef.current = true;
            window.setTimeout(() => onFinished(latest), 700);
          }
        }
        return;
      }

      const completedCount = res.completedScenes ?? res.completedClips;
      const totalCount = res.totalScenes ?? res.totalClips;
      if (typeof completedCount === 'number' && typeof totalCount === 'number') {
        setStoppedSceneSummary({
          completed: completedCount,
          total: totalCount,
        });
      }

      const latest = await apiFetch<ProjectItem>(`/api/projects/${projectId}`).catch(() => null);
      if (latest) {
        setProject(latest);
        if (latest.project_kind === 'video') {
          const vd = await apiFetch<VideoProjectDetail>(`/api/videos/${projectId}`).catch(() => null);
          if (vd) setVideoDetail(vd);
        }
      } else {
        setProject((curr) =>
          curr
            ? {
                ...curr,
                status: res.status === 'stopped' ? 'stopped_partial' : curr.status,
                job: curr.job
                  ? {
                      ...curr.job,
                      status: res.status === 'stopped' ? 'stopped' : 'stopping',
                      current_step: res.status === 'stopped' ? 'stopped' : 'stopping',
                      message_key:
                        res.status === 'stopped' ? 'pipeline.step_stopped' : 'pipeline.step_stopping',
                    }
                  : curr.job,
              }
            : curr,
        );
      }
    } catch (err) {
      const isNetworkFailure =
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        (err instanceof ApiError && (err.status === 0 || err.status >= 502));
      if (isNetworkFailure) {
        try {
          localStorage.setItem(
            getPendingStopKey(projectId),
            JSON.stringify({ projectId, requestedAt: Date.now() }),
          );
        } catch {
          // ignore
        }
        setStopOfflineQueued(true);
        setStopError(null);
      } else {
        setStopError(err instanceof ApiError ? t(err.errorKey) : t('pipeline.stopFailedRetry'));
      }
    } finally {
      setStoppingRequest(false);
    }
  }, [clearPendingStop, onFinished, project, projectId, videoDetail]);

  useEffect(() => {
    try {
      const pending = localStorage.getItem(getPendingStopKey(projectId));
      if (pending) {
        setStopOfflineQueued(true);
        if (typeof navigator === 'undefined' || navigator.onLine) {
          void sendStopRequest();
        }
      }
    } catch {
      // ignore
    }

    const handleOnline = () => {
      try {
        if (localStorage.getItem(getPendingStopKey(projectId))) {
          void sendStopRequest();
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [projectId, sendStopRequest]);

  useEffect(() => {
    let active = true;
    pollFailuresRef.current = 0;
    finishedNotifiedRef.current = false;
    const abortController = new AbortController();

    const poll = async (force = false) => {
      const now = Date.now();
      if (!force && (pollInFlightRef.current || now - lastPollAtRef.current < 450)) {
        return;
      }
      pollInFlightRef.current = true;
      lastPollAtRef.current = now;
      try {
        const data = await apiFetch<ProjectItem>(`/api/projects/${projectId}`);
        if (!active) return;
        pollFailuresRef.current = 0;
        setPollError(false);
        setProject(data);
        if (data.project_kind === 'video') {
          const vDetail = await apiFetch<VideoProjectDetail>(`/api/videos/${projectId}`).catch(
            () => null,
          );
          if (vDetail && active) {
            setVideoDetail(vDetail);
          }
        }
        if (data.status === 'ready' && !finishedNotifiedRef.current) {
          clearPendingStop();
          finishedNotifiedRef.current = true;
          onFinished(data);
        } else if (data.status === 'stopped_partial' || data.job?.status === 'stopped') {
          clearPendingStop();
          setStopConfirmOpen(false);
        }
      } catch (err) {
        if (!active) return;
        pollFailuresRef.current += 1;
        console.warn('[PipelineProgress] poll error:', err);
        if (pollFailuresRef.current >= 3) {
          setPollError(true);
        }
      } finally {
        pollInFlightRef.current = false;
      }
    };

    const connectSse = async () => {
      try {
        const headers = new Headers();
        headers.set('X-Requested-With', 'ReelyAI');
        const token = getAuthToken();
        if (token) headers.set('Authorization', `Bearer ${token}`);

        const res = await fetch(`/api/projects/${projectId}/events`, {
          method: 'GET',
          headers,
          credentials: 'include',
          signal: abortController.signal,
        });
        if (!res.ok || !res.body) return;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (active) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if ((eventName !== 'job' && eventName !== 'job_stopped') || dataLines.length === 0) {
              continue;
            }
            try {
              const payload = JSON.parse(dataLines.join('\n')) as SseJobPayload;
              if (payload.type !== 'generate_reel') continue;

              if (
                eventName === 'job_stopped' ||
                payload.status === 'stopped' ||
                payload.status === 'stopping'
              ) {
                setStopConfirmOpen(false);
                if (typeof payload.finishedScenes === 'number' && typeof payload.totalScenes === 'number') {
                  setStoppedSceneSummary({
                    completed: payload.finishedScenes,
                    total: payload.totalScenes,
                  });
                }
              }

              setProject((curr) => {
                if (!curr) return curr;
                let nextScenes = curr.scenes;
                if (payload.sceneId && Array.isArray(curr.scenes)) {
                  nextScenes = curr.scenes.map((sc) => {
                    if (sc.id !== payload.sceneId) return sc;
                    if (payload.mediaKind === 'image' && payload.sceneStatus) {
                      return {
                        ...sc,
                        status: payload.sceneStatus as 'pending' | 'ready' | 'stopped' | 'failed',
                      };
                    }
                    if (payload.mediaKind === 'voice' && payload.voiceStatus) {
                      return {
                        ...sc,
                        voice_status: payload.voiceStatus as 'pending' | 'ready' | 'stopped' | 'failed',
                      };
                    }
                    return sc;
                  });
                }

                if (payload.status === 'stopped' && Array.isArray(nextScenes)) {
                  nextScenes = nextScenes.map((sc) => ({
                    ...sc,
                    status: sc.status === 'ready' ? 'ready' : 'stopped',
                    voice_status: sc.voice_status === 'ready' ? 'ready' : 'stopped',
                  }));
                }

                return {
                  ...curr,
                  scenes: nextScenes,
                  status:
                    payload.status === 'failed'
                      ? 'failed'
                      : payload.status === 'stopped'
                        ? 'stopped_partial'
                        : payload.status === 'completed'
                          ? 'ready'
                          : curr.status,
                  job: {
                    id: payload.jobId,
                    project_id: payload.projectId,
                    kind: 'generate_reel',
                    type: 'generate_reel',
                    status: payload.status,
                    current_step: payload.step,
                    message_key: payload.messageKey,
                    progress_pct: payload.progress,
                    progress: payload.progress,
                    error_key: payload.errorKey,
                    error: payload.errorKey,
                    completed_units: payload.completedUnits,
                    total_units: payload.totalUnits,
                    eta_seconds: payload.etaSeconds ?? null,
                    attempts: curr.job?.attempts ?? 1,
                    created_at: curr.job?.created_at ?? payload.updatedAt,
                    updated_at: payload.updatedAt,
                  },
                };
              });

              if (
                eventName === 'job_stopped' ||
                payload.sceneId ||
                payload.step === 'scenes' ||
                payload.step === 'visuals' ||
                payload.step === 'voice' ||
                payload.status === 'stopped' ||
                payload.status === 'completed' ||
                payload.status === 'failed'
              ) {
                void poll(
                  Boolean(
                    eventName === 'job_stopped' ||
                      payload.status === 'stopped' ||
                      payload.status === 'completed' ||
                      payload.status === 'failed',
                  ),
                );
              }
            } catch {
              // Ignore malformed SSE JSON frame
            }
          }
        }
      } catch {
        // Fallback polling continues seamlessly if SSE drops
      }
    };

    void poll(true);
    void connectSse();
    const interval = setInterval(() => {
      void poll(false);
    }, 3500);
    return () => {
      active = false;
      abortController.abort();
      clearInterval(interval);
    };
  }, [projectId, streamVersion, onFinished, clearPendingStop]);

  const handleRetryVideo = async () => {
    setRetryErrorKey(null);
    setRetryErrorCustom(null);
    setResumeError(null);
    setRetrying(true);
    setResuming(true);
    try {
      await apiFetch(`/api/videos/${projectId}/retry`, {
        method: 'POST',
        timeoutMs: 45_000,
        body: JSON.stringify({}),
      });
      setStoppedSceneSummary(null);
      setStopError(null);
      clearPendingStop();
      onResumed?.();
      setStreamVersion((v) => v + 1);
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        const needed = Number(err.data?.needed ?? 0);
        const available = Number(err.data?.available ?? 0);
        const msg = t('video.retryInsufficient', { needed, available });
        setRetryErrorCustom(msg);
        setResumeError(msg);
        if (onRequestUpgrade) {
          setUpgradePrompt({ open: true, needed, available });
        }
      } else {
        const key = err instanceof ApiError ? err.errorKey : 'pipeline.errorGeneric';
        setRetryErrorKey(key);
        setResumeError(t(key));
      }
    } finally {
      setRetrying(false);
      setResuming(false);
    }
  };

  const handleRetry = async () => {
    if (isVideoProject) {
      await handleRetryVideo();
      return;
    }
    setRetryErrorKey(null);
    setRetryErrorCustom(null);
    setRetrying(true);
    try {
      await apiFetch(`/api/projects/${projectId}/retry`, { method: 'POST', timeoutMs: 45_000 });
      setStreamVersion((v) => v + 1);
    } catch (err) {
      setRetryErrorKey(err instanceof ApiError ? err.errorKey : 'pipeline.errorGeneric');
    } finally {
      setRetrying(false);
    }
  };

  const handleResumeStopped = async (confirmExtra = false) => {
    if (isVideoProject) {
      await handleRetryVideo();
      return;
    }
    setResumeError(null);
    setResuming(true);
    try {
      await apiFetch<{
        ok: boolean;
        jobId: string;
      }>(`/api/projects/${projectId}/generation/resume`, {
        method: 'POST',
        timeoutMs: 45_000,
        body: JSON.stringify(confirmExtra ? { confirm_extra_cost: true } : {}),
      });
      setConfirmExtraCost(null);
      setStoppedSceneSummary(null);
      setStopError(null);
      clearPendingStop();
      onResumed?.();
      setStreamVersion((v) => v + 1);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.requiresConfirm) {
        setConfirmExtraCost(Number(err.data.extraCost ?? 0));
      } else {
        setResumeError(err instanceof ApiError ? t(err.errorKey) : t('pipeline.errorGeneric'));
      }
    } finally {
      setResuming(false);
    }
  };

  const handleEnableNotify = async () => {
    setEnablingNotif(true);
    try {
      const res = await enablePushNotifications();
      setNotifPerm(res.permission);
    } finally {
      setEnablingNotif(false);
    }
  };

  const job = project?.job;
  const currentStep = job?.current_step ?? 'validate';
  const currentIdx = PIPELINE_STEPS.indexOf(currentStep);
  const isFailed = project?.status === 'failed' || job?.status === 'failed';
  const isStopped = project?.status === 'stopped_partial' || job?.status === 'stopped';
  const isStopping = !isStopped && (job?.status === 'stopping' || stoppingRequest);
  const pct = job?.progress ?? job?.progress_pct ?? 5;
  const completedUnits = job?.completed_units ?? 0;
  const totalUnits = job?.total_units ?? 0;
  const etaText =
    job?.eta_seconds && job.eta_seconds > 0
      ? t('pipeline.etaRemaining', { time: formatDurationSeconds(job.eta_seconds * 1000) })
      : t('pipeline.estimatedTime');

  const videoClips = videoDetail?.clips ?? [];
  const videoScenesList = videoDetail?.video_scenes ?? [];
  const isMixedHybridVideo = videoScenesList.some((s) => s.source_type === 'animated_image');
  const videoReadyCount = isMixedHybridVideo
    ? videoScenesList.filter((s) => s.status === 'ready').length
    : videoClips.length > 0
      ? videoClips.filter((c) => c.status === 'ready').length
      : (stoppedSceneSummary?.completed ?? 0);
  const videoTotalCount = isMixedHybridVideo
    ? videoScenesList.length
    : videoClips.length > 0
      ? videoClips.length
      : (stoppedSceneSummary?.total ?? 0);

  const scenes = project?.scenes ?? [];
  const finishedScenesCount =
    scenes.length > 0
      ? scenes.filter(
          (s) =>
            s.status === 'ready' &&
            Boolean(s.image_url) &&
            s.voice_status === 'ready' &&
            Boolean(s.audio_url),
        ).length
      : (stoppedSceneSummary?.completed ?? 0);
  const totalScenesCount = scenes.length > 0 ? scenes.length : (stoppedSceneSummary?.total ?? 0);

  const visualsDone =
    currentIdx > 7 ||
    (scenes.length > 0 && scenes.every((s) => s.status === 'ready' || s.status === 'failed'));
  const voiceDone =
    currentIdx > 7 ||
    (scenes.length > 0 &&
      scenes.every((s) => s.voice_status === 'ready' || s.voice_status === 'failed'));
  const isLandscape = project?.aspect_ratio === '16:9';

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      {pollError && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200 text-xs font-medium flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{t('errors.networkError')}</span>
        </div>
      )}

      {alreadyCompletedNotice && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/15 border border-[#16A34A]/25 text-[#15803D] dark:text-[#4ADE80] text-xs font-semibold flex items-center gap-2"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{t('pipeline.alreadyCompleted')}</span>
        </div>
      )}

      {stopOfflineQueued && !isStopped && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200 text-xs font-medium flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{t('pipeline.stopOfflineQueued')}</span>
        </div>
      )}

      {stopError && !isStopped && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 border border-[#DC2626]/20 dark:border-[#DC2626]/30 text-[#DC2626] dark:text-[#F87171] text-xs font-medium flex items-center justify-between gap-3"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{stopError}</span>
          </span>
          <button
            type="button"
            onClick={() => void sendStopRequest()}
            className="text-xs font-semibold underline shrink-0"
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      <div className="p-6 sm:p-8 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
        {isStopped ? (
          <div className="space-y-4">
            <div className="w-11 h-11 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#E5540A] dark:text-[#FF8C4C] flex items-center justify-center">
              <PauseCircle className="w-6 h-6" />
            </div>
            <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('pipeline.stoppedHeading')}
            </h1>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
              {isVideoProject
                ? t('pipeline.videoStoppedSummary', {
                    completed: videoReadyCount,
                    total: videoTotalCount,
                  })
                : totalScenesCount > 0
                  ? t('pipeline.stoppedSummary', {
                      completed: finishedScenesCount,
                      total: totalScenesCount,
                    })
                  : t('pipeline.stoppedSummaryPreScenes')}
            </p>
            {resumeError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171] text-xs font-medium"
              >
                {resumeError}
              </div>
            )}
            <div className="flex flex-wrap gap-3 pt-2">
              <PrimaryButton onClick={() => void handleResumeStopped(false)} loading={resuming}>
                <Play className="w-4 h-4" />
                <span>
                  {isVideoProject
                    ? resuming
                      ? t('video.retryingBtn')
                      : t('video.retryRemainingBtn')
                    : resuming
                      ? t('pipeline.continuingGenerating')
                      : t('pipeline.continueGenerating')}
                </span>
              </PrimaryButton>
              {project && onOpenProject ? (
                <SecondaryButton onClick={() => onOpenProject(project)}>
                  {t('pipeline.openProject')}
                </SecondaryButton>
              ) : (
                <SecondaryButton onClick={onLeaveToLibrary}>
                  {t('pipeline.leaveToLibrary')}
                </SecondaryButton>
              )}
            </div>
          </div>
        ) : !isFailed ? (
          <>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('pipeline.heading')}
                </h1>
                <p className="mt-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('pipeline.subheading')}</p>
              </div>
              <span className="font-mono text-sm font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                {pct}%
              </span>
            </div>

            <div className="h-2.5 rounded-full bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden">
              <div
                className="h-full bg-[#FF6A1A] transition-all duration-500"
                style={{ width: `${pct}%` }}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="inline-flex items-center gap-2 font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                <Loader2 className="w-4 h-4 text-[#FF6A1A] animate-spin" />
                <span>
                  {isStopping
                    ? t('pipeline.step_stopping')
                    : t(job?.message_key ?? 'pipeline.step_validate')}
                </span>
                {totalUnits > 0 &&
                  (currentStep === 'visuals' ||
                    currentStep === 'generate_clips' ||
                    currentStep === 'voice' ||
                    currentStep === 'sfx' ||
                    currentStep === 'stitch') &&
                  !isStopping && (
                    <span className="text-xs font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                      ({t('pipeline.scenesProgress', { completed: completedUnits, total: totalUnits })})
                    </span>
                  )}
              </span>
              <span className="text-xs font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">{etaText}</span>
            </div>

            {/* Condensed milestone checklist (supports parallel visuals + voiceover or AI video clips) */}
            {!isVideoProject && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2">
                {[
                  { key: 'pipeline.step_hooks', done: currentIdx > 2 },
                  { key: 'pipeline.step_editor', done: currentIdx > 4 },
                  { key: 'pipeline.step_visuals', done: visualsDone },
                  { key: 'pipeline.step_voice', done: voiceDone },
                ].map((m) => (
                  <div
                    key={m.key}
                    className={`p-2.5 rounded-xl border text-xs flex items-center gap-2 ${
                      m.done
                        ? 'border-[#16A34A]/30 bg-[#16A34A]/5 dark:bg-[#16A34A]/15 text-[#16A34A] dark:text-[#4ADE80]'
                        : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#6B6560] dark:text-[#B0A8A2]'
                    }`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{t(m.key)}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="pt-1 flex flex-wrap items-center justify-between gap-3">
              <div>
                {isWebNotificationSupported() && notifPerm !== 'denied' && (
                  notifPerm === 'granted' ? (
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#16A34A] dark:text-[#4ADE80]">
                      <BellRing className="w-3.5 h-3.5" />
                      <span>{t('pipeline.notifyEnabled')}</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={enablingNotif}
                      onClick={() => void handleEnableNotify()}
                      className="inline-flex items-center gap-1.5 min-h-[44px] px-3 py-1.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] transition-colors"
                    >
                      <Bell className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C]" />
                      <span>{t('pipeline.notifyWhenReady')}</span>
                    </button>
                  )
                )}
              </div>

              <button
                type="button"
                disabled={isStopping || alreadyCompletedNotice}
                onClick={() => setStopConfirmOpen(true)}
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl border border-[#DC2626]/30 bg-[#DC2626]/5 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/10 dark:hover:bg-[#DC2626]/25 text-xs font-semibold transition-colors disabled:opacity-55 disabled:cursor-not-allowed"
              >
                {isStopping ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Square className="w-3.5 h-3.5 fill-current" />
                )}
                <span>{isStopping ? t('pipeline.stoppingButton') : t('pipeline.stopButton')}</span>
              </button>
            </div>
          </>
        ) : (
          <div className="space-y-4">
            <div className="w-11 h-11 rounded-2xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171] flex items-center justify-center">
              <AlertCircle className="w-6 h-6" />
            </div>
            <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('pipeline.failedHeading')}
            </h1>
            <p className="text-sm text-[#1C1917] dark:text-[#FAF8F6]">
              {t(job?.error_key ?? 'pipeline.errorGeneric')}
            </p>
            <p className="text-xs text-[#16A34A] dark:text-[#4ADE80] font-medium">
              {t('pipeline.failedRefundNote')}
            </p>
            {(retryErrorCustom || retryErrorKey) && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171] text-xs font-medium"
              >
                {retryErrorCustom ?? (retryErrorKey ? t(retryErrorKey) : '')}
              </div>
            )}
            <div className="flex flex-wrap gap-3 pt-2">
              <PrimaryButton onClick={() => void handleRetry()} loading={retrying}>
                {isVideoProject ? t('video.retryRemainingBtn') : t('common.retry')}
              </PrimaryButton>
              <SecondaryButton onClick={onLeaveToLibrary}>
                {t('pipeline.leaveToLibrary')}
              </SecondaryButton>
            </div>
          </div>
        )}
      </div>

      {/* Progressive Live AI Video Clips / Mixed Hybrid Scenes */}
      {isVideoProject && (isMixedHybridVideo ? videoScenesList.length > 0 : videoClips.length > 0) && (
        <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6] inline-flex items-center gap-2">
              <Video className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C]" />
              <span>
                {isMixedHybridVideo ? t('video.timelineMixedHeading') : t('video.timelineHeading')}
              </span>
            </h2>
            <span className="text-xs font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
              {videoReadyCount}/{videoTotalCount} {t('pipeline.partialScenes')}
            </span>
          </div>
          {isMixedHybridVideo ? (
            <div className="space-y-2.5">
              {videoScenesList.map((sc) => {
                const isReady = sc.status === 'ready';
                const isSceneFailed = sc.status === 'failed';
                const statusKey = `pipeline.videoClipStatus_${sc.status}`;
                const previewImg =
                  sc.image_url ||
                  videoClips.find((c) => c.scene_index === sc.scene_index)?.source_image_url ||
                  null;
                return (
                  <div
                    key={sc.id}
                    className="flex items-center justify-between gap-3 p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`${
                          isLandscape ? 'w-16 h-10' : 'w-10 h-14'
                        } rounded-lg overflow-hidden shrink-0 bg-[#EAE7E3] dark:bg-[#2D2724] flex items-center justify-center`}
                      >
                        {previewImg ? (
                          <img
                            src={previewImg}
                            alt={sc.prompt}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : isReady ? (
                          <CheckCircle2 className="w-4 h-4 text-[#16A34A] dark:text-[#4ADE80]" />
                        ) : isSceneFailed ? (
                          <AlertCircle className="w-4 h-4 text-[#DC2626] dark:text-[#F87171]" />
                        ) : sc.source_type === 'animated_image' ? (
                          <ImageIcon className="w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2]" />
                        ) : (
                          <Video className="w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2]" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {t(
                            sc.source_type === 'animated_image'
                              ? 'video.sceneAnimatedCardTitle'
                              : 'video.sceneAiCardTitle',
                            { num: sc.scene_index + 1 },
                          )}{' '}
                          · {sc.planned_seconds}s
                        </p>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                          {sc.narration_text || sc.prompt}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[11px] font-semibold shrink-0 ${
                        isReady
                          ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#15803D] dark:text-[#4ADE80]'
                          : isSceneFailed
                            ? 'bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171]'
                            : 'bg-[#EAE7E3]/80 dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                      }`}
                    >
                      {t(statusKey)}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="space-y-2.5">
            {videoClips.map((clip) => {
              const statusKey = `pipeline.videoClipStatus_${clip.status}`;
              const isReady = clip.status === 'ready';
              const isClipFailed = clip.status === 'failed';
              return (
                <div
                  key={clip.id}
                  className="flex items-center justify-between gap-3 p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`${
                        isLandscape ? 'w-16 h-10' : 'w-10 h-14'
                      } rounded-lg overflow-hidden shrink-0 bg-[#EAE7E3] dark:bg-[#2D2724] flex items-center justify-center`}
                    >
                      {clip.source_image_url ? (
                        <img
                          src={clip.source_image_url}
                          alt={clip.prompt}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : isReady ? (
                        <CheckCircle2 className="w-4 h-4 text-[#16A34A] dark:text-[#4ADE80]" />
                      ) : isClipFailed ? (
                        <AlertCircle className="w-4 h-4 text-[#DC2626] dark:text-[#F87171]" />
                      ) : (
                        <Video className="w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2]" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                        {t('video.clipCardTitle', {
                          num: clip.clip_index + 1,
                          scene: clip.scene_index + 1,
                        })}{' '}
                        · {clip.billed_seconds}s
                      </p>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                        {clip.prompt}
                      </p>
                    </div>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[11px] font-semibold shrink-0 ${
                      isReady
                        ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#15803D] dark:text-[#4ADE80]'
                        : isClipFailed
                          ? 'bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171]'
                          : 'bg-[#EAE7E3]/80 dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                    }`}
                  >
                    {t(statusKey)}
                  </span>
                </div>
              );
            })}
            </div>
          )}
        </div>
      )}

      {/* Progressive Live Scene Stream */}
      {scenes.length > 0 && (
        <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('pipeline.partialScript')}
            </h2>
            <span className="text-xs font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
              {scenes.filter((s) => s.status === 'ready').length}/{scenes.length} {t('pipeline.partialScenes')}
            </span>
          </div>
          <div className="space-y-2.5">
            {scenes.map((sc) => {
              const imgReady = sc.status === 'ready' && Boolean(sc.image_url);
              const imgFailed = sc.status === 'failed';
              const imgStopped = sc.status === 'stopped' || (isStopped && !imgReady && !imgFailed);
              const voiceReady = sc.voice_status === 'ready' && Boolean(sc.audio_url);
              const voiceFailed = sc.voice_status === 'failed';
              const voiceStopped =
                sc.voice_status === 'stopped' || (isStopped && !voiceReady && !voiceFailed);
              return (
                <div
                  key={sc.id}
                  className="flex items-start gap-3 p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] transition-all"
                >
                  <div
                    className={`${
                      isLandscape ? 'w-20 h-12' : 'w-11 h-16'
                    } rounded-lg overflow-hidden shrink-0 bg-[#EAE7E3] dark:bg-[#2D2724] flex items-center justify-center`}
                  >
                    {imgReady ? (
                      <img
                        src={sc.image_url}
                        alt={sc.narration_text}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : imgFailed ? (
                      <AlertCircle className="w-4 h-4 text-[#DC2626] dark:text-[#F87171]" />
                    ) : imgStopped ? (
                      <PauseCircle className="w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2]" />
                    ) : (
                      <ImageIcon className="w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2] animate-pulse" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <p className="text-sm text-[#1C1917] dark:text-[#FAF8F6] leading-relaxed">{sc.narration_text}</p>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md ${
                          imgReady
                            ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#15803D] dark:text-[#4ADE80]'
                            : imgFailed
                              ? 'bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171]'
                              : 'bg-[#EAE7E3]/70 dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                        }`}
                      >
                        <ImageIcon className="w-3 h-3" />
                        <span>
                          {imgReady
                            ? t('pipeline.sceneImageReady')
                            : imgFailed
                              ? t('pipeline.sceneImageFailed')
                              : imgStopped
                                ? t('pipeline.sceneImageStopped')
                                : t('pipeline.sceneImagePending')}
                        </span>
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md ${
                          voiceReady
                            ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#15803D] dark:text-[#4ADE80]'
                            : voiceFailed
                              ? 'bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171]'
                              : 'bg-[#EAE7E3]/70 dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                        }`}
                      >
                        <Volume2 className="w-3 h-3" />
                        <span>
                          {voiceReady
                            ? t('pipeline.sceneVoiceReady')
                            : voiceFailed
                              ? t('pipeline.sceneVoiceFailed')
                              : voiceStopped
                                ? t('pipeline.sceneVoiceStopped')
                                : t('pipeline.sceneVoicePending')}
                        </span>
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!isFailed && !isStopped && (
        <div className="flex justify-center">
          <SecondaryButton onClick={onLeaveToLibrary}>
            {t('pipeline.leaveToLibrary')}
          </SecondaryButton>
        </div>
      )}

      {/* Confirm Stop Modal */}
      <ModalSheet
        open={stopConfirmOpen}
        onClose={() => !stoppingRequest && setStopConfirmOpen(false)}
        title={t('pipeline.stopConfirmTitle')}
      >
        <div className="space-y-4">
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
            {isVideoProject ? t('pipeline.videoStopConfirmBody') : t('pipeline.stopConfirmBody')}
          </p>
          <div className="flex flex-col-reverse sm:flex-row gap-3">
            <SecondaryButton
              onClick={() => setStopConfirmOpen(false)}
              disabled={stoppingRequest}
              className="flex-1"
            >
              {t('pipeline.keepGenerating')}
            </SecondaryButton>
            <button
              type="button"
              disabled={stoppingRequest}
              onClick={() => void sendStopRequest()}
              className="flex-1 min-h-[44px] px-4 py-2 rounded-xl bg-[#DC2626] text-white text-sm font-semibold hover:bg-[#B91C1C] transition-colors disabled:opacity-60 inline-flex items-center justify-center gap-2"
            >
              {stoppingRequest && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>{t('pipeline.confirmStop')}</span>
            </button>
          </div>
        </div>
      </ModalSheet>

      <UpgradePromptModal
        open={Boolean(upgradePrompt?.open)}
        reason="video_insufficient"
        neededCredits={upgradePrompt?.needed}
        availableCredits={upgradePrompt?.available}
        busy={upgradeBusy}
        onClose={() => setUpgradePrompt(null)}
        onConfirmUpgrade={() => {
          if (!onRequestUpgrade) {
            setUpgradePrompt(null);
            return;
          }
          setUpgradeBusy(true);
          Promise.resolve(
            onRequestUpgrade(
              {
                projectId,
                action: 'retry_video',
              },
              'video_insufficient',
            ),
          )
            .catch(() => {})
            .finally(() => {
              setUpgradeBusy(false);
              setUpgradePrompt(null);
            });
        }}
      />

      {/* Confirm Extra Credits on Resume (only shown if price table increased) */}
      <ModalSheet
        open={confirmExtraCost !== null}
        onClose={() => !resuming && setConfirmExtraCost(null)}
        title={t('reel.resumeExtraCostTitle')}
      >
        <div className="space-y-4">
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
            {t('reel.resumeExtraCostBody', { credits: confirmExtraCost ?? 0 })}
          </p>
          <div className="flex gap-3">
            <SecondaryButton
              onClick={() => setConfirmExtraCost(null)}
              disabled={resuming}
              className="flex-1"
            >
              {t('common.cancel')}
            </SecondaryButton>
            <PrimaryButton
              onClick={() => void handleResumeStopped(true)}
              loading={resuming}
              className="flex-1"
            >
              {t('common.confirm')}
            </PrimaryButton>
          </div>
        </div>
      </ModalSheet>
    </div>
  );
};
