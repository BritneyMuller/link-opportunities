/**
 * content.js — Link Opportunities Chrome Extension
 *
 * Two strategies running in parallel:
 * 1. POLLING — checks page text every 4s for changes (works in Google Docs,
 *    Notion, any CMS including canvas-based editors)
 * 2. EVENTS — listens for input/paste events as a faster trigger for
 *    standard contenteditable editors (WordPress, HubSpot, etc.)
 *
 * Manual trigger: click the floating 🔗 button, or press Cmd+Shift+L
 */

// ── Config ────────────────────────────────────────────────────────────────────
const BACKEND_URL_DEFAULT = 'http://127.0.0.1:8000';
const DEBOUNCE_MS         = 3000;
const POLL_INTERVAL_MS    = 10000;  // Poll every 10s — Google Docs mutates DOM constantly
const MIN_CHARS           = 150;
const MAX_RESULTS         = 6;
const MIN_CHANGE_CHARS    = 60;     // Ignore edits smaller than this (typo fixes, formatting)

// ── State ─────────────────────────────────────────────────────────────────────
let debounceTimer    = null;
let sidebar          = null;
let lastAnalyzedText = '';
let currentDocText   = '';          // Stored so renderCard can scan it client-side
let backendUrl       = BACKEND_URL_DEFAULT;

// ── Boot ──────────────────────────────────────────────────────────────────────
chrome.storage.local.get(['backendUrl'], (s) => {
  if (s.backendUrl) backendUrl = s.backendUrl;
});

init();

function init() {
  // Strategy 1: Poll every 4s — catches Google Docs, Notion, canvas editors
  setInterval(pollForChanges, POLL_INTERVAL_MS);

  // Strategy 2: Event listeners for standard editors (faster)
  document.addEventListener('input', onEditorEvent, true);
  document.addEventListener('paste', onEditorEvent, true);

  // Manual trigger: Cmd+Shift+L (Mac) / Ctrl+Shift+L (Win)
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'l') {
      e.preventDefault();
      triggerNow();
    }
  });

  // Floating 🔗 button for easy manual triggering
  createFloatButton();
}

// ── Text Extraction ───────────────────────────────────────────────────────────
function extractPageText() {
  // Google Docs — try multiple selectors since class names vary
  if (window.location.hostname === 'docs.google.com') {
    const gdSelectors = [
      '.kix-lineview-text-block',
      '.kix-paragraphrenderer',
      '.kix-wordhtmlgenerator-word-node',
      '[role="textbox"]',
      '.docs-editor-container',
    ];
    for (const sel of gdSelectors) {
      const els = document.querySelectorAll(sel);
      if (els.length > 0) {
        const text = Array.from(els).map(el => el.textContent).join(' ').trim();
        if (text.length >= MIN_CHARS) return text;
      }
    }
    // Last resort: strip known UI regions
    const clone = document.body.cloneNode(true);
    for (const sel of ['#docs-toolbar', '.docs-titlebar', '#docs-chrome', 'header', '.menu-bar']) {
      clone.querySelectorAll(sel).forEach(el => el.remove());
    }
    const bodyText = clone.innerText.replace(/\s+/g, ' ').trim();
    if (bodyText.length >= MIN_CHARS) return bodyText;
  }

  // Notion
  const notion = document.querySelector('.notion-page-content');
  if (notion) return notion.innerText.trim();

  // ProseMirror (Contentful, Tiptap, etc.)
  const prose = document.querySelector('.ProseMirror');
  if (prose) return prose.innerText.trim();

  // Quill (HubSpot blog editor, etc.)
  const quill = document.querySelector('.ql-editor');
  if (quill) return quill.innerText.trim();

  // WordPress Gutenberg
  const gutenberg = document.querySelector('.wp-block-post-content, .block-editor-writing-flow');
  if (gutenberg) return gutenberg.innerText.trim();

  // TinyMCE (WordPress Classic)
  const tinymce = document.querySelector('#tinymce');
  if (tinymce) return tinymce.innerText.trim();

  // Slate.js editors
  const slate = document.querySelector('[data-slate-editor="true"]');
  if (slate) return slate.innerText.trim();

  // Generic: largest contenteditable on the page (skip our own sidebar)
  const editables = Array.from(document.querySelectorAll('[contenteditable="true"]'))
    .filter(el => !el.closest('#lo-sidebar'))
    .sort((a, b) => b.innerText.length - a.innerText.length);
  if (editables.length > 0) return editables[0].innerText.trim();

  // Generic: largest textarea
  const textareas = Array.from(document.querySelectorAll('textarea'))
    .sort((a, b) => b.value.length - a.value.length);
  if (textareas.length > 0) return textareas[0].value.trim();

  return '';
}

