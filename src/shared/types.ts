/** Explicit response DTOs (contracts §5). Internal records are never spread into responses. */

export interface HealthDTO {
  status: 'ok';
  version: string;
}

/** Provider chat message sent to the model. Reasoning is never sent back. */
export type ProviderContentPart =
  | { type: 'text'; text: string }
  /** OpenAI-style image part (Phase 11); `url` is a data: URL. Sent only
   *  when the model has the vision capability. */
  | { type: 'image_url'; image_url: { url: string } };

export interface ProviderChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** Plain text, or content parts when the message carries images. */
  content: string | ProviderContentPart[];
  /** tool role: the call this result answers (OpenAI-compatible). */
  toolCallId?: string;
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

// ---------- Phase 5: providers and models ----------

/** Model discovery is grouped by provider; ids are opaque strings. */
export interface ModelGroupDTO {
  providerId: string;
  name: string;
  status: 'available' | 'unavailable' | 'disabled';
  /** True when the list is served from the last successful refresh that is
   * now past its TTL or whose latest refresh failed. */
  stale: boolean;
  models: string[];
  /** Provider-level vision capability (Phase 11): models in this group
   * accept image attachments. Absent means not recorded. */
  vision?: boolean;
}

export interface ModelListDTO {
  groups: ModelGroupDTO[];
  /** Admin-set default (Phase 9); absent when none is configured. */
  defaultModel?: { providerId: string; modelId: string } | null;
}

/** Non-sensitive provider info (INV-03/INV-04: never apiKey, never baseUrl). */
export interface ProviderInfoDTO {
  id: string;
  name: string;
  kind: 'openai-compatible';
  status: 'available' | 'unavailable' | 'disabled';
  capabilities: { vision?: boolean; reasoning?: boolean };
  contextTokens?: number;
}

export interface ProviderListDTO {
  providers: ProviderInfoDTO[];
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

/** Hydrated attachment reference on a user message (Phase 11). */
export interface AttachmentDTO {
  id: string;
  filename: string;
  mediaType: string;
  kind: 'image' | 'text';
  size: number;
  /** True when the blob/meta is gone (contracts §7): the UI shows a
   * placeholder; prompt assembly skips it. Never malformed. */
  missing: boolean;
}

/** Upload/attachment metadata DTO (Phase 11); no paths, no owner id. */
export interface AttachmentMetaDTO {
  id: string;
  filename: string;
  mediaType: string;
  kind: 'image' | 'text';
  size: number;
  /** Null while the attachment is not yet referenced by a message. */
  conversationId: string | null;
  messageId: string | null;
  createdAt: string;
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
  /** User-only: hydrated attachments (Phase 11). */
  attachments?: AttachmentDTO[];
}

export interface ConversationDTO {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  malformed: boolean;
  messages: ConversationMessageDTO[];
  /** Present when a non-terminal generation is running in this conversation
   * (Phase 6): a reload resumes observing it. */
  activeGenerationId?: string;
}

export interface StartGenerationDTO {
  generationId: string;
  userMessageId: string;
  assistantMessageId: string;
}
