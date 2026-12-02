import {
  APP_SHELL_CSP,
  CREATIVE_DIRECTIONS,
  DEFAULT_MODEL_PROFILE,
  EPHEMERAL_SITE_TTL_SECONDS,
  GENERATED_SITE_CSP,
  GALLERY_INDEX_KEY,
  BUILD_MAX_TOKENS,
  MAX_GALLERY_SIZE,
  MODEL_PROFILES,
  RATE_LIMIT_CONFIG,
  SCREENSHOT_PREFIX,
  SCREENSHOT_PROPAGATION_DELAY_MS,
  SITE_TTL_SECONDS,
  SURPRISE_DOMAINS,
  SYSTEM_PROMPTS,
  type ModelProfileKey,
} from './constants.ts';
import { callCerebras, streamCerebras } from './cerebras.ts';
import { evaluateGalleryDecision, isGalleryWorthy } from './decision.ts';
import { detectBuildStage, escapeHtml, normalizeHtml, parseHtmlResponse } from './html.ts';

export { isGalleryWorthy };

interface Env {
  ASSETS: Fetcher;
  ENVIRONMENT: string;
  CEREBRAS_API_KEY: string;
  AZURE_FOUNDRY_ENDPOINT?: string;
  AZURE_FOUNDRY_API_KEY?: string;
  DECISION_MODEL?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  SITES: KVNamespace;
  SCREENSHOTS: R2Bucket;
  RATE_LIMIT: KVNamespace;
}

interface GalleryEntry {
  siteId: string;
  prompt: string;
  createdAt: number;
  screenshotUrl?: string;
  modelUsed?: string;
}

export function resolveModelProfile(requested?: unknown): ModelProfileKey {
  if (requested === 'fast' || requested === 'craft') {
    return requested;
  }
  return DEFAULT_MODEL_PROFILE;
}

function normalizePromptKey(prompt: string): string {
  return prompt.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120);
}

export function isAllowedOrigin(origin: string, allowLocalhost = true): boolean {
  if (!origin) return true;
  if (allowLocalhost && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    return true;
  }
  return /^https:\/\/([a-z0-9-]+\.)?adamcbloom\.com$/.test(origin);
}

function isLocalDevRequest(request: Request, env?: Env): boolean {
  const host = new URL(request.url).hostname;
  return env?.ENVIRONMENT !== 'production' || host === 'localhost' || host === '127.0.0.1';
}

function getCorsHeaders(request: Request, allowLocalhost = true): Record<string, string> {
  const origin = request.headers.get('Origin') || '';

  if (origin && isAllowedOrigin(origin, allowLocalhost)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
  }

  // No Origin header (non-browser or same-origin) or disallowed origin
  return {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Create a JSON response with CORS headers
 */
function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(data, {
    status,
    headers: { ...getSecurityHeaders(), ...extraHeaders },
  });
}

/**
 * Create a JSON response with request-specific CORS headers
 */
function jsonResponseWithCors(request: Request, data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(data, {
    status,
    headers: { ...getCorsHeaders(request), ...getSecurityHeaders(), ...extraHeaders },
  });
}

function getSecurityHeaders(): Record<string, string> {
  return {
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'X-Content-Type-Options': 'nosniff',
  };
}

// ============================================================================
// STRUCTURED LOGGING
// ============================================================================

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface LogContext {
  [key: string]: unknown;
}

const logger = {
  _format(level: LogLevel, component: string, message: string, context?: LogContext): string {
    const timestamp = new Date().toISOString();
    const contextStr = context ? ` ${JSON.stringify(context)}` : '';
    return `[${timestamp}] [${level.toUpperCase()}] [${component}] ${message}${contextStr}`;
  },

  debug(component: string, message: string, context?: LogContext): void {
    console.log(this._format('debug', component, message, context));
  },

  info(component: string, message: string, context?: LogContext): void {
    console.log(this._format('info', component, message, context));
  },

  warn(component: string, message: string, context?: LogContext): void {
    console.warn(this._format('warn', component, message, context));
  },

  error(component: string, message: string, context?: LogContext): void {
    console.error(this._format('error', component, message, context));
  },
};

// ============================================================================
// RATE LIMITING
// ============================================================================

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

function getRateLimitHeaders(rateLimit: RateLimitResult): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(RATE_LIMIT_CONFIG.MAX_REQUESTS),
    'X-RateLimit-Remaining': String(Math.max(0, rateLimit.remaining)),
    'X-RateLimit-Reset': String(rateLimit.resetAt),
  };
}

