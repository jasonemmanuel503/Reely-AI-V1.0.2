import { db } from './db.ts';

export type LimiterLane = 'image' | 'voice' | 'video';

function readNumericSetting(envKey: string, settingKey: string, defaultVal: number, min: number, max: number): number {
  const envRaw = process.env[envKey];
  if (envRaw !== undefined && envRaw.trim() !== '') {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed)) {
      return Math.max(min, Math.min(max, Math.round(parsed)));
    }
  }
  try {
    const row = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(settingKey) as { value?: string } | undefined;
    if (row?.value !== undefined) {
      const parsed = Number(row.value);
      if (Number.isFinite(parsed)) {
        return Math.max(min, Math.min(max, Math.round(parsed)));
      }
    }
  } catch {
    // app_settings may not be initialized during unit import
  }
  return defaultVal;
}

export function getImageConcurrency(): number {
  return readNumericSetting('IMAGE_CONCURRENCY', 'image_concurrency', 4, 1, 12);
}

export function getVoiceConcurrency(): number {
  return readNumericSetting('VOICE_CONCURRENCY', 'voice_concurrency', 4, 1, 12);
}

export function getVideoConcurrency(): number {
  return readNumericSetting('VIDEO_CONCURRENCY', 'video_concurrency', 2, 1, 8);
}

export function getGlobalAiConcurrency(): number {
  const defaultGlobal = Math.max(
    6,
    getImageConcurrency() + getVoiceConcurrency() + getVideoConcurrency(),
  );
  return readNumericSetting('GLOBAL_AI_CONCURRENCY', 'global_ai_concurrency', defaultGlobal, 2, 24);
}

export function isRateLimitOrQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const upper = msg.toUpperCase();
  return (
    msg.includes('429') ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('QUOTA') ||
    upper.includes('RATE LIMIT') ||
    upper.includes('TOO MANY REQUESTS')
  );
}

interface Waiter {
  lane: LimiterLane;
  enqueuedAt: number;
  resolve: () => void;
}

class GlobalAdaptiveAiLimiter {
  private activeByLane: Record<LimiterLane, number> = { image: 0, voice: 0, video: 0 };
  private activeLimitByLane: Record<LimiterLane, number | null> = { image: null, voice: null, video: null };
  private activeGlobalLimit: number | null = null;
  private cleanSuccessStreak: Record<LimiterLane, number> = { image: 0, voice: 0, video: 0 };
  private rateLimitStreak: Record<LimiterLane, number> = { image: 0, voice: 0, video: 0 };
  private cooldownUntilByLane: Record<LimiterLane, number> = { image: 0, voice: 0, video: 0 };
  private globalCooldownUntil = 0;
  private waiters: Waiter[] = [];
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  private getLaneCeiling(lane: LimiterLane): number {
    if (lane === 'image') return getImageConcurrency();
    if (lane === 'voice') return getVoiceConcurrency();
    return getVideoConcurrency();
  }

  private getGlobalCeiling(): number {
    return getGlobalAiConcurrency();
  }

  public getLaneLimit(lane: LimiterLane): number {
    const ceiling = this.getLaneCeiling(lane);
    const current = this.activeLimitByLane[lane];
    if (current === null) {
      this.activeLimitByLane[lane] = ceiling;
      return ceiling;
    }
    return Math.max(1, Math.min(ceiling, current));
  }

  public getGlobalLimit(): number {
    const ceiling = this.getGlobalCeiling();
    if (this.activeGlobalLimit === null) {
      this.activeGlobalLimit = ceiling;
      return ceiling;
    }
    return Math.max(2, Math.min(ceiling, this.activeGlobalLimit));
  }

  public getTotalActive(): number {
    return this.activeByLane.image + this.activeByLane.voice + this.activeByLane.video;
  }

  public getSnapshot() {
    return {
      imageConfigured: this.getLaneCeiling('image'),
      voiceConfigured: this.getLaneCeiling('voice'),
      videoConfigured: this.getLaneCeiling('video'),
      globalConfigured: this.getGlobalCeiling(),
      imageLimit: this.getLaneLimit('image'),
      voiceLimit: this.getLaneLimit('voice'),
      videoLimit: this.getLaneLimit('video'),
      globalLimit: this.getGlobalLimit(),
      activeImage: this.activeByLane.image,
      activeVoice: this.activeByLane.voice,
      activeVideo: this.activeByLane.video,
      queued: this.waiters.length,
    };
  }

  /**
   * Resets adaptive state (primarily for deterministic testing).
   */
  public resetForTests(): void {
    this.activeLimitByLane = { image: null, voice: null, video: null };
    this.activeGlobalLimit = null;
    this.cleanSuccessStreak = { image: 0, voice: 0, video: 0 };
    this.rateLimitStreak = { image: 0, voice: 0, video: 0 };
    this.cooldownUntilByLane = { image: 0, voice: 0, video: 0 };
    this.globalCooldownUntil = 0;
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    this.drain();
  }

