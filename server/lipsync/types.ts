import type { LipSyncModelId } from '../../src/shared/lipsyncModels.ts';
import type { AspectRatio } from '../../src/shared/types.ts';

export interface LipSyncSubmitInput {
  imageUrl: string;
  audioUrl: string;
  aspectRatio: AspectRatio;
  maxSeconds: number;
  modelId: LipSyncModelId;
  prompt?: string;
}

export interface LipSyncSubmitResult {
  jobId: string;
  externalRequestId: string;
  queuePosition?: number;
}

export type LipSyncPollState = 'queued' | 'processing' | 'completed' | 'failed';

export interface LipSyncPollResult {
  jobId: string;
  status: LipSyncPollState;
  videoUrl?: string;
  durationSec?: number;
  costUsdEstimate?: number;
  errorMessage?: string;
  transientError?: boolean;
  queuePosition?: number;
}

export interface LipSyncProvider {
  readonly id: string;
  isConfigured(): boolean;
  submit(input: LipSyncSubmitInput, signal?: AbortSignal): Promise<LipSyncSubmitResult>;
  poll(jobId: string, signal?: AbortSignal): Promise<LipSyncPollResult>;
  cancel(jobId: string): Promise<void>;
  testConnection(): Promise<{
    ok: boolean;
    latencyMs: number;
    message: string;
    httpStatus?: number;
  }>;
}

export type LipSyncSceneOutcome =
  | {
      ok: true;
      storageRef: string;
      durationSec: number;
      costUsd: number;
      modelId: LipSyncModelId;
      externalRequestId: string;
    }
  | {
      ok: false;
      fallbackReason: string;
      modelId: LipSyncModelId;
      costUsd: number;
    };