/**
 * Check and increment rate limit for an IP address
 * Uses KV with TTL for automatic expiration
 */
async function checkRateLimit(env: Env, ip: string): Promise<RateLimitResult> {
  if (!env.RATE_LIMIT) {
    // Rate limiting not configured, allow all requests
    return { allowed: true, remaining: RATE_LIMIT_CONFIG.MAX_REQUESTS, resetAt: 0 };
  }

  const key = `${RATE_LIMIT_CONFIG.KEY_PREFIX}${ip}`;
  const now = Math.floor(Date.now() / 1000);

  try {
    const data = await env.RATE_LIMIT.get(key);
    let count = 0;
    let windowStart = now;

    if (data) {
      const parsed = JSON.parse(data) as { count: number; windowStart: number };
      // Check if we're still in the same window
      if (now - parsed.windowStart < RATE_LIMIT_CONFIG.WINDOW_SECONDS) {
        count = parsed.count;
        windowStart = parsed.windowStart;
      }
    }

    const resetAt = windowStart + RATE_LIMIT_CONFIG.WINDOW_SECONDS;
    const remaining = Math.max(0, RATE_LIMIT_CONFIG.MAX_REQUESTS - count - 1);

    if (count >= RATE_LIMIT_CONFIG.MAX_REQUESTS) {
      logger.warn('RateLimit', 'Rate limit exceeded', { ip: ip.slice(0, 10) + '...', count });
      return { allowed: false, remaining: 0, resetAt };
    }

    // Increment counter
    await env.RATE_LIMIT.put(
      key,
      JSON.stringify({ count: count + 1, windowStart }),
      { expirationTtl: RATE_LIMIT_CONFIG.WINDOW_SECONDS }
    );

    return { allowed: true, remaining, resetAt };
  } catch (error) {
    // On error, allow the request but log the issue
    logger.error('RateLimit', 'Failed to check rate limit', {
      error: error instanceof Error ? error.message : 'Unknown'
    });
    return { allowed: true, remaining: RATE_LIMIT_CONFIG.MAX_REQUESTS, resetAt: 0 };
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const isApiRequest = url.pathname.startsWith('/api/');
    const allowLocal = isLocalDevRequest(request, env);

    if (origin && !isAllowedOrigin(origin, allowLocal) && (isApiRequest || request.method === 'OPTIONS')) {
      return new Response('Forbidden', {
        status: 403,
        headers: getSecurityHeaders(),
      });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { ...getCorsHeaders(request, allowLocal), ...getSecurityHeaders() } });
    }

    // Serve stored sites at /site/:id
    const siteMatch = url.pathname.match(/^\/site\/([a-zA-Z0-9]+)$/);
    if (siteMatch) {
      return handleSiteView(siteMatch[1], env);
    }

    const screenshotMatch = url.pathname.match(/^\/screenshot\/([a-zA-Z0-9]+\.png)$/);
    if (screenshotMatch) {
      return handleScreenshotView(screenshotMatch[1], env);
    }

    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, url, ctx);
    }

    const assetResponse = await env.ASSETS.fetch(request);
    const headers = new Headers(assetResponse.headers);
    Object.entries(getSecurityHeaders()).forEach(([k, v]) => headers.set(k, v));
    const contentType = headers.get('Content-Type') || '';
    if (contentType.includes('text/html') && (url.pathname === '/' || url.pathname === '/index.html')) {
      headers.set('Content-Security-Policy', APP_SHELL_CSP);
      headers.set('X-Frame-Options', 'DENY');
    }
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};