  private scheduleDrainAt(targetTs: number) {
    const delayMs = Math.max(25, targetTs - Date.now());
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
    }
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.drain();
    }, delayMs);
    if (typeof this.drainTimer.unref === 'function') {
      this.drainTimer.unref();
    }
  }

  private canRunLaneNow(lane: LimiterLane, now: number): boolean {
    if (now < this.globalCooldownUntil || now < this.cooldownUntilByLane[lane]) {
      return false;
    }
    if (this.getTotalActive() >= this.getGlobalLimit()) {
      return false;
    }
    if (this.activeByLane[lane] >= this.getLaneLimit(lane)) {
      return false;
    }
    return true;
  }

  private drain(): void {
    if (this.waiters.length === 0) return;
    const now = Date.now();
    let earliestBlockedUntil = Infinity;

    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i];
      if (this.canRunLaneNow(waiter.lane, now)) {
        this.waiters.splice(i, 1);
        this.activeByLane[waiter.lane] += 1;
        waiter.resolve();
      } else {
        const blockTs = Math.max(this.globalCooldownUntil, this.cooldownUntilByLane[waiter.lane]);
        if (blockTs > now && blockTs < earliestBlockedUntil) {
          earliestBlockedUntil = blockTs;
        }
        i += 1;
      }
    }

    if (this.waiters.length > 0 && Number.isFinite(earliestBlockedUntil)) {
      this.scheduleDrainAt(earliestBlockedUntil);
    }
  }

  private createAbortError(): Error {
    const err = new Error('JOB_ABORTED_BY_USER');
    err.name = 'AbortError';
    (err as { __callerAborted?: boolean }).__callerAborted = true;
    return err;
  }

  private acquire(lane: LimiterLane, abortSignal?: AbortSignal): Promise<number> {
    if (abortSignal?.aborted) {
      return Promise.reject(this.createAbortError());
    }
    const enqueuedAt = Date.now();
    if (this.canRunLaneNow(lane, enqueuedAt)) {
      this.activeByLane[lane] += 1;
      return Promise.resolve(0);
    }

    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(this.createAbortError());
      };
      const waiter: Waiter = {
        lane,
        enqueuedAt,
        resolve: () => {
          if (settled) return;
          settled = true;
          abortSignal?.removeEventListener('abort', onAbort);
          resolve(Math.max(0, Date.now() - enqueuedAt));
        },
      };
      this.waiters.push(waiter);
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
      const blockTs = Math.max(this.globalCooldownUntil, this.cooldownUntilByLane[lane]);
      if (blockTs > enqueuedAt) {
        this.scheduleDrainAt(blockTs);
      }
    });
  }

  private release(lane: LimiterLane): void {
    this.activeByLane[lane] = Math.max(0, this.activeByLane[lane] - 1);
    this.drain();
  }

  public recordSuccess(lane: LimiterLane): void {
    this.rateLimitStreak[lane] = 0;
    this.cleanSuccessStreak[lane] += 1;

    // Recover concurrency slowly after sustained clean calls
    if (this.cleanSuccessStreak[lane] >= 6) {
      this.cleanSuccessStreak[lane] = 0;
      const laneCeiling = this.getLaneCeiling(lane);
      const currLane = this.getLaneLimit(lane);
      if (currLane < laneCeiling) {
        this.activeLimitByLane[lane] = currLane + 1;
        console.log(
          `[limiter] recovered ${lane} concurrency -> ${this.activeLimitByLane[lane]}/${laneCeiling}`,
        );
      }

      const globalCeiling = this.getGlobalCeiling();
      const currGlobal = this.getGlobalLimit();
      if (currGlobal < globalCeiling) {
        this.activeGlobalLimit = currGlobal + 1;
        console.log(
          `[limiter] recovered global concurrency -> ${this.activeGlobalLimit}/${globalCeiling}`,
        );
      }
      this.drain();
    }
  }

  public recordRateLimit(lane: LimiterLane): number {
    this.cleanSuccessStreak[lane] = 0;
    this.rateLimitStreak[lane] += 1;

    const prevLane = this.getLaneLimit(lane);
    const nextLane = Math.max(1, Math.floor(prevLane / 2));
    this.activeLimitByLane[lane] = nextLane;

    const prevGlobal = this.getGlobalLimit();
    const nextGlobal = Math.max(2, Math.floor(prevGlobal * 0.7));
    this.activeGlobalLimit = nextGlobal;

    const exp = Math.min(4, this.rateLimitStreak[lane] - 1);
    const baseCooldownMs = Math.min(25_000, 2200 * Math.pow(1.8, exp));
    const jitterMs = Math.floor(Math.random() * 1400);
    const backoffMs = Math.round(baseCooldownMs + jitterMs);

    const targetUntil = Date.now() + backoffMs;
    this.cooldownUntilByLane[lane] = Math.max(this.cooldownUntilByLane[lane], targetUntil);
    this.globalCooldownUntil = Math.max(this.globalCooldownUntil, Date.now() + Math.round(backoffMs * 0.5));

    console.warn(
      `[limiter] 429/quota on ${lane}: lowered ${lane} limit ${prevLane}->${nextLane}, global ${prevGlobal}->${nextGlobal}, cooldown ${backoffMs}ms`,
    );

    this.scheduleDrainAt(Math.max(this.cooldownUntilByLane[lane], this.globalCooldownUntil));
    return backoffMs;
  }

  public async run<T>(
    lane: LimiterLane,
    fn: (info: { queueWaitMs: number; laneLimit: number; globalLimit: number }) => Promise<T>,
    abortSignal?: AbortSignal,
  ): Promise<{ result: T; queueWaitMs: number }> {
    const queueWaitMs = await this.acquire(lane, abortSignal);
    try {
      const result = await fn({
        queueWaitMs,
        laneLimit: this.getLaneLimit(lane),
        globalLimit: this.getGlobalLimit(),
      });
      this.recordSuccess(lane);
      return { result, queueWaitMs };
    } catch (err) {
      const callerAborted =
        Boolean(abortSignal?.aborted) ||
        Boolean(err && typeof err === 'object' && (err as { __callerAborted?: boolean }).__callerAborted);
      if (!callerAborted && isRateLimitOrQuotaError(err)) {
        this.recordRateLimit(lane);
      }
      throw err;
    } finally {
      this.release(lane);
    }
  }
}

export const globalAiLimiter = new GlobalAdaptiveAiLimiter();
