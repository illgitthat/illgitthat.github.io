// Adam Bloom — Live AI Website Playground
// Pure vanilla ES module: zero dependencies, real-time Cerebras SSE streaming

const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// ============================================================================
// THEME TOGGLE (LIGHT DEFAULT, CRISP DARK OPTION)
// ============================================================================

const themeToggle = document.getElementById('theme-toggle');
function getSavedTheme() {
  try {
    return localStorage.getItem('theme');
  } catch {
    return null;
  }
}

const initialTheme = getSavedTheme()
  || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.dataset.theme = initialTheme;
const initialMetaTheme = document.querySelector('meta[name="theme-color"]');
if (initialMetaTheme) initialMetaTheme.setAttribute('content', initialTheme === 'dark' ? '#0a0a0b' : '#ffffff');

themeToggle.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem('theme', next);
  } catch {
    // ignore storage restrictions
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', next === 'dark' ? '#0a0a0b' : '#ffffff');
});

// ============================================================================
// DOM REFERENCES & STATE
// ============================================================================

const form = document.getElementById('brief-form');
const promptInput = document.getElementById('prompt');
const charCount = document.getElementById('char-count');
const clearBtn = document.getElementById('clear-prompt-btn');
const surpriseBtn = document.getElementById('surprise-btn');
const generateBtn = document.getElementById('generate-btn');
const generateBtnText = generateBtn.querySelector('.cta-text');
const chips = document.querySelectorAll('[data-prompt]');

const statusPanel = document.getElementById('status-panel');
const statusText = document.getElementById('status-text');
const statusStep = document.getElementById('status-step');
const statusProgress = document.getElementById('status-progress');
const statusProgressBar = document.getElementById('status-progress-bar');
const statusMetrics = document.getElementById('status-metrics');
const liveCodeToggle = document.getElementById('live-code-toggle');
const liveCodeDrawer = document.getElementById('live-code-drawer');
const liveCodeOutput = document.getElementById('live-code-output');

const previewSection = document.getElementById('preview');
const previewFrame = document.getElementById('preview-frame');
const previewStage = document.getElementById('preview-stage');
const previewPlaceholder = document.getElementById('preview-placeholder');
const previewUrlDisplay = document.getElementById('preview-url-display');
const previewBuildMeta = document.getElementById('preview-build-meta');
const previewLink = document.getElementById('preview-link');
const shareBtn = document.getElementById('share-btn');
const downloadBtn = document.getElementById('download-btn');
const fullscreenBtn = document.getElementById('fullscreen-btn');
const viewportButtons = document.querySelectorAll('.viewport-btn');

const galleryGrid = document.getElementById('gallery-grid');

let currentShareUrl = '';
let currentHtml = '';
let currentPrompt = '';
let isBuilding = false;
let elapsedTimer = 0;
let buildStartTime = 0;
let streamedBytes = 0;
let activeModelLabel = 'Qwen 3.8 27B';
let codePreviewBuffer = '';

// ============================================================================
// CYCLING PLACEHOLDER EXAMPLES (PAUSES WHEN USER TYPES)
// ============================================================================

const placeholders = [
  'A browser synth drum machine with 16-step sequencer, tempo knob, and clickable pads...',
  'An interactive solar system orbit explorer with clickable planets and speed controls...',
  'A neighborhood sourdough bakery with daily bake schedule, loaf menu, and pickup form...',
  'A minimalist Swiss-grid architecture portfolio with blueprint elevation drawings...',
  'A live coffee brew ratio calculator and interactive SVG flavor wheel...',
];

if (!prefersReducedMotion) {
  let phIndex = 0;
  window.setInterval(() => {
    if (document.activeElement === promptInput || promptInput.value.trim()) return;
    phIndex = (phIndex + 1) % placeholders.length;
    promptInput.placeholder = placeholders[phIndex];
  }, 4200);
}

// ============================================================================
// PROMPT INPUT HELPERS & ?prompt= PREFILL
// ============================================================================

