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

export interface ModelListDTO {
  models: string[];
}

// ---------- Phase 3: conversations ----------

export interface ConversationSummaryDTO {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  malformed: boolean;
}

export interface ConversationListDTO {
  conversations: ConversationSummaryDTO[];
}

export interface ConversationMessageDTO {
  id: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** Assistant-only: reasoning text, kept separate from content. */
  reasoning?: string;
  /** Assistant-only: terminal status. */
  status?: 'complete' | 'cancelled' | 'failed' | 'timed_out' | 'interrupted';
  /** Assistant-only: informational provider/model attributes. */
  provider?: string;
  model?: string;
  /** User-only: attachment ids (Phase 11). */
  attachments?: string[];
}

export interface ConversationDTO {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  malformed: boolean;
  messages: ConversationMessageDTO[];
}

export interface StartGenerationDTO {
  generationId: string;
  userMessageId: string;
  assistantMessageId: string;
}