async function handleApi(
  request: Request,
  env: Env,
  url: URL,
  ctx: ExecutionContext
): Promise<Response> {
  if (url.pathname === '/api/health') {
    return jsonResponseWithCors(request, { status: 'ok', models: MODEL_PROFILES });
  }

  if (url.pathname === '/api/build' && request.method === 'POST') {
    return handleBuild(request, env, ctx);
  }

  if (url.pathname === '/api/build-stream' && request.method === 'POST') {
    return handleBuildStream(request, env, ctx);
  }

  if (url.pathname === '/api/surprise' && request.method === 'POST') {
    return handleSurprise(request, env);
  }

  if (url.pathname === '/api/gallery' && request.method === 'GET') {
    return handleGallery(request, env);
  }

  const screenshotStatusMatch = url.pathname.match(/^\/api\/screenshot-status\/([a-zA-Z0-9]+)$/);
  if (screenshotStatusMatch && request.method === 'GET') {
    return handleScreenshotStatus(request, screenshotStatusMatch[1], env);
  }

  return jsonResponseWithCors(request, { error: 'Not found' }, 404);
}

function classifyAiError(errorMessage: string): string {
  const lower = errorMessage.toLowerCase();
  if (errorMessage.includes('429') || lower.includes('rate')) {
    return 'The builder is busy right now. Please try again in a moment.';
  }
  if (errorMessage.includes('503') || errorMessage.includes('502') || errorMessage.includes('504') || lower.includes('busy')) {
    return 'The AI service is temporarily unavailable. Please try again shortly.';
  }
  return 'AI service error. Please try again.';
}

async function handleBuild(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateLimit = await checkRateLimit(env, clientIp);
  const rateLimitHeaders = getRateLimitHeaders(rateLimit);

  if (!rateLimit.allowed) {
    const retryAfter = Math.max(1, rateLimit.resetAt - Math.floor(Date.now() / 1000));
    return jsonResponseWithCors(
      request,
      {
        error: 'Rate limit exceeded. Please wait before making more requests.',
        retryAfter,
      },
      429,
      {
        'Retry-After': String(retryAfter),
        ...rateLimitHeaders,
      }
    );
  }

  let body: { prompt?: string; model?: string };
  try {
    body = (await request.json()) as { prompt?: string; model?: string };
  } catch {
    return jsonResponseWithCors(request, { error: 'Invalid JSON body' }, 400, rateLimitHeaders);
  }

  const prompt = body.prompt?.trim();
  if (!prompt) {
    return jsonResponseWithCors(request, { error: 'Prompt required' }, 400, rateLimitHeaders);
  }

  if (prompt.length > 2000) {
    return jsonResponseWithCors(request, { error: 'Prompt too long' }, 400, rateLimitHeaders);
  }

  const profile = resolveModelProfile(body.model);
  const messages = [
    { role: 'system' as const, content: SYSTEM_PROMPTS.BUILD },
    { role: 'user' as const, content: buildUserMessage(prompt) },
  ];

  let html = '';
  let modelUsed = '';
  let durationMs = 0;

  try {
    logger.info('Build', 'Starting generation', { profile, promptPreview: prompt.slice(0, 100) });
    const result = await callCerebras(env.CEREBRAS_API_KEY, messages, {
      profile,
      maxTokens: BUILD_MAX_TOKENS,
    });
    html = parseHtmlResponse(result.content);
    modelUsed = result.modelUsed;
    durationMs = result.durationMs;
    logger.info('Build', 'Generated HTML', { length: html.length, modelUsed, durationMs });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Build', 'Generation failed', { error: errorMessage });
    return jsonResponseWithCors(request, { error: classifyAiError(errorMessage) }, 502, rateLimitHeaders);
  }

  html = html.trim();

  if (!html) {
    logger.error('Build', 'Empty response from AI - raw content was empty after parsing');
    return jsonResponseWithCors(request, { error: 'Empty response from AI. Please try again.' }, 502, rateLimitHeaders);
  }

  const normalizedHtml = normalizeHtml(html);

  const siteId = generateSiteId();
  const decision = await evaluateGalleryDecision(env, prompt, normalizedHtml);
  const galleryEligible = decision.approved;
  logger.info('GalleryGate', 'Evaluated build', {
    siteId,
    approved: decision.approved,
    source: decision.source,
    notSpamScore: decision.notSpamScore,
    latencyMs: decision.latencyMs,
    reason: decision.reason,
  });
  try {
    // Gallery-worthy sites persist until evicted by rolling delete; ephemeral ones expire in 24h
    const sitePutOptions = galleryEligible ? undefined : { expirationTtl: EPHEMERAL_SITE_TTL_SECONDS };
    await Promise.all([
      env.SITES.put(siteId, normalizedHtml, sitePutOptions),
      env.SITES.put(`prompt:${siteId}`, prompt, { expirationTtl: SITE_TTL_SECONDS * 7 }),
    ]);

    if (galleryEligible) {
      await addToGalleryIndex(env, {
        siteId,
        prompt,
        createdAt: Date.now(),
        modelUsed,
      });
    }
  } catch {
    return jsonResponseWithCors(request, { html: normalizedHtml, modelUsed, durationMs }, 200, rateLimitHeaders);
  }

  const shareUrl = `/site/${siteId}`;
  if (galleryEligible) {
    const origin = new URL(request.url).origin;
    ctx.waitUntil(
      generateScreenshotAndStore({
        env,
        siteId,
        origin,
        html: normalizedHtml,
      })
    );
  }
  return jsonResponseWithCors(
    request,
    { html: normalizedHtml, shareUrl, siteId, modelUsed, durationMs, galleryEligible },
    200,
    rateLimitHeaders
  );
}