function updatePromptMeta() {
  const len = promptInput.value.length;
  charCount.hidden = len === 0;
  charCount.textContent = `${len} / 2000`;
  charCount.classList.toggle('near-limit', len > 1700);
  clearBtn.hidden = len === 0;
}

promptInput.addEventListener('input', updatePromptMeta);

clearBtn.addEventListener('click', () => {
  promptInput.value = '';
  updatePromptMeta();
  promptInput.focus();
});

promptInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isBuilding) {
    e.preventDefault();
    form.requestSubmit();
  }
});

const kbdHint = document.getElementById('kbd-hint');
if (kbdHint && !/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)) {
  kbdHint.textContent = 'Ctrl↵';
}

const urlParams = new URLSearchParams(window.location.search);
const initialPrompt = urlParams.get('prompt');
if (initialPrompt) {
  promptInput.value = initialPrompt.slice(0, 2000);
  updatePromptMeta();
  promptInput.focus();
  window.history.replaceState({}, '', window.location.pathname);
}

chips.forEach((chip) => {
  chip.addEventListener('click', () => {
    promptInput.value = chip.dataset.prompt || '';
    updatePromptMeta();
    promptInput.focus();
    chip.classList.add('selected');
    setTimeout(() => chip.classList.remove('selected'), 250);
  });
});

// ============================================================================
// LIVE STREAMING STATUS & CODE DRAWER
// ============================================================================

liveCodeToggle.addEventListener('click', () => {
  const expanded = liveCodeToggle.getAttribute('aria-expanded') === 'true';
  liveCodeToggle.setAttribute('aria-expanded', String(!expanded));
  liveCodeDrawer.hidden = expanded;
  liveCodeToggle.textContent = expanded ? 'Live code' : 'Hide code';
  if (!expanded && codePreviewBuffer) {
    liveCodeOutput.textContent = codePreviewBuffer;
    liveCodeDrawer.scrollTop = liveCodeDrawer.scrollHeight;
  }
});

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function updateLiveMetrics() {
  const elapsedSec = ((Date.now() - buildStartTime) / 1000).toFixed(1);
  const parts = [`${elapsedSec}s`];
  if (streamedBytes > 0) parts.push(formatBytes(streamedBytes));
  if (activeModelLabel) parts.push(activeModelLabel);
  statusMetrics.textContent = parts.join(' · ');
}

function setStatus(title, detail, state = 'working') {
  statusText.textContent = title;
  statusStep.textContent = detail;
  statusPanel.dataset.state = state;
}

function startBuildUi() {
  isBuilding = true;
  buildStartTime = Date.now();
  streamedBytes = 0;
  codePreviewBuffer = '';
  activeModelLabel = 'Qwen 3.8 27B';

  generateBtn.disabled = true;
  generateBtn.classList.add('loading');
  generateBtnText.textContent = 'Building…';

  statusPanel.classList.add('active');
  statusProgress.hidden = false;
  statusProgressBar.style.width = '6%';
  liveCodeToggle.hidden = false;
  liveCodeOutput.textContent = '';

  setStatus('Building', 'Connecting…', 'working');
  updateLiveMetrics();

  window.clearInterval(elapsedTimer);
  elapsedTimer = window.setInterval(updateLiveMetrics, 250);
}

function finishBuildUi(title, detail, state = 'done') {
  isBuilding = false;
  window.clearInterval(elapsedTimer);
  generateBtn.disabled = false;
  generateBtn.classList.remove('loading');
  generateBtnText.textContent = 'Build';

  if (state === 'done') {
    statusProgressBar.style.width = '100%';
  }
  updateLiveMetrics();
  setStatus(title, detail, state);
}

// ============================================================================
// SSE STREAM BUILDER
// ============================================================================