/**
 * Extract the page title from:
 *   1. Document H1 (strongest editorial signal)
 *   2. <title> tag
 *   3. document.title (browser API)
 * Stripping common CMS suffixes like " | Site Name".
 */
function extractPageTitle() {
  const h1 = document.querySelector('h1');
  if (h1 && h1.textContent.trim().length > 3) {
    return h1.textContent.trim().slice(0, 200);
  }
  // Strip " | Brand" and " - Brand" suffixes from tab titles
  const raw = document.title || '';
  return raw.replace(/\s*[|\-–—]\s*.{1,60}$/, '').trim().slice(0, 200);
}

function getExistingLinks() {
  return Array.from(document.querySelectorAll('a[href]'))
    .map(a => a.href)
    .filter(h => h.startsWith('http') && !h.includes('javascript:'));
}

// ── Change detection ──────────────────────────────────────────────────────────
// Google Docs and rich CMSes mutate the DOM for formatting, cursor movement,
// autosave etc. A strict "text !== lastAnalyzedText" check fires way too often.
// Only re-analyze when the author has written something substantive.
function significantChange(newText, oldText) {
  if (!oldText) return newText.length >= MIN_CHARS;
  const delta = Math.abs(newText.length - oldText.length);
  return delta >= MIN_CHANGE_CHARS;
}

// ── Trigger Logic ─────────────────────────────────────────────────────────────
function pollForChanges() {
  const text = extractPageText();
  if (text.length >= MIN_CHARS && significantChange(text, lastAnalyzedText)) {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => fetchSuggestions(text), DEBOUNCE_MS);
  }
}

function onEditorEvent(e) {
  if (e.target?.closest?.('#lo-sidebar') || e.target?.id === 'lo-float-btn') return;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const text = extractPageText();
    if (text.length >= MIN_CHARS && significantChange(text, lastAnalyzedText)) {
      fetchSuggestions(text);
    }
  }, DEBOUNCE_MS);
}

function triggerNow() {
  const text = extractPageText();
  if (text.length < MIN_CHARS) {
    showSidebar('error', `Need at least ${MIN_CHARS} characters of content first.`);
    return;
  }
  lastAnalyzedText = ''; // Force re-fetch
  showSidebar('loading');
  fetchSuggestions(text);
}

// ── API Call ──────────────────────────────────────────────────────────────────
async function fetchSuggestions(text) {
  lastAnalyzedText = text;
  showSidebar('loading');

  try {
    const res = await fetch(`${backendUrl}/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content:        text,
        page_title:     extractPageTitle(),   // Topical anchor for better embeddings
        current_url:    window.location.href,
        existing_links: getExistingLinks(),
        top_k:          MAX_RESULTS
      })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showSidebar('error', err.detail || `Server error (${res.status})`);
      return;
    }

    const data = await res.json();
    currentDocText = text;  // Store so renderCard can scan for on-page phrases
    showSidebar('results', null, data.suggestions, data.total_indexed);

    // LLM anchor-text runs in background and upgrades client-side matches if better
    if (data.suggestions?.length) {
      fetchAnchorText(text, data.suggestions);
    }

  } catch (err) {
    showSidebar('error', 'Backend offline.<br><small>Run: <code>python3 server.py</code></small>');
  }
}

// ── Anchor Text Analysis ──────────────────────────────────────────────────────
function clearAnchorPlaceholders(message) {
  document.querySelectorAll('.lo-anchor-placeholder').forEach(el => {
    el.innerHTML = `<span style="font-size:10px;color:#94a3b8">${message}</span>`;
  });
}

async function fetchAnchorText(docText, suggestions) {
  try {
    const res = await fetch(`${backendUrl}/anchor-text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content:     docText,
        suggestions: suggestions.map(s => ({
          url:     s.url,
          title:   s.title,
          snippet: s.snippet || s.meta_description || ''  // Page context for the model
        }))
      })
    });

    if (!res.ok) {
      clearAnchorPlaceholders('No placement found');
      return;
    }
    const data = await res.json();
    if (!data.anchors?.length) {
      clearAnchorPlaceholders(
        data.error === 'rate_limited' ? '⚡ Quota limit — restart tomorrow' : 'No placement found'
      );
      return;
    }

    // Map anchor results by URL for O(1) lookup
    const byUrl = {};
    for (const a of data.anchors) byUrl[a.url] = a;

    // Upgrade on-page blocks with LLM results where available.
    // The LLM can find anchor text that the client-side scan missed (paraphrases,
    // context-derived placements). If the LLM finds something, it replaces the
    // client-side block; otherwise the client-side result stays.
    document.querySelectorAll('.lo-card').forEach(card => {
      const titleEl = card.querySelector('.lo-title');
      if (!titleEl) return;
      const url = titleEl.href;
      const anchor = byUrl[url];
      if (!anchor) return; // No LLM result — keep client-side block as-is

      const existing = card.querySelector('.lo-onpage-match');
      if (!existing) return;

      existing.innerHTML = buildOnPageBlockHTML(anchor.anchor_text, anchor.sentence, url)
        + `<p class="lo-anchor-reason">${escapeHtml(anchor.reason)}</p>`;
      existing.classList.remove('lo-onpage-empty');
      existing.dataset.anchor = anchor.anchor_text;
      existing.dataset.source = 'llm';

      wireOnPageBlock(existing);
    });

  } catch (err) {
    console.warn('[LinkOpportunities] Anchor text fetch failed:', err.message);
    clearAnchorPlaceholders('Anchor analysis unavailable');
  }
}