/**
 * True SSE stream-based build endpoint.
 * Streams live tokens and detected build stages directly from Cerebras.
 */
async function handleBuildStream(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateLimit = await checkRateLimit(env, clientIp);
  const rateLimitHeaders = getRateLimitHeaders(rateLimit);

  if (!rateLimit.allowed) {
    const retryAfter = Math.max(1, rateLimit.resetAt - Math.floor(Date.now() / 1000));
    return jsonResponseWithCors(
      request,
      {
        error: 'Rate limit exceeded. Please wait before making more requests.',
        retryAfter,
      },
      429,
      {
        'Retry-After': String(retryAfter),
        ...rateLimitHeaders,
      }
    );
  }

  let body: { prompt?: string; model?: string };
  try {
    body = (await request.json()) as { prompt?: string; model?: string };
  } catch {
    return jsonResponseWithCors(request, { error: 'Invalid JSON body' }, 400, rateLimitHeaders);
  }

  const prompt = body.prompt?.trim();
  if (!prompt) {
    return jsonResponseWithCors(request, { error: 'Prompt required' }, 400, rateLimitHeaders);
  }

  if (prompt.length > 2000) {
    return jsonResponseWithCors(request, { error: 'Prompt too long' }, 400, rateLimitHeaders);
  }

  const profile = resolveModelProfile(body.model);
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  let streamClosed = false;

  const sendEvent = async (event: string, data: unknown) => {
    if (streamClosed) return;
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    try {
      await writer.write(encoder.encode(message));
    } catch {
      streamClosed = true;
      throw new Error('Client disconnected');
    }
  };

  ctx.waitUntil((async () => {
    try {
      await sendEvent('progress', {
        stage: 'connecting',
        message: 'Connecting to Cerebras...',
        progress: 6,
      });

      const messages = [
        { role: 'system' as const, content: SYSTEM_PROMPTS.BUILD },
        { role: 'user' as const, content: buildUserMessage(prompt) },
      ];

      logger.info('BuildStream', 'Starting streaming generation', { profile, promptPreview: prompt.slice(0, 100) });

      let pendingDelta = '';
      let lastFlushAt = 0;

      const flushChunk = async (accumulated: string, force = false) => {
        const now = Date.now();
        if (!force && pendingDelta.length < 180 && now - lastFlushAt < 85) {
          return;
        }
        if (!pendingDelta) return;

        const delta = pendingDelta;
        pendingDelta = '';
        lastFlushAt = now;

        const stageInfo = detectBuildStage(accumulated);
        await sendEvent('chunk', {
          delta,
          bytes: accumulated.length,
          stage: stageInfo.stage,
          message: stageInfo.message,
          progress: stageInfo.progress,
        });
      };

      const result = await streamCerebras(
        env.CEREBRAS_API_KEY,
        messages,
        {
          profile,
          maxTokens: BUILD_MAX_TOKENS,
          signal: request.signal,
        },
        async ({ modelUsed, profileUsed }) => {
          await sendEvent('start', {
            modelUsed,
            modelLabel: MODEL_PROFILES[profileUsed].label,
            profileUsed,
          });
        },
        async (delta, accumulated) => {
          pendingDelta += delta;
          await flushChunk(accumulated, false);
        }
      );

      await flushChunk(result.content, true);

      const parsed = parseHtmlResponse(result.content);
      const html = parsed.trim();

      if (!html) {
        await sendEvent('error', { error: 'Empty response from AI. Please try again.' });
        return;
      }

      const normalizedHtml = normalizeHtml(html);

      await sendEvent('progress', {
        stage: 'storing',
        message: 'Publishing live preview...',
        progress: 96,
      });

      const siteId = generateSiteId();
      const decision = await evaluateGalleryDecision(env, prompt, normalizedHtml);
      const galleryEligible = decision.approved;
      logger.info('GalleryGate', 'Evaluated streamed build', {
        siteId,
        approved: decision.approved,
        source: decision.source,
        notSpamScore: decision.notSpamScore,
        latencyMs: decision.latencyMs,
        reason: decision.reason,
      });
      let shareUrl: string | undefined;

      try {
        const sitePutOptions = galleryEligible ? undefined : { expirationTtl: EPHEMERAL_SITE_TTL_SECONDS };
        await Promise.all([
          env.SITES.put(siteId, normalizedHtml, sitePutOptions),
          env.SITES.put(`prompt:${siteId}`, prompt, { expirationTtl: SITE_TTL_SECONDS * 7 }),
        ]);

        if (galleryEligible) {
          await addToGalleryIndex(env, {
            siteId,
            prompt,
            createdAt: Date.now(),
            modelUsed: result.modelUsed,
          });
        }

        shareUrl = `/site/${siteId}`;
        if (galleryEligible) {
          const origin = new URL(request.url).origin;
          ctx.waitUntil(generateScreenshotAndStore({ env, siteId, origin, html: normalizedHtml }));
        }
      } catch (storageError) {
        logger.warn('BuildStream', 'KV storage failed, returning HTML without share link', {
          error: storageError instanceof Error ? storageError.message : 'Unknown',
        });
      }

      await sendEvent('complete', {
        html: normalizedHtml,
        shareUrl,
        siteId: shareUrl ? siteId : undefined,
        galleryEligible,
        modelUsed: result.modelUsed,
        modelLabel: MODEL_PROFILES[result.profileUsed].label,
        durationMs: result.durationMs,
      });
    } catch (error) {
      if (streamClosed || request.signal.aborted) {
        logger.info('BuildStream', 'Client disconnected mid-stream');
        return;
      }
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('BuildStream', 'Generation failed', { error: errorMessage });
      try {
        await sendEvent('error', { error: classifyAiError(errorMessage) });
      } catch {
        // Stream already closed
      }
    } finally {
      if (!streamClosed) {
        await writer.close().catch(() => {});
      }
    }
  })());

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      ...getCorsHeaders(request),
      ...getSecurityHeaders(),
      ...rateLimitHeaders,
    },
  });
}