async function buildWithStream(prompt) {
  const response = await fetch('/api/build-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });

  if (!response.ok) {
    let errorMsg = 'Builder unavailable';
    try {
      const errData = await response.json();
      errorMsg = errData.error || errData.detail || errorMsg;
    } catch {
      // ignore
    }
    throw new Error(errorMsg);
  }

  if (!response.body) {
    throw new Error('Streaming not supported');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult = null;

  const processEventBlock = (block) => {
    const lines = block.split('\n');
    let eventName = 'message';
    let dataStr = '';

    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataStr += line.slice(5).trim();
      }
    }

    if (!dataStr) return;
    let payload;
    try {
      payload = JSON.parse(dataStr);
    } catch {
      return;
    }

    if (eventName === 'start') {
      if (payload.modelLabel) activeModelLabel = payload.modelLabel;
      setStatus('Streaming', activeModelLabel, 'working');
      updateLiveMetrics();
    } else if (eventName === 'progress') {
      if (typeof payload.progress === 'number') {
        statusProgressBar.style.width = `${Math.min(98, payload.progress)}%`;
      }
      if (payload.message) setStatus('Building', payload.message, 'working');
    } else if (eventName === 'chunk') {
      streamedBytes = payload.bytes || streamedBytes;
      if (typeof payload.progress === 'number') {
        statusProgressBar.style.width = `${Math.min(95, payload.progress)}%`;
      }
      if (payload.message) setStatus('Streaming', payload.message, 'working');
      if (payload.delta) {
        codePreviewBuffer += payload.delta;
        if (codePreviewBuffer.length > 4000) {
          codePreviewBuffer = '…\n' + codePreviewBuffer.slice(-3800);
        }
        if (!liveCodeDrawer.hidden) {
          liveCodeOutput.textContent = codePreviewBuffer;
          liveCodeDrawer.scrollTop = liveCodeDrawer.scrollHeight;
        }
      }
      updateLiveMetrics();
    } else if (eventName === 'complete') {
      finalResult = payload;
    } else if (eventName === 'error') {
      throw new Error(payload.error || 'Generation failed');
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        if (block.trim()) processEventBlock(block);
      }
    }

    const remainder = (buffer + decoder.decode()).trim();
    if (remainder) processEventBlock(remainder);
  } finally {
    reader.releaseLock();
  }

  if (codePreviewBuffer) {
    liveCodeOutput.textContent = codePreviewBuffer;
  }

  if (!finalResult) {
    throw new Error('Stream ended before site was ready. Please try again.');
  }

  return finalResult;
}

function renderBuiltSite(data, prompt) {
  currentHtml = data.html || '';
  currentPrompt = prompt;

  previewSection.hidden = false;
  previewPlaceholder.hidden = true;
  previewFrame.hidden = false;

  if (data.shareUrl) {
    currentShareUrl = window.location.origin + data.shareUrl;
    previewLink.href = data.shareUrl;
    previewLink.hidden = false;
    shareBtn.classList.add('active');
    previewUrlDisplay.textContent = `${window.location.host}${data.shareUrl}`;
    previewFrame.removeAttribute('srcdoc');
    previewFrame.src = data.shareUrl;
  } else {
    currentShareUrl = '';
    previewLink.hidden = true;
    shareBtn.classList.remove('active');
    previewUrlDisplay.textContent = 'preview://local';
    if (currentHtml) {
      previewFrame.srcdoc = currentHtml;
    }
  }

  const totalSec = ((Date.now() - buildStartTime) / 1000).toFixed(1);
  const label = data.modelLabel || activeModelLabel;
  previewBuildMeta.textContent = `${totalSec}s · ${label}`;

  if (data.siteId && data.galleryEligible !== false) {
    addSiteToGallery({
      siteId: data.siteId,
      prompt,
      createdAt: Date.now(),
      screenshotUrl: null,
      modelUsed: data.modelUsed,
    });
  }

  finishBuildUi('Ready', `Built in ${totalSec}s`, 'done');
  previewSection.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'start' });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (isBuilding) return;

  const prompt = promptInput.value.trim();
  if (!prompt) {
    promptInput.focus();
    promptInput.classList.add('shake');
    setTimeout(() => promptInput.classList.remove('shake'), 400);
    return;
  }

  startBuildUi();

  try {
    const data = await buildWithStream(prompt);
    renderBuiltSite(data, prompt);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    finishBuildUi('Error', errorMessage, 'error');
    console.error('[Build Error]', errorMessage);
  }
});

