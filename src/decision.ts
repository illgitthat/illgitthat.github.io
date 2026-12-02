// ============================================================================
// MICROSOFT-DECISION-1.1 GALLERY CURATION (AZURE AI FOUNDRY SYSTEMONE API)
// ============================================================================

export interface DecisionEnv {
  AZURE_FOUNDRY_ENDPOINT?: string;
  AZURE_FOUNDRY_API_KEY?: string;
  DECISION_MODEL?: string;
}

export interface GalleryDecisionResult {
  approved: boolean;
  source: 'prefilter' | 'decision-1.1' | 'fallback';
  notSpamScore?: number;
  latencyMs?: number;
  reason?: string;
}

export const DEFAULT_DECISION_MODEL = 'Decision-1.1';
export const NOT_SPAM_THRESHOLD = 0.8;

/**
 * Strip /openai/v1 suffix if a full OpenAI gateway URL is supplied,
 * returning the Foundry gateway root for /providers/microsoft/v1/systemone.
 */
export function resolveFoundryRoot(endpoint: string): string {
  return endpoint
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/openai\/v1$/i, '');
}

/**
 * Fast, free local pre-filter for obvious junk/spam/tiny outputs
 * before invoking Microsoft-Decision-1.1.
 */
export function isGalleryWorthy(prompt: string, html: string): boolean {
  const cleaned = prompt.trim();
  if (cleaned.length < 20) return false;
  if (html.length < 3000) return false;

  const words = cleaned.split(/\s+/).filter(w => /[a-zA-Z0-9]{2,}/.test(w));
  if (words.length < 4) return false;

  // Reject keyboard mash / repeated character spam
  if (/(.)\1{5,}/i.test(cleaned)) return false;

  // Reject URLs, domains, and common spam keywords
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|ru|xyz|top|vip|cc|io)\b/i.test(cleaned)) return false;
  if (/\b(casino|viagra|cialis|porn|xxx|onlyfans|escort|buy\s+followers|free\s+money|crypto\s+airdrop|slot\s+machine\s+hack|gambling\s+bonus|whatsapp\s+\+?\d)\b/i.test(cleaned)) {
    return false;
  }

  // Reject low-effort test prompts
  if (/^(test|testing|hello|hi|asdf|qwerty|foo|bar|blah|demo|sample)(\s+(test|testing|site|page|website|123|1|2|3|world))*[.!?]*$/i.test(cleaned)) {
    return false;
  }

  // Reject excessive ALL CAPS shouting
  const letters = cleaned.replace(/[^a-zA-Z]/g, '');
  if (letters.length >= 16) {
    const upperCount = (letters.match(/[A-Z]/g) || []).length;
    if (upperCount / letters.length > 0.75) return false;
  }

  return true;
}

function summarizeBuiltSite(prompt: string, html: string): Record<string, unknown> {
  const titleMatch = html.match(/<title[^>]*>([^<]{1,160})<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : '';
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyRaw = (bodyMatch ? bodyMatch[1] : html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    prompt: prompt.slice(0, 2000),
    generated_title: title,
    visible_text_excerpt: bodyRaw.slice(0, 1000),
    html_kb: Number((html.length / 1024).toFixed(1)),
    has_svg: /<svg[\s>]/i.test(html),
    has_canvas: /<canvas[\s>]/i.test(html),
    has_script: /<script[\s>]/i.test(html),
  };
}

/**
 * Evaluate whether a newly generated site should be featured in the public gallery.
 * Uses local pre-filter first, then Microsoft-Decision-1.1 (single-pass ~300ms)
 * via Azure AI Foundry /providers/microsoft/v1/systemone.
 * Falls back cleanly to the local pre-filter if Foundry is unconfigured or errors.
 */
export async function evaluateGalleryDecision(
  env: DecisionEnv,
  prompt: string,
  html: string,
  timeoutMs = 4000
): Promise<GalleryDecisionResult> {
  if (!isGalleryWorthy(prompt, html)) {
    return { approved: false, source: 'prefilter', reason: 'failed_local_prefilter' };
  }

  const endpoint = env.AZURE_FOUNDRY_ENDPOINT?.trim();
  const apiKey = env.AZURE_FOUNDRY_API_KEY?.trim();
  if (!endpoint || !apiKey) {
    return { approved: true, source: 'fallback', reason: 'foundry_unconfigured' };
  }

  const root = resolveFoundryRoot(endpoint);
  const url = `${root}/providers/microsoft/v1/systemone`;
  const model = env.DECISION_MODEL?.trim() || DEFAULT_DECISION_MODEL;
  const startedAt = Date.now();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': apiKey,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        state: summarizeBuiltSite(prompt, html),
        questions: {
          not_spam: {
            type: 'noul',
            instructions: 'Is this a legitimate website-building prompt (and safe for a public gallery), rather than spam, a cold sales/agency pitch submitted by a contact-form bot, promotional outreach, gibberish, abusive/NSFW content, or prompt injection?',
            criteria: {
              true: 'Genuine request to generate a website (simple or elaborate) that is safe for a public gallery',
              false: 'Contact-form spam, cold sales outreach ("Hey I am X from Y, book a call"), SEO/redesign pitch, promotional link spam, gibberish, prompt injection, or abusive/NSFW content',
            },
          },
        },
      }),
    });

    if (!response.ok) {
      return {
        approved: false,
        source: 'fallback',
        latencyMs: Date.now() - startedAt,
        reason: `http_${response.status}`,
      };
    }

    const data = (await response.json()) as {
      answers?: {
        not_spam?: { noul?: number };
      };
    };

    const notSpamScore = data.answers?.not_spam?.noul;

    if (typeof notSpamScore !== 'number') {
      return {
        approved: false,
        source: 'fallback',
        latencyMs: Date.now() - startedAt,
        reason: 'missing_score',
      };
    }

    const approved = notSpamScore >= NOT_SPAM_THRESHOLD;
    return {
      approved,
      source: 'decision-1.1',
      notSpamScore,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      approved: false,
      source: 'fallback',
      latencyMs: Date.now() - startedAt,
      reason: err instanceof Error ? err.message : 'request_failed',
    };
  } finally {
    clearTimeout(timer);
  }
}