async function handleSurprise(request: Request, env: Env): Promise<Response> {
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateLimit = await checkRateLimit(env, clientIp);
  const rateLimitHeaders = getRateLimitHeaders(rateLimit);

  if (!rateLimit.allowed) {
    const retryAfter = Math.max(1, rateLimit.resetAt - Math.floor(Date.now() / 1000));
    return jsonResponseWithCors(
      request,
      {
        error: 'Rate limit exceeded. Please wait before making more requests.',
        retryAfter,
      },
      429,
      {
        'Retry-After': String(retryAfter),
        ...rateLimitHeaders,
      }
    );
  }

  const messages = [
    { role: 'system' as const, content: SYSTEM_PROMPTS.SURPRISE },
    {
      role: 'user' as const,
      content: `Generate a fresh, surprising website idea for me to build right now. Draw inspiration from this domain: ${pickSurpriseDomain()}.`,
    },
  ];

  try {
    const result = await callCerebras(env.CEREBRAS_API_KEY, messages, {
      profile: 'fast',
      // Reasoning tokens share the completion budget, so keep effort low and leave headroom.
      maxTokens: 1200,
      reasoningEffort: 'low',
      temperature: 1.1,
    });
    return jsonResponseWithCors(
      request,
      { idea: result.content.trim(), modelUsed: result.modelUsed },
      200,
      rateLimitHeaders
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Surprise', 'Generation failed', { error: errorMessage });
    return jsonResponseWithCors(request, { error: 'Could not generate idea. Try again!' }, 502, rateLimitHeaders);
  }
}

function pickSurpriseDomain(): string {
  return SURPRISE_DOMAINS[Math.floor(Math.random() * SURPRISE_DOMAINS.length)];
}

export function pickCreativeDirection(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return CREATIVE_DIRECTIONS[bytes[0] % CREATIVE_DIRECTIONS.length];
}

export function buildUserMessage(prompt: string, direction = pickCreativeDirection()): string {
  return `Client brief:\n---\n${prompt}\n---\n\nCreative direction seed (adapt boldly unless the client brief explicitly specifies a different palette or mood — NEVER fall back to generic beige + italic serif):\n${direction}\n\nChoose the right archetype for this brief, draw its centerpiece visual for real in SVG/Canvas, wire every interaction with addEventListener, and output the complete, finished HTML document now.`;
}

async function handleSiteView(siteId: string, env: Env): Promise<Response> {
  const html = await env.SITES.get(siteId);
  if (!html) {
    // Check if we have the original prompt stored for regeneration
    const storedPrompt = await env.SITES.get(`prompt:${siteId}`);
    const encodedPrompt = storedPrompt ? encodeURIComponent(storedPrompt) : '';

    const expiredHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <title>Site expired — Adam Bloom</title>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f6f3ec">
  <style>
    :root {
      --bg: #f6f3ec;
      --surface: #fbf9f4;
      --ink: #171614;
      --muted: #5e5a52;
      --border: #dcd6ca;
      --accent: #171614;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--ink);
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: clamp(1.25rem, 4vw, 3rem);
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    main { max-width: 34rem; width: 100%; }
    .eyebrow {
      font-family: ui-monospace, "SF Mono", Menlo, monospace;
      font-size: 0.72rem;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      color: var(--muted);
      padding-bottom: 1rem;
      margin-bottom: 1.5rem;
      border-bottom: 1px solid var(--border);
    }
    h1 {
      font-family: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
      font-weight: 400;
      font-size: clamp(2.2rem, 6vw, 3.2rem);
      line-height: 1.05;
      letter-spacing: -0.02em;
      margin-bottom: 0.9rem;
    }
    p { color: var(--muted); font-size: 1rem; }
    .prompt-preview {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 1.1rem 1.25rem;
      margin: 1.75rem 0;
      font-family: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
      font-size: 1.05rem;
      font-style: italic;
      color: var(--ink);
      line-height: 1.5;
    }
    .prompt-preview strong {
      display: block;
      margin-bottom: 0.5rem;
      font-family: ui-monospace, "SF Mono", Menlo, monospace;
      font-style: normal;
      font-weight: 500;
      font-size: 0.68rem;
      text-transform: uppercase;
      letter-spacing: 0.16em;
      color: var(--muted);
    }
    .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 1.25rem; margin-top: 1.75rem; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 44px;
      background: var(--accent);
      color: var(--bg);
      font-weight: 500;
      font-size: 0.92rem;
      padding: 0.75rem 1.4rem;
      border-radius: 999px;
      text-decoration: none;
      transition: transform 0.2s ease, background-color 0.2s ease;
    }
    .btn:hover { background: #2c2a26; transform: translateY(-1px); }
    .link {
      color: var(--ink);
      font-size: 0.92rem;
      text-decoration: underline;
      text-decoration-color: var(--border);
      text-underline-offset: 4px;
      transition: text-decoration-color 0.2s ease;
    }
    .link:hover { text-decoration-color: var(--ink); }
    a:focus-visible { outline: 2px solid var(--ink); outline-offset: 3px; }
    @media (prefers-reduced-motion: reduce) { .btn, .link { transition: none; } .btn:hover { transform: none; } }
  </style>
</head>
<body>
  <main>
    <p class="eyebrow">Error 404 · Site rotated out</p>
    <h1>This site has expired.</h1>
    <p>Generated sites rotate out as newer creations arrive.</p>
    ${storedPrompt ? `
    <div class="prompt-preview">
      <strong>Original prompt</strong>
      ${escapeHtml(storedPrompt.slice(0, 240))}${storedPrompt.length > 240 ? '…' : ''}
    </div>
    <div class="actions">
      <a href="/?prompt=${encodedPrompt}" class="btn">Regenerate this prompt &rarr;</a>
      <a href="/" class="link">Or build something new</a>
    </div>
    ` : `
    <div class="actions">
      <a href="/" class="btn">Create a new site &rarr;</a>
    </div>
    `}
  </main>
</body>
</html>`;

    return new Response(expiredHtml, {
      status: 404,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        ...getSecurityHeaders(),
      },
    });
  }
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': GENERATED_SITE_CSP,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'public, max-age=3600',
      ...getSecurityHeaders(),
    }
  });
}

async function handleScreenshotView(key: string, env: Env): Promise<Response> {
  const object = await env.SCREENSHOTS.get(`${SCREENSHOT_PREFIX}${key}`);
  if (!object) {
    return new Response('Not found', { status: 404 });
  }

  const headers = new Headers();
  headers.set('Content-Type', object.httpMetadata?.contentType || 'image/png');
  headers.set('Cache-Control', 'public, max-age=2592000, immutable'); // 30 days, immutable content
  Object.entries(getSecurityHeaders()).forEach(([keyName, value]) => headers.set(keyName, value));

  return new Response(object.body, { headers });
}

async function handleScreenshotStatus(request: Request, siteId: string, env: Env): Promise<Response> {
  try {
    // Check if R2 bucket is available (might not be in dev mode)
    if (!env.SCREENSHOTS) {
      logger.info('ScreenshotStatus', 'R2 bucket not available');
      return jsonResponseWithCors(request, { ready: false, reason: 'storage_unavailable' });
    }

    const screenshotKey = `${SCREENSHOT_PREFIX}${siteId}.png`;
    const object = await env.SCREENSHOTS.head(screenshotKey);

    if (object) {
      logger.info('ScreenshotStatus', 'Found screenshot', { siteId });
      return jsonResponseWithCors(request, { ready: true, screenshotUrl: `/screenshot/${siteId}.png` });
    }

    logger.debug('ScreenshotStatus', 'Screenshot not ready', { siteId });
    return jsonResponseWithCors(request, { ready: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown';
    logger.error('ScreenshotStatus', 'Error checking status', { siteId, error: message });
    return jsonResponseWithCors(request, { ready: false, error: 'Screenshot status unavailable' });
  }
}

async function handleGallery(request: Request, env: Env): Promise<Response> {
  const cacheHeaders = { 'Cache-Control': 'public, max-age=30, stale-while-revalidate=60' };
  try {
    const indexJson = await env.SITES.get(GALLERY_INDEX_KEY);
    if (!indexJson) {
      return jsonResponseWithCors(request, { sites: [] }, 200, cacheHeaders);
    }

    const entries: GalleryEntry[] = JSON.parse(indexJson);
    return jsonResponseWithCors(request, { sites: entries }, 200, cacheHeaders);
  } catch {
    return jsonResponseWithCors(request, { sites: [] }, 200, cacheHeaders);
  }
}

async function addToGalleryIndex(env: Env, entry: GalleryEntry): Promise<void> {
  try {
    const indexJson = await env.SITES.get(GALLERY_INDEX_KEY);
    let entries: GalleryEntry[] = indexJson ? JSON.parse(indexJson) : [];

    // Deduplicate identical prompts in the gallery listing only (keep prior share links alive)
    const newKey = normalizePromptKey(entry.prompt);
    entries = entries.filter(existing => normalizePromptKey(existing.prompt) !== newKey);

    // Add new entry at the beginning
    entries.unshift(entry);

    // Identify entries rotated out beyond MAX_GALLERY_SIZE
    const evictedEntries = entries.slice(MAX_GALLERY_SIZE);

    // Keep only the most recent entries
    entries = entries.slice(0, MAX_GALLERY_SIZE);

    // Store index permanently (rolling delete manages size)
    await env.SITES.put(GALLERY_INDEX_KEY, JSON.stringify(entries));

    // Clean up evicted site HTML and R2 screenshots; keep prompt:${id} for 404 regeneration recovery
    for (const old of evictedEntries) {
      try {
        await Promise.all([
          env.SITES.delete(old.siteId),
          env.SCREENSHOTS?.delete(`${SCREENSHOT_PREFIX}${old.siteId}.png`),
        ]);
        logger.info('Gallery', 'Cleaned up evicted entry', { siteId: old.siteId });
      } catch {
        // Best effort cleanup
      }
    }
  } catch {
    // Silently fail - gallery is non-critical
  }
}

async function updateGalleryScreenshot(env: Env, siteId: string, screenshotUrl: string): Promise<void> {
  try {
    const indexJson = await env.SITES.get(GALLERY_INDEX_KEY);
    if (!indexJson) {
      logger.info('Gallery', 'No index found when updating screenshot');
      return;
    }

    const entries: GalleryEntry[] = JSON.parse(indexJson);
    const updated = entries.map(entry =>
      entry.siteId === siteId ? { ...entry, screenshotUrl } : entry
    );

    await env.SITES.put(GALLERY_INDEX_KEY, JSON.stringify(updated));
    logger.info('Gallery', 'Updated screenshot URL', { siteId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown';
    logger.error('Gallery', 'Failed to update screenshot URL', { error: message });
  }
}

/**
 * Attempt to take a screenshot directly from HTML with retry logic and exponential backoff.
 * Passing HTML avoids Cloudflare KV propagation races (no 404 screenshots cached in R2).
 */
async function takeScreenshotWithRetry(
  apiUrl: string,
  html: string,
  apiToken: string,
  maxRetries = 3
): Promise<ArrayBuffer | null> {
  const baseDelayMs = 1000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info('Screenshot', `Attempt ${attempt}/${maxRetries}`, { htmlBytes: html.length });

      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiToken}`,
        },
        body: JSON.stringify({
          html,
          viewport: { width: 720, height: 450 },
          screenshotOptions: { fullPage: false },
          gotoOptions: {
            waitUntil: 'networkidle0',
          },
          waitForTimeout: 300,
        }),
      });

      if (response.ok) {
        return await response.arrayBuffer();
      }

      const errorText = await safeResponseText(response);
      logger.warn('Screenshot', `Attempt ${attempt} failed`, {
        status: response.status,
        error: errorText.slice(0, 200)
      });

      if (response.status < 500) {
        logger.error('Screenshot', 'Non-retryable error', { status: response.status });
        return null;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.warn('Screenshot', `Attempt ${attempt} threw error`, { error: message });
    }

    if (attempt < maxRetries) {
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      logger.info('Screenshot', `Retrying in ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  logger.error('Screenshot', 'All retry attempts exhausted');
  return null;
}

async function generateScreenshotAndStore(params: {
  env: Env;
  siteId: string;
  origin: string;
  html?: string;
}): Promise<void> {
  const { env, siteId, origin, html } = params;

  if (origin.includes('localhost') || origin.includes('127.0.0.1')) {
    logger.info('Screenshot', 'Skipping - localhost dev mode');
    return;
  }

  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
    logger.warn('Screenshot', 'Missing Cloudflare Browser Rendering credentials');
    return;
  }

  const siteHtml = html || (await env.SITES.get(siteId));
  if (!siteHtml) {
    logger.error('Screenshot', 'Site HTML unavailable, skipping screenshot', { siteId });
    return;
  }

  const apiUrl = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/browser-rendering/screenshot`;
  const imageBuffer = await takeScreenshotWithRetry(apiUrl, siteHtml, env.CLOUDFLARE_API_TOKEN);

  if (!imageBuffer) {
    logger.error('Screenshot', 'Failed to capture screenshot after retries', { siteId });
    return;
  }

  try {
    // Only store if site is still in the gallery index
    const indexJson = await env.SITES.get(GALLERY_INDEX_KEY);
    const entries: GalleryEntry[] = indexJson ? JSON.parse(indexJson) : [];
    if (!entries.some(e => e.siteId === siteId)) {
      logger.info('Screenshot', 'Site no longer in gallery index, skipping R2 write', { siteId });
      return;
    }

    const screenshotKey = `${SCREENSHOT_PREFIX}${siteId}.png`;
    logger.info('Screenshot', 'Storing screenshot', { siteId, size: imageBuffer.byteLength });
    await env.SCREENSHOTS.put(screenshotKey, imageBuffer, {
      httpMetadata: { contentType: 'image/png' },
    });
    logger.info('Screenshot', 'Successfully stored screenshot', { siteId });
    await updateGalleryScreenshot(env, siteId, `/screenshot/${siteId}.png`);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Screenshot', 'Failed to store screenshot', { error: message });
  }
}

function generateSiteId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 8);
}

async function safeResponseText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return 'Unknown error';
  }
}
