import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { db } from './db.ts';

export interface JobProgressPayload {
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
  resultRef?: string | null;
  projectStatus?: string;
  sceneId?: string;
  sceneIdx?: number;
  mediaKind?: 'image' | 'voice';
  sceneStatus?: string;
  voiceStatus?: string;
  updatedAt: string;
}

export interface UserNotificationSsePayload {
  kind: 'job_completed' | 'job_failed' | 'render_completed' | 'render_failed' | 'unread_changed';
  projectId: string;
  jobId?: string;
  title?: string;
  body?: string;
  unreadCount?: number;
  createdAt: string;
}

const bus = new EventEmitter();
bus.setMaxListeners(400);

export function subscribeProjectJobEvents(
  projectId: string,
  listener: (payload: JobProgressPayload) => void,
): () => void {
  const channel = `project:${projectId}`;
  bus.on(channel, listener);
  return () => {
    bus.off(channel, listener);
  };
}

export function subscribeProjectStoppedEvents(
  projectId: string,
  listener: (payload: JobProgressPayload) => void,
): () => void {
  const channel = `project_stopped:${projectId}`;
  bus.on(channel, listener);
  return () => {
    bus.off(channel, listener);
  };
}

export function subscribeJobEvents(
  jobId: string,
  listener: (payload: JobProgressPayload) => void,
): () => void {
  const channel = `job:${jobId}`;
  bus.on(channel, listener);
  return () => {
    bus.off(channel, listener);
  };
}

export function subscribeUserEvents(
  userId: string,
  listener: (payload: UserNotificationSsePayload) => void,
): () => void {
  const channel = `user:${userId}`;
  bus.on(channel, listener);
  return () => {
    bus.off(channel, listener);
  };
}

export function emitJobProgress(payload: JobProgressPayload): void {
  bus.emit(`project:${payload.projectId}`, payload);
  bus.emit(`job:${payload.jobId}`, payload);
}

export function emitJobStopped(payload: JobProgressPayload): void {
  bus.emit(`project:${payload.projectId}`, payload);
  bus.emit(`job:${payload.jobId}`, payload);
  bus.emit(`project_stopped:${payload.projectId}`, payload);
}

export function emitUserNotificationEvent(
  userId: string,
  payload: UserNotificationSsePayload,
): void {
  bus.emit(`user:${userId}`, payload);
}

export function updateJobAndEmit(params: {
  jobId: string;
  projectId: string;
  type: 'generate_reel' | 'render_video';
  step: string;
  messageKey: string;
  eventStatus: 'running' | 'completed' | 'failed' | 'stopping' | 'stopped';
  progressPct: number;
  errorKey?: string | null;
  completedUnits?: number;
  totalUnits?: number;
  finishedScenes?: number;
  totalScenes?: number;
  etaSeconds?: number | null;
  resultRef?: string | null;
  recordEvent?: boolean;
  projectStatus?: string;
  sceneId?: string;
  sceneIdx?: number;
  mediaKind?: 'image' | 'voice';
  sceneStatus?: string;
  voiceStatus?: string;
}): void {
  try {
    const existing = db.prepare('SELECT id, status FROM jobs WHERE id = ?').get(params.jobId) as
      | { id: string; status: string }
      | undefined;
    if (!existing) return;

    if (
      (existing.status === 'stopping' || existing.status === 'stopped') &&
      params.eventStatus === 'running'
    ) {
      return;
    }
    if (existing.status === 'stopped' && params.eventStatus === 'stopping') {
      return;
    }

    const now = new Date().toISOString();
    const clampedPct = Math.max(0, Math.min(100, Math.round(params.progressPct)));
    const jobStatus: 'queued' | 'running' | 'stopping' | 'stopped' | 'completed' | 'failed' =
      params.eventStatus === 'stopped'
        ? 'stopped'
        : params.eventStatus === 'stopping'
          ? 'stopping'
          : params.eventStatus === 'failed'
            ? 'failed'
            : params.eventStatus === 'completed' && (params.step === 'finish' || clampedPct >= 100)
              ? 'completed'
              : 'running';

    db.prepare(
      `UPDATE jobs SET
         current_step = ?,
         message_key = ?,
         status = ?,
         progress_pct = ?,
         progress = ?,
         error_key = ?,
         error = ?,
         completed_units = COALESCE(?, completed_units),
         total_units = COALESCE(?, total_units),
         eta_seconds = ?,
         result_ref = COALESCE(?, result_ref),
         last_heartbeat_at = ?,
         updated_at = ?
       WHERE id = ?`,
    ).run(
      params.step,
      params.messageKey,
      jobStatus,
      clampedPct,
      clampedPct,
      params.errorKey ?? null,
      params.errorKey ?? null,
      params.completedUnits ?? null,
      params.totalUnits ?? null,
      params.etaSeconds ?? null,
      params.resultRef ?? null,
      now,
      now,
      params.jobId,
    );

    if (params.recordEvent !== false) {
      db.prepare(
        `INSERT INTO job_events (id, job_id, step, message_key, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(crypto.randomUUID(), params.jobId, params.step, params.messageKey, params.eventStatus, now);
    }

    const payload: JobProgressPayload = {
      jobId: params.jobId,
      projectId: params.projectId,
      type: params.type,
      status: jobStatus,
      step: params.step,
      messageKey: params.messageKey,
      progress: clampedPct,
      errorKey: params.errorKey ?? null,
      completedUnits: params.completedUnits,
      totalUnits: params.totalUnits,
      finishedScenes: params.finishedScenes,
      totalScenes: params.totalScenes,
      etaSeconds: params.etaSeconds ?? null,
      resultRef: params.resultRef ?? null,
      projectStatus: params.projectStatus,
      sceneId: params.sceneId,
      sceneIdx: params.sceneIdx,
      mediaKind: params.mediaKind,
      sceneStatus: params.sceneStatus,
      voiceStatus: params.voiceStatus,
      updatedAt: now,
    };

    if (jobStatus === 'stopped') {
      emitJobStopped(payload);
    } else {
      emitJobProgress(payload);
    }
  } catch (err) {
    console.error(`[jobEvents] non-fatal failure updating job ${params.jobId}:`, err);
  }
}
