/** Explicit response DTOs (contracts §5). Internal records are never spread into responses. */

export interface HealthDTO {
  status: 'ok';
  version: string;
}

/** Provider chat message sent to the model. Reasoning is never sent back. */
export interface ProviderChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type GenerationState =
  'pending' | 'streaming' | 'completed' | 'cancelled' | 'failed' | 'timed_out';

export interface GenerationSnapshotDTO {
  generationId: string;
  assistantMessageId: string;
  model: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  /** Normalized, human-safe description when state is failed. */
  error?: string;
}

export interface StartGenerationDTO {
  generationId: string;
  assistantMessageId: string;
}

export interface ModelListDTO {
  models: string[];
}
