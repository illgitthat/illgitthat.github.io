// ============================================================================
// HTML EXTRACTION, SANITIZATION, AND STREAM STAGE DETECTION
// ============================================================================

export interface BuildStage {
  stage: string;
  message: string;
  progress: number;
}

/**
 * Extract raw HTML from an AI response, handling JSON wrappers,
 * markdown code fences, and stray leading/trailing prose.
 */
export function parseHtmlResponse(text: string): string {
  // Strip leaked chain-of-thought blocks (some reasoning models emit <think> in content)
  let cleaned = text
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/^\s*<think(?:ing)?>[\s\S]*?(?=<!doctype\s+html|<html[\s>])/i, '')
    .trim();
  if (!cleaned) return '';

  // Handle JSON-wrapped response: { "html": "..." }
  if (cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned) as { html?: string };
      if (typeof parsed?.html === 'string' && parsed.html.trim()) {
        cleaned = parsed.html.trim();
      }
    } catch {
      // Not valid JSON; treat as raw text
    }
  }

  // Strip markdown code fences if present (```html ... ``` or ``` ... ```)
  const fenceMatch = cleaned.match(/^```(?:html)?\s*\n([\s\S]*?)\n?```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  } else if (cleaned.includes('```')) {
    const innerFence = cleaned.match(/```(?:html)?\s*\n([\s\S]*?)```/i);
    if (innerFence && /<!doctype|<html/i.test(innerFence[1])) {
      cleaned = innerFence[1].trim();
    }
  }

  // Extract from <!DOCTYPE html> or <html to </html> if stray prose surrounds it
  const doctypeIdx = cleaned.search(/<!doctype\s+html/i);
  const htmlStartIdx = doctypeIdx !== -1 ? doctypeIdx : cleaned.search(/<html[\s>]/i);
  if (htmlStartIdx !== -1) {
    const htmlEndMatch = cleaned.match(/<\/html>\s*$/i);
    const lastHtmlEnd = cleaned.toLowerCase().lastIndexOf('</html>');
    if (lastHtmlEnd !== -1) {
      cleaned = cleaned.slice(htmlStartIdx, lastHtmlEnd + '</html>'.length);
    } else if (htmlEndMatch) {
      cleaned = cleaned.slice(htmlStartIdx);
    } else {
      cleaned = cleaned.slice(htmlStartIdx);
    }
  }

  return repairTruncatedHtml(cleaned.trim());
}

/**
 * If generation was cut off (token limit) before </html>, drop an unfinished
 * trailing <script> (a partial script is a syntax error that kills all JS and
 * can leave reveal-gated content hidden), close any open <style>, and close
 * the document so the page still renders.
 */
export function repairTruncatedHtml(html: string): string {
  if (!html || /<\/html>\s*$/i.test(html) || !/<!doctype\s+html|<html[\s>]/i.test(html)) return html;
  let out = html;
  const lower = out.toLowerCase();

  const lastScriptOpen = lower.lastIndexOf('<script');
  if (lastScriptOpen !== -1 && lastScriptOpen > lower.lastIndexOf('</script>')) {
    out = out.slice(0, lastScriptOpen);
  }

  const lowerAfterScript = out.toLowerCase();
  const lastStyleOpen = lowerAfterScript.lastIndexOf('<style');
  if (lastStyleOpen !== -1 && lastStyleOpen > lowerAfterScript.lastIndexOf('</style>')) {
    out += '\n}</style>';
  }

  out = out.replace(/<[^<>]*$/, '').trimEnd();
  if (!/<\/body>\s*$/i.test(out)) out += '\n</body>';
  return `${out}\n</html>`;
}

