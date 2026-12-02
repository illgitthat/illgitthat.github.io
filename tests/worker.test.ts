import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectBuildStage,
  escapeHtml,
  normalizeHtml,
  parseHtmlResponse,
  repairTruncatedHtml,
  sanitizeHtml,
} from '../src/html.ts';
import { isAllowedOrigin, isGalleryWorthy, resolveModelProfile } from '../src/index.ts';
import { callCerebras, streamCerebras } from '../src/cerebras.ts';
import { evaluateGalleryDecision, resolveFoundryRoot } from '../src/decision.ts';

test('parseHtmlResponse strips markdown fences and surrounding prose', () => {
  const fenced = 'Here is your site:\n```html\n<!DOCTYPE html><html><body>Hi</body></html>\n```\nHope you like it!';
  assert.equal(parseHtmlResponse(fenced), '<!DOCTYPE html><html><body>Hi</body></html>');
});

test('parseHtmlResponse unwraps JSON html payloads', () => {
  const json = JSON.stringify({ html: '<!DOCTYPE html><html><body>JSON</body></html>' });
  assert.equal(parseHtmlResponse(json), '<!DOCTYPE html><html><body>JSON</body></html>');
});

test('sanitizeHtml removes dangerous XSS vectors while preserving inline JS/CSS and image data URIs', () => {
  const dirty = `<!DOCTYPE html><html><head>
    <base href="https://evil.example/">
    <meta http-equiv="refresh" content="0;url=https://evil.example/">
    <style>body { color: #fff; }</style>
  </head><body>
    <button onclick="alert(1)" onmouseover='alert(2)'>Click</button>
    <a href="javascript:alert(3)">Bad Link</a>
    <img src="data:image/svg+xml,<svg></svg>" />
    <img src="data:text/html,<script>alert(4)</script>" />
    <iframe src="https://evil.example"></iframe>
    <script src="https://evil.example/x.js"></script>
    <script>document.querySelector('button').addEventListener('click', () => {});</script>
  </body></html>`;

  const clean = sanitizeHtml(dirty);
  assert.doesNotMatch(clean, /onclick=/i);
  assert.doesNotMatch(clean, /onmouseover=/i);
  assert.doesNotMatch(clean, /javascript:/i);
  assert.doesNotMatch(clean, /data:text\/html/i);
  assert.doesNotMatch(clean, /<iframe/i);
  assert.doesNotMatch(clean, /evil\.example/i);
  assert.doesNotMatch(clean, /<base/i);
  assert.doesNotMatch(clean, /http-equiv="refresh"/i);
  assert.match(clean, /data:image\/svg\+xml/i);
  assert.match(clean, /addEventListener/);
  assert.match(clean, /<style>body \{ color: #fff; \}<\/style>/);
});

test('parseHtmlResponse strips leaked <think> reasoning blocks', () => {
  const raw = '<think>Plan: warm palette, SVG wheel.</think>\n<!DOCTYPE html><html><body>Hi</body></html>';
  assert.equal(parseHtmlResponse(raw), '<!DOCTYPE html><html><body>Hi</body></html>');
});

test('sanitizeHtml strips handler attributes from tags but leaves script and style bodies intact', () => {
  const html = `<div onclick="x()" class="a">t</div><svg/onload=alert(1)><img src=x onerror=alert(1)>
<script>var onScroll=function(){nav.classList.toggle('s', scrollY>10)};</script><style>.on{color:red}</style>`;
  const clean = sanitizeHtml(html);
  assert.doesNotMatch(clean, /onclick|onload|onerror/i);
  assert.match(clean, /<div class="a">t<\/div>/);
  assert.match(clean, /var onScroll=function\(\)\{nav\.classList\.toggle\('s', scrollY>10\)\};/);
  assert.match(clean, /\.on\{color:red\}/);
});

test('repairTruncatedHtml drops an unfinished trailing script and closes the document', () => {
  const truncated = '<!DOCTYPE html><html><head><style>a{}</style></head><body><main>Hi</main><script>const a = [1, 2';
  const repaired = repairTruncatedHtml(truncated);
  assert.doesNotMatch(repaired, /<script/);
  assert.match(repaired, /<main>Hi<\/main>\n<\/body>\n<\/html>$/);

  const openStyle = repairTruncatedHtml('<!DOCTYPE html><html><head><style>body{color:red');
  assert.match(openStyle, /<\/style>/);
  assert.match(openStyle, /<\/html>$/);

  const complete = '<!DOCTYPE html><html><body><script>ok()</script></body></html>';
  assert.equal(repairTruncatedHtml(complete), complete);
});

test('normalizeHtml injects a single render failsafe into the document head', () => {
  const out = normalizeHtml('<!DOCTYPE html><html><head><title>x</title></head><body></body></html>');
  assert.match(out, /<head><style data-gen-failsafe>/);
  assert.equal(normalizeHtml(out).match(/<script data-gen-failsafe>/g)?.length, 1);
});

test('normalizeHtml wraps fragments in a complete HTML5 document', () => {
  const out = normalizeHtml('<main><h1>Hello</h1></main>');
  assert.match(out, /^<!DOCTYPE html>/i);
  assert.match(out, /<main><h1>Hello<\/h1><\/main>/);
});

test('escapeHtml escapes all HTML special characters', () => {
  assert.equal(escapeHtml(`<a href="x" data-x='y'>&`), '&lt;a href=&quot;x&quot; data-x=&#39;y&#39;&gt;&amp;');
});

test('detectBuildStage tracks real HTML streaming phases', () => {
  assert.equal(detectBuildStage('<!DOCTYPE html><head>').stage, 'structure');
  assert.equal(detectBuildStage('<!DOCTYPE html><style>body{}</style>').stage, 'styling');
  assert.equal(detectBuildStage('<!DOCTYPE html><style></style><body><h1>Hi</h1>').stage, 'markup');
  assert.equal(detectBuildStage('<!DOCTYPE html><body><script>const x=1;').stage, 'scripting');
  assert.equal(detectBuildStage('<!DOCTYPE html><body></body></html>').stage, 'finalizing');
});

test('resolveModelProfile and isAllowedOrigin validate inputs strictly', () => {
  assert.equal(resolveModelProfile('fast'), 'fast');
  assert.equal(resolveModelProfile('craft'), 'craft');
  assert.equal(resolveModelProfile('unknown'), 'craft');
  assert.equal(resolveModelProfile(undefined), 'craft');

  assert.equal(isAllowedOrigin(''), true);
  assert.equal(isAllowedOrigin('http://localhost:8787', true), true);
  assert.equal(isAllowedOrigin('http://localhost:8787', false), false);
  assert.equal(isAllowedOrigin('https://adamcbloom.com', false), true);
  assert.equal(isAllowedOrigin('http://adamcbloom.com', false), false);
  assert.equal(isAllowedOrigin('https://sub.adamcbloom.com', false), true);
  assert.equal(isAllowedOrigin('https://eviladamcbloom.com', false), false);
  assert.equal(isAllowedOrigin('https://adamcbloom.com.evil.com', false), false);
});

test('sanitizeHtml preserves quoted attributes containing on*= and strips unquoted external scripts', () => {
  const input = '<div title="click onLoad=fast" class="card" onclick="evil()">Hi</div><script src=https://evil.example/x.js></script >';
  const clean = sanitizeHtml(input);
  assert.match(clean, /title="click onLoad=fast"/);
  assert.match(clean, /class="card"/);
  assert.doesNotMatch(clean, /onclick=/i);
  assert.doesNotMatch(clean, /evil\.example/i);
});

test('streamCerebras propagates onDelta errors instead of swallowing them', async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const sseBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"<!DOCTYPE html>"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"<html></html>"}}]}\n\n'));
      controller.close();
    },
  });

  globalThis.fetch = (async () => new Response(sseBody, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })) as typeof fetch;

  try {
    await assert.rejects(
      () => streamCerebras(
        'test-key',
        [{ role: 'user', content: 'build' }],
        { profile: 'craft', maxTokens: 1000 },
        () => {},
        () => { throw new Error('Client disconnected'); }
      ),
      /Client disconnected/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('isGalleryWorthy keeps real creative prompts and filters spam/junk', () => {
  const richHtml = '<!DOCTYPE html><html><body>' + 'x'.repeat(5000) + '</body></html>';
  assert.equal(
    isGalleryWorthy('An interactive coffee brew ratio calculator with a live SVG flavor wheel', richHtml),
    true
  );
  assert.equal(isGalleryWorthy('test', richHtml), false);
  assert.equal(isGalleryWorthy('hello world test site', richHtml), false);
  assert.equal(isGalleryWorthy('Visit https://spam-casino.xyz for free money bonuses', richHtml), false);
  assert.equal(isGalleryWorthy('aaaaaaaaaaaa make me a website please', richHtml), false);
  assert.equal(isGalleryWorthy('MAKE A WEBSITE FOR MY COOL PROJECT RIGHT NOW', richHtml), false);
  assert.equal(isGalleryWorthy('An interactive solar system orbit explorer on canvas', '<html>too short</html>'), false);
});

test('resolveFoundryRoot strips trailing /openai/v1 cleanly', () => {
  assert.equal(
    resolveFoundryRoot('https://ab-foundry-aigateway.azure-api.net/abloom-eu2-foundry-resource/openai/v1/'),
    'https://ab-foundry-aigateway.azure-api.net/abloom-eu2-foundry-resource'
  );
  assert.equal(
    resolveFoundryRoot('https://ab-foundry-aigateway.azure-api.net/abloom-eu2-foundry-resource'),
    'https://ab-foundry-aigateway.azure-api.net/abloom-eu2-foundry-resource'
  );
});

test('evaluateGalleryDecision calls Microsoft-Decision-1.1 systemone endpoint and applies thresholds', async () => {
  const originalFetch = globalThis.fetch;
  const richHtml = '<!DOCTYPE html><html><head><title>Drum Machine</title></head><body><svg></svg><script></script>' + 'x'.repeat(5000) + '</body></html>';
  let requestedUrl = '';
  let requestedModel = '';
  let requestedKey = '';

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requestedUrl = String(url);
    const headers = init?.headers as Record<string, string>;
    requestedKey = headers?.['api-key'] || '';
    const body = JSON.parse(String(init?.body || '{}')) as { model: string };
    requestedModel = body.model;
    return Response.json({
      answers: {
        not_spam: { type: 'noul', noul: 0.99 },
      },
    });
  }) as typeof fetch;

  try {
    const res = await evaluateGalleryDecision(
      {
        AZURE_FOUNDRY_ENDPOINT: 'https://ab-foundry-aigateway.azure-api.net/abloom-eu2-foundry-resource/openai/v1',
        AZURE_FOUNDRY_API_KEY: 'test-foundry-key',
        DECISION_MODEL: 'Decision-1.1',
      },
      'A tactile browser drum machine and 16-step sequencer with Web Audio',
      richHtml
    );
    assert.equal(requestedUrl, 'https://ab-foundry-aigateway.azure-api.net/abloom-eu2-foundry-resource/providers/microsoft/v1/systemone');
    assert.equal(requestedModel, 'Decision-1.1');
    assert.equal(requestedKey, 'test-foundry-key');
    assert.equal(res.approved, true);
    assert.equal(res.source, 'decision-1.1');
    assert.equal(res.notSpamScore, 0.99);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('evaluateGalleryDecision rejects spam and falls back cleanly on errors', async () => {
  const originalFetch = globalThis.fetch;
  const richHtml = '<!DOCTYPE html><html><head><title>Melotto Group</title></head><body>' + 'x'.repeat(5000) + '</body></html>';

  globalThis.fetch = (async () => Response.json({
    answers: {
      not_spam: { type: 'noul', noul: 0.03 },
    },
  })) as typeof fetch;

  try {
    const rejected = await evaluateGalleryDecision(
      {
        AZURE_FOUNDRY_ENDPOINT: 'https://example.azure-api.net/foundry',
        AZURE_FOUNDRY_API_KEY: 'key',
      },
      'Hey! I am Hannah from Melotto Group. We help businesses redesign their websites and would love to chat.',
      richHtml
    );
    assert.equal(rejected.approved, false);
    assert.equal(rejected.source, 'decision-1.1');

    globalThis.fetch = (async () => new Response('boom', { status: 503 })) as typeof fetch;
    const fallback = await evaluateGalleryDecision(
      {
        AZURE_FOUNDRY_ENDPOINT: 'https://example.azure-api.net/foundry',
        AZURE_FOUNDRY_API_KEY: 'key',
      },
      'An interactive solar system orbit explorer with clickable planets',
      richHtml
    );
    assert.equal(fallback.approved, false);
    assert.equal(fallback.source, 'fallback');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('callCerebras automatically falls back to secondary model on 429', async () => {
  const originalFetch = globalThis.fetch;
  const modelsRequested: string[] = [];

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body || '{}')) as { model: string };
    modelsRequested.push(parsed.model);

    if (modelsRequested.length === 1) {
      return new Response('rate limited', { status: 429 });
    }
    return Response.json({
      choices: [{ message: { content: 'A floating library in the clouds.' } }],
    });
  }) as typeof fetch;

  try {
    const result = await callCerebras('test-key', [{ role: 'user', content: 'idea' }], {
      profile: 'fast',
      maxTokens: 100,
    });
    assert.deepEqual(modelsRequested, ['gpt-oss-120b', 'qwen-3.8-27b']);
    assert.equal(result.modelUsed, 'qwen-3.8-27b');
    assert.equal(result.content, 'A floating library in the clouds.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('streamCerebras streams only content deltas and ignores reasoning deltas', async () => {
  const originalFetch = globalThis.fetch;

  const encoder = new TextEncoder();
  const sseBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning":"Plan the layout first."}}]}\n\n'));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"<!DOCTYPE html>"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"<html><body>OK</body></html>"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });

  globalThis.fetch = (async () => new Response(sseBody, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })) as typeof fetch;

  try {
    const chunks: string[] = [];
    let metaModel = '';
    const result = await streamCerebras(
      'test-key',
      [{ role: 'user', content: 'build' }],
      { profile: 'craft', maxTokens: 1000 },
      (meta) => { metaModel = meta.modelUsed; },
      (delta) => { chunks.push(delta); }
    );

    assert.equal(metaModel, 'qwen-3.8-27b');
    assert.deepEqual(chunks, ['<!DOCTYPE html>', '<html><body>OK</body></html>']);
    assert.equal(result.content, '<!DOCTYPE html><html><body>OK</body></html>');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('callCerebras honors a per-call reasoningEffort override', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<{ reasoning_effort?: string }> = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body || '{}')));
    return Response.json({ choices: [{ message: { content: 'idea' } }] });
  }) as typeof fetch;

  try {
    await callCerebras('test-key', [{ role: 'user', content: 'idea' }], { profile: 'fast', maxTokens: 50 });
    await callCerebras('test-key', [{ role: 'user', content: 'idea' }], {
      profile: 'fast',
      maxTokens: 50,
      reasoningEffort: 'low',
    });
    assert.equal(bodies[0].reasoning_effort, 'medium');
    assert.equal(bodies[1].reasoning_effort, 'low');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
