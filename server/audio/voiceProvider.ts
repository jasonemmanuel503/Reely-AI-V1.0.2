import type { WordTimestamp } from '../../src/shared/types.ts';

export interface SynthesizeVoiceRequest {
  text: string;
  providerVoiceId: string;
  languageCode?: string | null;
  speed?: number;
  stability?: number;
  abortSignal?: AbortSignal;
}

export interface SynthesizeVoiceResult {
  wavBuffer: Buffer;
  durationMs: number;
  wordTimings: WordTimestamp[] | null;
  charactersBilled: number;
  estimatedWholesaleUsd: number;
  modelId: string;
}

/**
 * Provider-agnostic interface for premium third-party TTS engines.
 * Future direct-ElevenLabs providers (using Voice Library IDs) implement this
 * interface without changing pipeline callers.
 */
export interface PremiumVoiceProvider {
  readonly id: string;
  readonly modelId: string;
  synthesize(request: SynthesizeVoiceRequest): Promise<SynthesizeVoiceResult>;
}