// ============================================================================
// PREVIEW ACTIONS
// ============================================================================

viewportButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.viewport || 'desktop';
    previewStage.dataset.viewport = mode;
    viewportButtons.forEach((b) => {
      const active = b === btn;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
  });
});

shareBtn.addEventListener('click', async () => {
  if (!currentShareUrl) return;
  const original = shareBtn.innerHTML;
  try {
    await navigator.clipboard.writeText(currentShareUrl);
  } catch {
    const input = document.createElement('input');
    input.value = currentShareUrl;
    document.body.appendChild(input);
    input.select();
    document.execCommand('copy');
    document.body.removeChild(input);
  }
  shareBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20,6 9,17 4,12"/></svg><span>Copied</span>`;
  shareBtn.classList.add('copied');
  setTimeout(() => {
    shareBtn.innerHTML = original;
    shareBtn.classList.remove('copied');
  }, 2000);
});

downloadBtn.addEventListener('click', () => {
  if (!currentHtml) return;
  const slug = (currentPrompt || 'generated-site')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'generated-site';
  const blob = new Blob([currentHtml], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${slug}.html`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
});

function setFullscreen(enabled) {
  previewSection.classList.toggle('is-fullscreen', enabled);
  document.body.classList.toggle('no-scroll', enabled);
  fullscreenBtn.setAttribute('aria-pressed', String(enabled));
}

fullscreenBtn.addEventListener('click', () => {
  setFullscreen(!previewSection.classList.contains('is-fullscreen'));
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && previewSection.classList.contains('is-fullscreen')) {
    setFullscreen(false);
  }
});

// ============================================================================
// SURPRISE ME
// ============================================================================

const surpriseIdleHtml = surpriseBtn.innerHTML;

surpriseBtn.addEventListener('click', async () => {
  surpriseBtn.disabled = true;
  surpriseBtn.innerHTML = `<svg class="spin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4"/></svg><span>Thinking…</span>`;

  try {
    const response = await fetch('/api/surprise', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Failed to generate idea');

    if (data.idea) {
      promptInput.value = data.idea;
      updatePromptMeta();
      promptInput.focus();
    }
  } catch (error) {
    console.error('[Surprise] Error:', error);
  } finally {
    surpriseBtn.disabled = false;
    surpriseBtn.innerHTML = surpriseIdleHtml;
  }
});

// ============================================================================
// GALLERY
// ============================================================================

function formatTimeAgo(timestamp) {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

function escapeAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function remixPrompt(promptText) {
  promptInput.value = promptText.slice(0, 2000);
  updatePromptMeta();
  promptInput.focus();
  window.scrollTo({ top: 0, behavior: prefersReducedMotion ? 'auto' : 'smooth' });
}

function createGalleryCard(site) {
  const card = document.createElement('article');
  card.className = 'gallery-card';
  card.dataset.siteId = site.siteId;

  const preview = site.screenshotUrl
    ? `<img src="${escapeAttr(site.screenshotUrl)}" loading="lazy" decoding="async" alt="Preview of ${escapeAttr(site.prompt.slice(0, 100))}" />`
    : `<div class="gallery-card-placeholder">Capturing preview…</div>`;

  card.innerHTML = `
    <div class="gallery-card-preview">${preview}</div>
    <div class="gallery-card-body">
      <p class="gallery-card-prompt" title="${escapeAttr(site.prompt)}">${escapeAttr(site.prompt)}</p>
      <div class="gallery-card-foot">
        <time class="gallery-card-meta">${formatTimeAgo(site.createdAt)}</time>
        <div class="gallery-card-actions">
          <button type="button" class="card-remix">Remix</button>
          <a href="/site/${escapeAttr(site.siteId)}" target="_blank" rel="noopener" class="card-link">Open</a>
        </div>
      </div>
    </div>
  `;

  card.querySelector('.card-remix').addEventListener('click', (e) => {
    e.stopPropagation();
    remixPrompt(site.prompt);
  });

  card.addEventListener('click', (e) => {
    if (e.target.closest('.card-link, .card-remix')) return;
    window.open(`/site/${site.siteId}`, '_blank', 'noopener');
  });

  return card;
}

async function pollForScreenshot(siteId, maxAttempts = 20) {
  let attempts = 0;

  const markUnavailable = () => {
    const card = document.querySelector(`[data-site-id="${CSS.escape(siteId)}"]`);
    const placeholder = card?.querySelector('.gallery-card-placeholder');
    if (placeholder) placeholder.textContent = 'Preview unavailable';
  };

  const poll = async () => {
    if (attempts >= maxAttempts) {
      markUnavailable();
      return;
    }
    attempts++;

    try {
      const response = await fetch(`/api/screenshot-status/${encodeURIComponent(siteId)}`);
      if (!response.ok) {
        setTimeout(poll, 2500);
        return;
      }

      const data = await response.json();
      if (data.ready && data.screenshotUrl) {
        const card = document.querySelector(`[data-site-id="${CSS.escape(siteId)}"]`);
        if (card) {
          const placeholder = card.querySelector('.gallery-card-placeholder');
          if (placeholder) {
            const img = document.createElement('img');
            img.src = data.screenshotUrl;
            img.loading = 'eager';
            img.decoding = 'async';
            img.alt = 'Site preview';
            img.onload = () => placeholder.replaceWith(img);
            img.onerror = markUnavailable;
          }
        }
        return;
      }

      if (data.reason === 'storage_unavailable') {
        markUnavailable();
        return;
      }
      setTimeout(poll, 2500);
    } catch {
      setTimeout(poll, 3000);
    }
  };

  setTimeout(poll, 3500);
}

function addSiteToGallery(site) {
  const emptyState = galleryGrid.querySelector('.gallery-empty');
  if (emptyState) emptyState.remove();
  galleryGrid.prepend(createGalleryCard(site));
  pollForScreenshot(site.siteId);
}

async function loadGallery() {
  try {
    const response = await fetch('/api/gallery');
    if (!response.ok) throw new Error('Failed to load gallery');
    const data = await response.json();

    galleryGrid.innerHTML = '';

    if (!data.sites || data.sites.length === 0) {
      galleryGrid.innerHTML = `<div class="gallery-empty">No recent builds yet — type an idea above to make the first one.</div>`;
      return;
    }

    const fragment = document.createDocumentFragment();
    data.sites.forEach((site) => {
      fragment.appendChild(createGalleryCard(site));
      if (!site.screenshotUrl) pollForScreenshot(site.siteId);
    });
    galleryGrid.appendChild(fragment);
  } catch (error) {
    console.error('[Gallery] Load error:', error);
    galleryGrid.innerHTML = `<div class="gallery-empty">Couldn't load recent builds right now.</div>`;
  }
}

// ============================================================================
// OBFUSCATED CONTACT LINKS (NO PLAINTEXT EMAIL IN HTML)
// ============================================================================

const contactAddress = () => [
  [97, 100, 97, 109, 99, 46, 98, 108, 111, 111, 109],
  [103, 109, 97, 105, 108, 46, 99, 111, 109],
].map((part) => String.fromCharCode(...part)).join('@');

document.querySelectorAll('[data-contact="email"]').forEach((link) => {
  const wire = () => {
    if (!link.dataset.wired) {
      link.href = `mailto:${contactAddress()}`;
      link.dataset.wired = '1';
    }
  };
  link.addEventListener('pointerenter', wire, { once: true });
  link.addEventListener('focus', wire, { once: true });
  link.addEventListener('click', wire);
});

updatePromptMeta();
loadGallery();