// ── Floating Trigger Button ───────────────────────────────────────────────────
function createFloatButton() {
  const btn = document.createElement('button');
  btn.id = 'lo-float-btn';
  btn.title = 'Suggest internal links (Cmd+Shift+L)';
  btn.textContent = '🔗';
  btn.addEventListener('click', triggerNow);
  document.body.appendChild(btn);
}

// ── Sidebar UI ────────────────────────────────────────────────────────────────
function createSidebar() {
  const el = document.createElement('div');
  el.id = 'lo-sidebar';
  el.innerHTML = `
    <div id="lo-header">
      <span id="lo-title">🔗 Link Suggestions <span style="font-weight:400;opacity:0.8;font-size:10px;">Orange Labs</span></span>
      <div id="lo-header-actions">
        <button id="lo-map-btn" title="Open embedding map">🗺</button>
        <button id="lo-refresh" title="Refresh suggestions">↻</button>
        <button id="lo-toggle" title="Minimize">−</button>
        <button id="lo-close" title="Close">✕</button>
      </div>
    </div>
    <div id="lo-body">
      <div id="lo-content">
        <p class="lo-hint">Click 🔗 or press <kbd>⌘⇧L</kbd> to suggest links</p>
      </div>
    </div>
  `;
  document.body.appendChild(el);

  el.querySelector('#lo-close').addEventListener('click', () => {
    el.style.display = 'none';
  });

  el.querySelector('#lo-map-btn')?.addEventListener('click', () => {
    const url = chrome.runtime.getURL('visualize.html')
      + '?backend=' + encodeURIComponent(backendUrl)
      + '&current=' + encodeURIComponent(window.location.href);
    window.open(url, '_blank');
  });

  let minimized = false;
  el.querySelector('#lo-toggle').addEventListener('click', () => {
    minimized = !minimized;
    el.querySelector('#lo-body').style.display = minimized ? 'none' : 'block';
    el.querySelector('#lo-toggle').textContent = minimized ? '+' : '−';
  });

  el.querySelector('#lo-refresh').addEventListener('click', triggerNow);
  makeDraggable(el, el.querySelector('#lo-header'));
  return el;
}

function showSidebar(state, message = null, suggestions = [], totalIndexed = 0) {
  if (!sidebar) sidebar = createSidebar();
  sidebar.style.display = 'flex';

  const content = document.getElementById('lo-content');

  if (state === 'loading') {
    content.innerHTML = `
      <div class="lo-loading">
        <div class="lo-spinner"></div>
        <span>Analyzing content…</span>
      </div>`;
  } else if (state === 'error') {
    content.innerHTML = `<p class="lo-error">⚠️ ${message}</p>`;
  } else if (state === 'results') {
    if (!suggestions?.length) {
      content.innerHTML = `
        <p class="lo-hint">No strong opportunities found.</p>
        <p class="lo-subhint">${totalIndexed} pages indexed · try adding more content or re-indexing.</p>`;
      return;
    }
    content.innerHTML = `
      <p class="lo-meta">${totalIndexed} pages indexed · ${suggestions.length} opportunities</p>
      ${suggestions.map(renderCard).join('')}
    `;
    // Wire on-page block copy buttons for every card that has one
    content.querySelectorAll('.lo-onpage-match:not(.lo-onpage-empty)').forEach(wireOnPageBlock);
    // Wire up copy buttons
    content.querySelectorAll('.lo-copy-md').forEach(btn => {
      btn.addEventListener('click', () => {
        navigator.clipboard.writeText(`[${btn.dataset.title}](${btn.dataset.url})`).then(() => {
          btn.textContent = '✅ Copied!';
          setTimeout(() => btn.textContent = '📋 Copy as Markdown', 1800);
        });
      });
    });
    content.querySelectorAll('.lo-copy-url').forEach(btn => {
      btn.addEventListener('click', () => {
        navigator.clipboard.writeText(btn.dataset.url).then(() => {
          btn.textContent = '✅';
          setTimeout(() => btn.textContent = '🔗', 1800);
        });
      });
    });
  }
}

