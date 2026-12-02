// ============================================================================
// CEREBRAS API CLIENT (STREAMING + NON-STREAMING + AUTOMATIC FALLBACK)
// ============================================================================

import { MODEL_PROFILES, type ModelProfileKey } from './constants.ts';

const CEREBRAS_API_URL = 'https://api.cerebras.ai/v1/chat/completions';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface CerebrasCallOptions {
  profile: ModelProfileKey;
  maxTokens: number;
  temperature?: number;
  topP?: number;
  allowFallback?: boolean;
  /** Overrides the profile's default reasoning effort for this call. */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  signal?: AbortSignal;
}

export interface CerebrasResult {
  content: string;
  modelUsed: string;
  profileUsed: ModelProfileKey;
  durationMs: number;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function getFallbackProfile(profile: ModelProfileKey): ModelProfileKey {
  return profile === 'fast' ? 'craft' : 'fast';
}

function buildRequestBody(
  messages: ChatMessage[],
  profile: ModelProfileKey,
  options: CerebrasCallOptions,
  stream: boolean
): Record<string, unknown> {
  const spec = MODEL_PROFILES[profile];
  const body: Record<string, unknown> = {
    model: spec.id,
    messages,
    max_completion_tokens: options.maxTokens,
    temperature: options.temperature ?? 0.9,
    top_p: options.topP ?? 0.95,
    stream,
  };

  const reasoningEffort = options.reasoningEffort ?? spec.reasoningEffort;
  if (reasoningEffort !== undefined) {
    body.reasoning_effort = reasoningEffort;
  }

  return body;
}

async function fetchCerebrasWithFallback(
  apiKey: string,
  messages: ChatMessage[],
  options: CerebrasCallOptions,
  stream: boolean
): Promise<{ response: Response; profileUsed: ModelProfileKey; modelUsed: string }> {
  if (!apiKey) {
    throw new Error('Cerebras API key not configured');
  }

  const profilesToTry: ModelProfileKey[] = options.allowFallback === false
    ? [options.profile]
    : [options.profile, getFallbackProfile(options.profile)];

  let lastError = 'Cerebras API error';

  for (let i = 0; i < profilesToTry.length; i++) {
    const profile = profilesToTry[i];
    const spec = MODEL_PROFILES[profile];
    const response = await fetch(CEREBRAS_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      signal: options.signal,
      body: JSON.stringify(buildRequestBody(messages, profile, options, stream)),
    });

    if (response.ok) {
      return { response, profileUsed: profile, modelUsed: spec.id };
    }

    const errorText = await response.text().catch(() => 'Unknown error');
    lastError = `Cerebras API error ${response.status} (${spec.id}): ${errorText.slice(0, 300)}`;

    const hasNext = i < profilesToTry.length - 1;
    if (!hasNext || !isRetryableStatus(response.status)) {
      throw new Error(lastError);
    }
  }

  throw new Error(lastError);
}

/**
 * Standard non-streaming Cerebras completion with automatic fallback.
 */
export async function callCerebras(
  apiKey: string,
  messages: ChatMessage[],
  options: CerebrasCallOptions
): Promise<CerebrasResult> {
  const startedAt = Date.now();
  const { response, profileUsed, modelUsed } = await fetchCerebrasWithFallback(
    apiKey,
    messages,
    options,
    false
  );

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string; type?: string };
  };

  if (data.error) {
    throw new Error(`Cerebras error: ${data.error.message || JSON.stringify(data.error)}`);
  }

  return {
    content: data.choices?.[0]?.message?.content || '',
    modelUsed,
    profileUsed,
    durationMs: Date.now() - startedAt,
  };
}

interface StreamChunk {
  choices?: Array<{ delta?: { content?: string; reasoning?: string } }>;
}

/**
 * Returns only user-visible content from an SSE chunk. Reasoning tokens
 * (`delta.reasoning`, emitted when reasoning_effort is enabled) are ignored.
 */
export function extractContentDelta(payload: string): string {
  const parsed = JSON.parse(payload) as StreamChunk;
  const content = parsed.choices?.[0]?.delta?.content;
  return typeof content === 'string' ? content : '';
}

/**
 * True SSE streaming Cerebras completion with automatic fallback.
 * Calls onDelta for each content delta received.
 */
export async function streamCerebras(
  apiKey: string,
  messages: ChatMessage[],
  options: CerebrasCallOptions,
  onMeta: (meta: { modelUsed: string; profileUsed: ModelProfileKey }) => Promise<void> | void,
  onDelta: (delta: string, accumulated: string) => Promise<void> | void
): Promise<CerebrasResult> {
  const startedAt = Date.now();
  const { response, profileUsed, modelUsed } = await fetchCerebrasWithFallback(
    apiKey,
    messages,
    options,
    true
  );

  await onMeta({ modelUsed, profileUsed });

  if (!response.body) {
    throw new Error('Cerebras stream returned empty body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;

        let delta: string | undefined;
        try {
          delta = extractContentDelta(payload);
        } catch {
          // Ignore malformed keepalive or partial frames
          continue;
        }
        if (delta) {
          accumulated += delta;
          await onDelta(delta, accumulated);
        }
      }
    }

    // Flush any remaining decoder bytes
    const tail = (buffer + decoder.decode()).trim();
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim();
      if (payload && payload !== '[DONE]') {
        let delta: string | undefined;
        try {
          delta = extractContentDelta(payload);
        } catch {
          delta = undefined;
        }
        if (delta) {
          accumulated += delta;
          await onDelta(delta, accumulated);
        }
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  return {
    content: accumulated,
    modelUsed,
    profileUsed,
    durationMs: Date.now() - startedAt,
  };
}
