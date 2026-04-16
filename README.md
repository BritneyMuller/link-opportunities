# Link Opportunities — Real-Time Internal Linking Chrome Extension

> **An Orange Labs experiment.**  
> Real-time internal link suggestions as you write, powered by Gemini semantic embeddings. Works inside Google Docs, WordPress, HubSpot, Notion, and any browser-based editor.

![Chrome Extension](https://img.shields.io/badge/Chrome-Extension-4285F4?logo=googlechrome&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)
![Gemini](https://img.shields.io/badge/Google-Gemini%20API-4285F4?logo=google&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-green)

---

## What It Does

As you write or edit in any CMS or document editor, a floating sidebar identifies which pages on your site are most semantically relevant to insert as internal links — and finds the exact phrase in your current document to use as anchor text.

**Key features:**
- Crawls your site once via `sitemap.xml`, embeds every page using Gemini's `gemini-embedding-001` model, and stores them locally
- Uses **RETRIEVAL_QUERY vs RETRIEVAL_DOCUMENT** task types (the correct asymmetric retrieval setup) for high-quality semantic matching
- **Centered cosine similarity** — subtracts the site-wide embedding centroid so niche sites don't show everything at 63% match
- **Chunk-level indexing** — scores pages by their most relevant *section*, not a diluted whole-page average
- **On-page anchor detection** — scans your draft for natural phrases that match the suggested page, no extra API calls
- **Embedding visualization** — PCA scatter plot showing how your indexed pages cluster by topic
- Handles Gemini rate limits gracefully (exponential backoff, quota messaging instead of 500 errors)

---

## Architecture

```
┌─────────────────────────────────┐     ┌──────────────────────────────────┐
│        Chrome Extension         │     │       Python Backend              │
│                                 │     │                                   │
│  content.js  ←→  background.js  │────▶│  server.py  (FastAPI on :8000)   │
│  popup.html/js (settings)       │     │  indexer.py (crawler + embedder)  │
│  visualize.html/js (PCA map)    │     │  site_index.json (local store)    │
└─────────────────────────────────┘     └──────────────────────────────────┘
                                                        │
                                              Google Gemini API
                                         gemini-embedding-001
                                         gemini-2.0-flash (anchor text)
```

**Data flow:**
1. `indexer.py` crawls `sitemap.xml` → extracts content → embeds each page + 300-word chunks → saves to `site_index.json`
2. As you type, `content.js` debounces (3s, 60+ char change required) → sends text to `/suggest`
3. `server.py` embeds the query with `RETRIEVAL_QUERY` task type, computes centered cosine similarity against all indexed pages, returns top matches
4. `content.js` scans your document for natural anchor phrases client-side (instant, zero API calls)
5. Optional: LLM anchor text upgrade via `/anchor-text` using `gemini-2.0-flash`

---

## Prerequisites

- **Python 3.10+** — [python.org/downloads](https://www.python.org/downloads/)
- **Google Chrome** (or any Chromium browser)
- **A Gemini API key** — free at [aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey)
- A website with a working `sitemap.xml` (most WordPress/HubSpot/Webflow sites have one at `/sitemap.xml`)

---

## Setup

### 1. Clone the repo

```bash
git clone https://github.com/YOUR_USERNAME/link-opportunities.git
cd link-opportunities
```

### 2. Set up the Python backend

```bash
cd backend

# Create and activate a virtual environment (recommended)
python3 -m venv venv
source venv/bin/activate        # Mac/Linux
# venv\Scripts\activate         # Windows

# Install dependencies
pip install -r requirements.txt

# Create your .env file
cp .env.example .env
```

Open `.env` and paste your Gemini API key:

```
GEMINI_API_KEY=your_key_here
```

### 3. Start the server

```bash
python server.py
```

You should see:
```
🔗 Link Opportunities server starting on http://127.0.0.1:8000
```

**Keep this terminal open while using the extension.**

### 4. Load the Chrome extension

1. Open Chrome → go to `chrome://extensions`
2. Enable **Developer mode** (toggle, top-right)
3. Click **Load unpacked**
4. Select the `extension/` folder from this repo
5. The orange link icon appears in your toolbar

### 5. Index your site

1. Click the extension icon in the toolbar
2. Enter your site URL (e.g. `https://yoursite.com`)
3. Click **Index My Site**
4. Watch the terminal — each page logs as it's indexed
5. A 100-page site takes ~2–3 minutes on the free Gemini tier

> The index is saved locally to `backend/site_index.json`. You only need to re-index when you publish new content.

---

## Usage

1. Start the server: `python server.py`
2. Open any page in your CMS or Google Docs
3. Start writing or paste in existing content
4. After a brief pause, a **Link Suggestions** sidebar appears (bottom-right)
5. Each card shows:
   - **Page title + match score** (color-coded: orange = strong, blue = good)
   - **On-page anchor** — the exact phrase in *your current document* to turn into the link
   - **Copy Markdown** / **Copy HTML** buttons — paste directly into your editor
6. Click **🗺** in the sidebar header to open the **embedding visualization map**

**Sidebar controls:**
- `−` Minimize · `×` Close · `↻` Refresh suggestions
- `🗺` Open embedding map (requires server running)

---

## Embedding Visualization

The map opens in a new tab and shows all your indexed pages as a 2D PCA projection of their Gemini embedding vectors. Pages that cluster together are semantically similar.

- **Hover** a dot to see the page title, URL, and meta description
- **Click** a dot to open that page
- **Scroll** to zoom, **drag** to pan
- **Filter** by section or search by page title
- **2D fidelity** bar shows how faithfully the 2D view represents the true high-dimensional distances

---

## Re-indexing

Run whenever you publish new content:

**Via the popup:** Click the extension icon → "Index My Site" again (skips already-indexed pages).

**Via terminal:**
```bash
cd backend
python indexer.py https://yoursite.com

# Or with a custom sitemap URL:
python indexer.py https://yoursite.com https://yoursite.com/sitemap_index.xml
```

**Full reset:**
```bash
rm backend/site_index.json
python indexer.py https://yoursite.com
```

---

## File Structure

```
link-opportunities/
│
├── backend/
│   ├── server.py           ← FastAPI server — run this
│   ├── indexer.py          ← Sitemap crawler + Gemini embedder
│   ├── requirements.txt    ← Python dependencies
│   ├── .env.example        ← API key template (copy to .env)
│   └── site_index.json     ← Generated after indexing (gitignored)
│
└── extension/
    ├── manifest.json       ← Chrome MV3 config
    ├── content.js          ← Editor detection, sidebar, anchor logic
    ├── background.js       ← Service worker (message routing)
    ├── popup.html/js       ← Toolbar popup (index + status)
    ├── styles.css          ← Sidebar + card styles
    ├── visualize.html      ← Embedding map page
    ├── visualize.js        ← PCA scatter plot logic (MV3-compliant)
    └── icon*.png           ← Extension icons
```

---

## Troubleshooting

| Problem | Fix |
|---|---|
| Sidebar doesn't appear | Confirm `python server.py` is running and the terminal shows no errors |
| "Backend offline" in sidebar | Server crashed or wasn't started — restart it |
| All pages show ~63% match | Your site may need a full re-index; the centered similarity fix requires chunks. Delete `site_index.json` and re-index. |
| `⚡ Quota limit` message | Free Gemini tier hit (20 LLM anchor calls/day). Basic suggestions still work — just the LLM anchor upgrade is paused. Resets at midnight Pacific. |
| HTTP 500 in terminal | Usually a transient Gemini 503. The server has exponential backoff — wait a moment and try again. |
| Embedding map shows spinner | Confirm server is running at `http://127.0.0.1:8000` and you've indexed at least one page. |
| Extension not updating after code changes | Go to `chrome://extensions` → click the reload ↻ icon on the extension |

---

## Customizing with Claude Code

This project was built with [Claude Code](https://claude.ai/code) and is designed to be extended the same way. Here's how to make it your own:

### Install Claude Code

```bash
npm install -g @anthropic/claude-code
```

Then launch it from the project root:

```bash
cd link-opportunities
claude
```

### Ideas for customization (just describe them to Claude Code)

**Scoring & relevance**
- "Increase the minimum similarity threshold to only show matches above 70%"
- "Add a boost for pages that haven't been linked recently (use a link frequency log)"
- "Weight pages with more inbound links higher in rankings"

**Anchor text**
- "Improve the on-page phrase detection to prefer noun phrases over verb phrases"
- "Add a fallback that suggests 2–3 anchor text options if no match is found in the doc"

**Indexing**
- "Add support for indexing via a CSV list of URLs instead of a sitemap"
- "Store the index in SQLite instead of a flat JSON file"
- "Add incremental re-indexing — only re-embed pages modified in the last 7 days"

**UI**
- "Add a 'dismissed' state so users can hide suggestions they don't want"
- "Show a confidence reason tooltip explaining why each page was matched"
- "Add keyboard shortcuts to copy suggestions"

**Integrations**
- "Add a `/export` endpoint that returns all suggestions as a CSV for a given URL"
- "Connect to the WordPress REST API to automatically insert links on publish"

### Key files to know

| File | What to change |
|---|---|
| `backend/server.py` lines ~60–130 | Scoring weights, number of results returned, centroid blending |
| `backend/indexer.py` lines ~160–185 | What goes into the embedding (title weighting, body length) |
| `extension/content.js` top ~20 lines | Poll interval, debounce time, minimum change threshold |
| `extension/styles.css` | All visual styling — colors use CSS variables at the top |

---

## API Reference

The backend exposes these endpoints (all on `http://127.0.0.1:8000`):

| Endpoint | Method | Description |
|---|---|---|
| `/suggest` | POST | Main suggestions endpoint. Body: `{ "content": "...", "url": "..." }` |
| `/index` | POST | Trigger indexing. Body: `{ "site_url": "...", "sitemap_url": "..." }` |
| `/status` | GET | Index stats: page count, last indexed timestamp |
| `/anchor-text` | POST | LLM anchor text suggestions. Body: `{ "content": "...", "suggestions": [...] }` |
| `/visualize` | GET | PCA embedding data for the map. Returns `{ points, variance_explained, total }` |
| `/clear` | DELETE | Wipe the index |

---

## Free Tier Limits (Gemini API)

| Model | Free limit | Used for |
|---|---|---|
| `gemini-embedding-001` | 1,500 req/min | Indexing + query embedding — effectively unlimited |
| `gemini-2.0-flash` | 20 req/day (free) | LLM anchor text upgrade only |

The core suggestion loop (embedding + semantic search) runs entirely on the embedding model and is not rate-limited in practice. Only the LLM anchor text enhancement hits the daily cap.

---

## Contributing

Pull requests welcome. The most impactful areas:

1. **Better anchor detection** — the current n-gram phrase scanner is good but misses idiomatic constructions
2. **Cloud backend option** — remove the requirement for a local Python server
3. **GA4 integration** — surface traffic data alongside match scores
4. **WordPress plugin wrapper** — package the backend as a WP plugin

---

## License

MIT — use it, fork it, ship it.

---

*Built by [Orange Labs](https://orangelabs.com) · Powered by [Google Gemini](https://ai.google.dev) · Extended with [Claude Code](https://claude.ai/code)*