// ── On-page anchor detection (client-side, zero API calls) ───────────────────
// Extracts candidate phrases from the suggested page's metadata, then scans
// the current document text for exact (case-insensitive) matches. Gives the
// writer the specific sentence in their own doc where the link should live.

const _PHRASE_STOP = new Set([
  'what', 'are', 'the', 'how', 'to', 'for', 'of', 'in', 'a', 'an',
  'is', 'it', 'this', 'that', 'with', 'and', 'or', 'but', 'on', 'at',
  'by', 'as', 'from', 'into', 'about', 'also', 'they', 'you', 'we',
  'be', 'was', 'been', 'have', 'has', 'do', 'does', 'will', 'can',
  'part', 'guide', 'our', 'your', 'their', 'more', 'some', 'all',
  'its', 'these', 'those', 'when', 'where', 'which', 'who',
]);

function extractKeyPhrases(suggestion) {
  const sources = [
    suggestion.title || '',
    ...(suggestion.headings || []),
    suggestion.meta_description || '',
  ];

  const phrases = new Set();

  for (const src of sources) {
    const words = src.split(/\s+/).filter(w => w.length > 1);

    // Multi-word phrases: 2 to 5 words, not starting/ending on a stop word
    for (let i = 0; i < words.length; i++) {
      for (let len = 2; len <= Math.min(5, words.length - i); len++) {
        const first = words[i].replace(/[^a-zA-Z]/g, '').toLowerCase();
        const last  = words[i + len - 1].replace(/[^a-zA-Z]/g, '').toLowerCase();
        if (_PHRASE_STOP.has(first) || _PHRASE_STOP.has(last)) continue;
        const phrase = words.slice(i, i + len).join(' ');
        if (phrase.length > 4) phrases.add(phrase);
      }
    }

    // Single meaningful words (7+ chars, not a stop word)
    for (const w of words) {
      const clean = w.replace(/[^a-zA-Z]/g, '').toLowerCase();
      if (clean.length >= 7 && !_PHRASE_STOP.has(clean)) phrases.add(w);
    }
  }

  // Sort longest-first: longer phrases are more specific anchor candidates
  return [...phrases].sort((a, b) => b.split(' ').length - a.split(' ').length || b.length - a.length);
}

function extractSentenceAround(text, matchIdx, matchLen) {
  // Walk backward to previous sentence-ending punctuation or line break
  let start = matchIdx;
  while (start > 0 && !/[.!?\n]/.test(text[start - 1])) start--;
  while (start < matchIdx && /\s/.test(text[start])) start++;

  // Walk forward to next sentence-ending punctuation or line break
  let end = matchIdx + matchLen;
  while (end < text.length && !/[.!?\n]/.test(text[end])) end++;
  if (end < text.length) end++; // include the terminal character

  const sentence = text.slice(start, end).trim().replace(/\s+/g, ' ');
  return sentence.length > 320 ? sentence.slice(0, 320).trimEnd() + '…' : sentence;
}

function findOnPageAnchorSync(docText, suggestion) {
  if (!docText || docText.length < MIN_CHARS) return null;
  const phrases = extractKeyPhrases(suggestion);
  const lowerDoc = docText.toLowerCase();

  for (const phrase of phrases) {
    const lowerPhrase = phrase.toLowerCase();
    const idx = lowerDoc.indexOf(lowerPhrase);
    if (idx === -1) continue;

    const sentence = extractSentenceAround(docText, idx, phrase.length);
    if (!sentence || sentence.length < 20) continue;

    // Recover the original casing from the document
    const actualPhrase = docText.slice(idx, idx + phrase.length);
    return { phrase: actualPhrase, sentence };
  }
  return null;
}