const RAW_TEXT_BLOCK = /(<(script|style)\b[^>]*>[\s\S]*?<\/\2\s*>)/gi;
const HTML_TAG = /<[a-zA-Z](?:"[^"]*"|'[^']*'|[^'">])*>/g;
const TAG_ATTR = /([\s/]+)([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;

function stripHandlersFromTag(tag: string): string {
  const openMatch = tag.match(/^<[a-zA-Z][^\s/>]*/);
  if (!openMatch) return tag;
  const open = openMatch[0];
  const closeMatch = tag.match(/\/?>$/);
  const close = closeMatch ? closeMatch[0] : '>';
  const body = tag.slice(open.length, tag.length - close.length);
  if (!body) return tag;

  // Tokenize attributes sequentially so quoted values containing "onLoad=..." are preserved intact
  const cleaned = body.replace(TAG_ATTR, (match, _sep, name: string) =>
    /^on[a-z]+$/i.test(name) ? '' : match
  );
  return `${open}${cleaned}${close}`;
}

/**
 * Strip on*= attributes from HTML tags only. Script/style bodies are left
 * untouched so JS like `const onScroll = () => y > 10` is not mangled.
 */
function stripInlineEventHandlers(html: string): string {
  return html
    .split(RAW_TEXT_BLOCK)
    .map((segment, i) => {
      // split() with two capture groups yields [text, block, tagName, text, ...]
      if (i % 3 === 2) return '';
      if (i % 3 === 1) {
        const openEnd = segment.indexOf('>') + 1;
        return stripHandlersFromTag(segment.slice(0, openEnd)) + segment.slice(openEnd);
      }
      return segment.replace(HTML_TAG, stripHandlersFromTag);
    })
    .join('');
}

/**
 * Sanitize HTML to prevent XSS attacks while preserving safe inline styles/scripts.
 */
export function sanitizeHtml(html: string): string {
  let sanitized = html;

  // Remove inline event handlers (onclick, onerror, onload, etc.)
  sanitized = stripInlineEventHandlers(sanitized);

  // Remove javascript: URLs (quoted and unquoted)
  sanitized = sanitized.replace(/\bhref\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi, 'href="#"');
  sanitized = sanitized.replace(/\bsrc\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi, '');

  // Remove non-image data: URLs in src/href
  sanitized = sanitized.replace(/\bsrc\s*=\s*(?:"\s*data:(?!image\/(?:png|jpeg|jpg|gif|webp|svg\+xml))[^"]*"|'\s*data:(?!image\/(?:png|jpeg|jpg|gif|webp|svg\+xml))[^']*'|data:(?!image\/(?:png|jpeg|jpg|gif|webp|svg\+xml))[^\s>]+)/gi, '');
  sanitized = sanitized.replace(/\bhref\s*=\s*(?:"\s*data:[^"]*"|'\s*data:[^']*'|data:[^\s>]+)/gi, 'href="#"');

  // Remove external scripts (quoted or unquoted src, allowing whitespace in </script >)
  sanitized = sanitized.replace(/<script\b[^>]*\bsrc\s*=\s*(?:"[^"]+"|'[^']+'|[^\s>]+)[^>]*>[\s\S]*?<\/script\s*>/gi, '');

  // Remove iframes, object, embed, base, and meta refresh
  sanitized = sanitized.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, '');
  sanitized = sanitized.replace(/<iframe\b[^>]*\/?>/gi, '');
  sanitized = sanitized.replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, '');
  sanitized = sanitized.replace(/<embed\b[^>]*\/?>/gi, '');
  sanitized = sanitized.replace(/<base\b[^>]*\/?>/gi, '');
  sanitized = sanitized.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh\s*["']?[^>]*\/?>/gi, '');

  return sanitized;
}

/**
 * Sanitize and ensure a complete HTML5 document wrapper.
 */
export function normalizeHtml(html: string): string {
  const sanitized = sanitizeHtml(html);
  const hasDoc = /<!doctype\s+html>/i.test(sanitized);
  const doc = hasDoc
    ? sanitized
    : `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Generated Site</title>\n</head>\n<body>\n${sanitized}\n</body>\n</html>`;
  return injectRenderFailsafe(doc);
}

const FAILSAFE_MARKER = 'data-gen-failsafe';

/**
 * Generated pages often hide content behind scroll-reveal classes that only
 * JS removes. If any script error occurs, force that content visible so a
 * single bug can never leave the page (or its gallery screenshot) blank.
 */
export function injectRenderFailsafe(html: string): string {
  if (html.includes(FAILSAFE_MARKER)) return html;
  const failsafe =
    `<style ${FAILSAFE_MARKER}>html.gen-failsafe [class*="reveal"],html.gen-failsafe [class*="fade"],` +
    `html.gen-failsafe [class*="animate"],html.gen-failsafe [data-reveal],html.gen-failsafe [data-animate]` +
    `{opacity:1!important;transform:none!important;visibility:visible!important}</style>` +
    `<script ${FAILSAFE_MARKER}>window.addEventListener('error',function(){document.documentElement.classList.add('gen-failsafe')});</script>`;
  const headMatch = html.match(/<head\b[^>]*>/i);
  if (headMatch && headMatch.index !== undefined) {
    const at = headMatch.index + headMatch[0].length;
    return html.slice(0, at) + failsafe + html.slice(at);
  }
  return html.replace(/<html\b[^>]*>/i, match => `${match}<head>${failsafe}</head>`);
}

/**
 * Escape HTML special characters to prevent XSS in dynamic content.
 */
export function escapeHtml(text: string): string {
  const htmlEscapes: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return text.replace(/[&<>"']/g, char => htmlEscapes[char] || char);
}

/**
 * Inspect streaming HTML to determine the real build stage and progress.
 */
export function detectBuildStage(accumulated: string): BuildStage {
  const lower = accumulated.toLowerCase();
  const len = accumulated.length;

  if (lower.includes('</html>')) {
    return { stage: 'finalizing', message: 'Polishing & publishing site...', progress: 95 };
  }
  if (lower.includes('<script')) {
    const p = Math.min(92, 80 + Math.floor((len / 12000) * 12));
    return { stage: 'scripting', message: 'Wiring interactive features...', progress: p };
  }
  if (lower.includes('<body')) {
    const bodyIdx = lower.indexOf('<body');
    const bodyLen = len - bodyIdx;
    const p = Math.min(80, 48 + Math.floor((bodyLen / 8000) * 32));
    return { stage: 'markup', message: 'Building layout, copy & visuals...', progress: p };
  }
  if (lower.includes('<style')) {
    const styleIdx = lower.indexOf('<style');
    const styleLen = len - styleIdx;
    const p = Math.min(48, 22 + Math.floor((styleLen / 5000) * 26));
    return { stage: 'styling', message: 'Crafting visual design & CSS...', progress: p };
  }
  const p = Math.min(22, 10 + Math.floor((len / 600) * 12));
  return { stage: 'structure', message: 'Architecting document & typography...', progress: p };
}