// ── On-page block HTML builder ────────────────────────────────────────────────
function buildHighlightedSentence(sentence, phrase) {
  const idx = sentence.toLowerCase().indexOf(phrase.toLowerCase());
  if (idx === -1) return escapeHtml(sentence);
  return (
    escapeHtml(sentence.slice(0, idx))
    + `<mark class="lo-highlight">${escapeHtml(sentence.slice(idx, idx + phrase.length))}</mark>`
    + escapeHtml(sentence.slice(idx + phrase.length))
  );
}

function buildOnPageBlockHTML(phrase, sentence, url) {
  const safe = escapeHtml(phrase);
  const safeUrl = escapeHtml(url);
  return `
    <div class="lo-onpage-label">📝 Link this in your doc</div>
    <p class="lo-onpage-sentence">"…${buildHighlightedSentence(sentence, phrase)}…"</p>
    <div class="lo-onpage-actions">
      <button class="lo-copy-anchor lo-pill-btn" data-anchor="${safe}" data-url="${safeUrl}">✂️ Copy anchor</button>
      <button class="lo-copy-html lo-pill-btn lo-pill-btn--outline" data-anchor="${safe}" data-url="${safeUrl}">&lt;/&gt; HTML link</button>
    </div>
  `;
}

function wireOnPageBlock(block) {
  block.querySelector('.lo-copy-anchor')?.addEventListener('click', e => {
    const btn = e.currentTarget;
    navigator.clipboard.writeText(btn.dataset.anchor).then(() => {
      btn.textContent = '✅ Copied!';
      setTimeout(() => btn.textContent = '✂️ Copy anchor', 1800);
    });
  });
  block.querySelector('.lo-copy-html')?.addEventListener('click', e => {
    const btn = e.currentTarget;
    const html = `<a href="${btn.dataset.url}">${btn.dataset.anchor}</a>`;
    navigator.clipboard.writeText(html).then(() => {
      btn.innerHTML = '✅ Copied!';
      setTimeout(() => btn.innerHTML = '&lt;/&gt; HTML link', 1800);
    });
  });
}

// ── Card renderer ─────────────────────────────────────────────────────────────
function renderCard(s) {
  const pct = s.similarity;
  const badgeClass = pct >= 75 ? 'lo-badge-green'
                   : pct >= 62 ? 'lo-badge-amber'
                   : 'lo-badge-gray';

  const displaySnippet = s.snippet || s.meta_description || '';

  // Run client-side on-page phrase detection immediately (no API call).
  // The LLM result from /anchor-text will upgrade this block if it finds
  // a better or more contextually natural anchor later.
  const onpage = findOnPageAnchorSync(currentDocText, s);

  let onpageHtml;
  if (onpage) {
    onpageHtml = `<div class="lo-onpage-match" data-anchor="${escapeHtml(onpage.phrase)}" data-url="${escapeHtml(s.url)}" data-source="client">
      ${buildOnPageBlockHTML(onpage.phrase, onpage.sentence, s.url)}
    </div>`;
  } else {
    onpageHtml = `<div class="lo-onpage-match lo-onpage-empty" data-url="${escapeHtml(s.url)}">
      <span class="lo-onpage-none">No matching phrase in doc yet — keep writing</span>
    </div>`;
  }

  return `
    <div class="lo-card">
      <div class="lo-card-top">
        <span class="lo-badge ${badgeClass}">${pct}% match</span>
        <button class="lo-copy-url lo-icon-btn" data-url="${escapeHtml(s.url)}" title="Copy URL">🔗</button>
      </div>
      <a class="lo-title" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.title)}</a>
      ${displaySnippet ? `<p class="lo-snippet">${escapeHtml(displaySnippet)}</p>` : ''}
      ${onpageHtml}
      <button class="lo-copy-md lo-btn-secondary" data-url="${escapeHtml(s.url)}" data-title="${escapeHtml(s.title)}">
        📋 Copy as Markdown
      </button>
    </div>`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function makeDraggable(el, handle) {
  let startX, startY, startLeft, startTop;
  handle.style.cursor = 'move';
  handle.addEventListener('mousedown', (e) => {
    startX = e.clientX; startY = e.clientY;
    const r = el.getBoundingClientRect();
    startLeft = r.left; startTop = r.top;
    const onMove = (e) => {
      el.style.left  = `${startLeft + (e.clientX - startX)}px`;
      el.style.top   = `${startTop  + (e.clientY - startY)}px`;
      el.style.right = 'auto';
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}
