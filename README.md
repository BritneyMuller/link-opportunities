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

## Before You Start — What You'll Need

- **Google Chrome** browser — [download here](https://www.google.com/chrome/) if you don't have it
- **A free Gemini API key** — takes 30 seconds at [aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey)
- **Python 3.10 or newer** — the programming language that runs the backend server (free, see install steps below)
- **Git** — for downloading the project (free, see install steps below)
- A website with a `sitemap.xml` — most WordPress, HubSpot, Webflow, and Squarespace sites have one automatically at `yoursite.com/sitemap.xml`

---

## Step 0 — Install Python and Git (first-timers only)

> Already have Python 3.10+ and Git? Skip to [Step 1](#step-1--get-a-gemini-api-key).

### On Mac

Open **Terminal** (press `Cmd + Space`, type "Terminal", press Enter).

**Install Homebrew** (a Mac package manager — makes everything else easy):
```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```
Follow the prompts. It will ask for your Mac password.

**Install Python and Git:**
```bash
brew install python git
```

**Verify it worked:**
```bash
python3 --version   # should show Python 3.10 or higher
git --version       # should show git version 2.x
```

---

### On Windows

Open **PowerShell** as Administrator (search "PowerShell" in Start → right-click → "Run as administrator").

**Install Python:**
1. Go to [python.org/downloads](https://www.python.org/downloads/)
2. Click the big yellow **Download Python** button
3. Run the installer — **check the box that says "Add Python to PATH"** before clicking Install
4. Click "Install Now"

**Install Git:**
1. Go to [git-scm.com/download/win](https://git-scm.com/download/win)
2. Download and run the installer
3. Click "Next" through all the defaults — the defaults are fine

**Verify in a new PowerShell window:**
```powershell
python --version    # should show Python 3.10 or higher
git --version       # should show git version 2.x
```

---

## Step 1 — Get a Gemini API Key

1. Go to [aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey) (sign in with any Google account)
2. Click **Create API key**
3. Copy the key — it looks like `AIzaSy...` — and save it somewhere temporarily (Notes app, etc.)

This key is **free**. You don't need to enter a credit card.

---

## Step 2 — Download the Project

Open Terminal (Mac) or PowerShell (Windows) and run:

```bash
git clone https://github.com/YOUR_USERNAME/link-opportunities.git
cd link-opportunities
```

This creates a `link-opportunities` folder on your computer with all the project files.

> **No git?** You can also click the green **Code** button on GitHub → **Download ZIP**, then unzip it.

---

## Step 3 — Set Up the Backend Server

The backend is a small Python server that runs locally on your computer. It does the heavy lifting: crawling your site, generating embeddings, and answering the extension's queries.

### Mac

```bash
cd backend

# Create an isolated Python environment (keeps this project's packages separate)
python3 -m venv venv
source venv/bin/activate

# You'll see (venv) appear at the start of your terminal line — that's correct

# Install the required packages
pip install -r requirements.txt

# Create your config file from the template
cp .env.example .env
```

### Windows (PowerShell)

```powershell
cd backend

# Create an isolated Python environment
python -m venv venv
venv\Scripts\activate

# You'll see (venv) appear at the start of your terminal line — that's correct

# Install the required packages
pip install -r requirements.txt

# Create your config file from the template
copy .env.example .env
```

---

## Step 4 — Add Your API Key

Open the `.env` file that was just created inside the `backend/` folder. You can open it with any text editor (Notepad on Windows, TextEdit on Mac, or VS Code).

It will look like this:
```
GEMINI_API_KEY=your_gemini_api_key_here
```

Replace `your_gemini_api_key_here` with the key you copied in Step 1:
```
GEMINI_API_KEY=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234567
```

Save the file.

> **Important:** Never share this file or commit it to GitHub. It's already listed in `.gitignore` so git will automatically ignore it.

---

## Step 5 — Start the Server

Make sure you're inside the `backend/` folder with your virtual environment active (you should see `(venv)` at the start of the line).

```bash
python server.py
```

**On Windows, if `python` doesn't work, try:**
```powershell
python3 server.py
```

You should see:
```
🔗 Link Opportunities server starting on http://127.0.0.1:8000
INFO:     Uvicorn running on http://127.0.0.1:8000 (Press CTRL+C to quit)
```

**Leave this terminal window open the entire time you use the extension.** The server needs to stay running in the background. If you close it, the extension will show "Backend offline."

> **Every time you want to use the extension**, you need to start the server first:
> ```bash
> cd link-opportunities/backend
> source venv/bin/activate   # Mac  (or: venv\Scripts\activate on Windows)
> python server.py
> ```

---

## Step 6 — Install the Chrome Extension

1. Open **Google Chrome**
2. Type `chrome://extensions` in the address bar and press Enter
3. Turn on **Developer mode** using the toggle in the **top-right corner** of that page
4. Click the **"Load unpacked"** button that appears
5. In the file picker that opens, navigate to your `link-opportunities` folder and select the **`extension`** subfolder (not the whole project — just the `extension` folder inside it)
6. Click **Select** / **Open**

The extension is now installed. You'll see an orange link icon appear in your Chrome toolbar (you may need to click the puzzle piece icon to pin it).

> **The extension only runs locally** — it's not published to the Chrome Web Store. It communicates with your local server, so your content never leaves your computer.

---

## Step 7 — Index Your Site

This is the one-time setup that crawls your site and builds the semantic index.

1. Make sure your server is running (Step 5)
2. Click the orange extension icon in your Chrome toolbar
3. Type your website URL in the field (e.g. `https://yoursite.com`)
4. Click **Index My Site**
5. Switch to your terminal — you'll see each page being processed:
   ```
   [1/47] https://yoursite.com/blog/post-one ... ✓ [Page Title] [+meta] [4 chunks]
   [2/47] https://yoursite.com/blog/post-two ... ✓ [Page Title] [+meta] [6 chunks]
   ```
6. When it finishes, go back to the popup and click **Check Index Status** to confirm

**How long does indexing take?**
- 50 pages → ~1–2 minutes
- 200 pages → ~4–6 minutes
- 500+ pages → 10–15 minutes

You only need to do this once. Re-run it when you publish new content.

---

## Using the Extension

1. Start your server (`python server.py` in the backend folder)
2. Open Google Docs, WordPress, HubSpot, Notion, or any browser-based editor
3. Start writing or paste existing content
4. After a short pause in typing, a **Link Suggestions** sidebar appears in the bottom-right
5. Each suggestion card shows:
   - The **page title** and **match score**
   - The **exact phrase in your document** to turn into an anchor link
   - **Copy Markdown** and **Copy HTML** buttons
6. Click a copy button, then paste it into your editor

**Sidebar controls:**
- `−` Minimize · `×` Close · `↻` Refresh · `🗺` Open embedding map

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

Run whenever you publish new content. The indexer skips pages it's already seen, so it only processes new or changed pages.

**Easiest — via the popup:** Click the extension icon → "Index My Site" again.

**Via terminal:**
```bash
# Mac/Linux
cd backend
source venv/bin/activate
python server.py   # must be running, then in a second terminal:
python indexer.py https://yoursite.com

# Windows
cd backend
venv\Scripts\activate
python indexer.py https://yoursite.com
```

**Full reset (wipe and re-index everything):**
```bash
# Mac/Linux
rm backend/site_index.json
python indexer.py https://yoursite.com

# Windows
del backend\site_index.json
python indexer.py https://yoursite.com
```

---

## Every Time You Come Back

The extension stays installed in Chrome permanently. The only thing you need to do each session is **start the server**:

**Mac:**
```bash
cd ~/link-opportunities/backend
source venv/bin/activate
python server.py
```

**Windows (PowerShell):**
```powershell
cd ~\link-opportunities\backend
venv\Scripts\activate
python server.py
```

Then open Chrome, go to your editor, and start writing. That's it.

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
| **Sidebar never appears** | The server isn't running. Open a terminal, `cd` into `backend/`, activate the venv, and run `python server.py` |
| **"Backend offline" message** | Server stopped (maybe the terminal was closed). Restart it with `python server.py` |
| **`python` not found on Mac** | Use `python3` instead of `python` in all commands |
| **`pip install` fails** | Make sure your venv is activated — you should see `(venv)` at the start of your terminal line. If not, run `source venv/bin/activate` (Mac) or `venv\Scripts\activate` (Windows) |
| **`venv\Scripts\activate` fails on Windows** | Run this first in PowerShell: `Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser` |
| **Extension not loading ("Load unpacked" grayed out)** | Make sure Developer mode is toggled ON at `chrome://extensions` |
| **Selected wrong folder for extension** | Go to `chrome://extensions`, remove the broken one, click "Load unpacked" again, and select the `extension/` subfolder — not the root project folder |
| **No suggestions showing after indexing** | Open the popup → "Check Index Status". If count is 0, the indexer may have been blocked by your site — check the terminal for errors |
| **All pages show ~63% match** | Delete `backend/site_index.json` and re-index — the old index was built without chunk embeddings |
| **`⚡ Quota limit` message** | Free Gemini tier: 20 LLM anchor calls/day. Basic suggestions still work. Resets at midnight Pacific time |
| **HTTP 500 errors in terminal** | Usually a temporary Gemini outage. Wait 30 seconds and try again — the server retries automatically |
| **Embedding map just spins** | Server must be running AND at least one page must be indexed. Check `http://127.0.0.1:8000/status` in your browser |
| **Made code changes but nothing changed** | Go to `chrome://extensions` → click the reload ↻ icon on the extension, then refresh the page you're editing |
| **Port 8000 already in use** | Another process is using port 8000. Run `lsof -i :8000` (Mac) or `netstat -ano | findstr :8000` (Windows) to find it, then kill it |

---

## Customizing with Claude Code

This project was built with [Claude Code](https://claude.ai/code) and is designed to be extended the same way — you describe what you want in plain English and Claude Code writes the changes directly into the files.

### Install Node.js (required for Claude Code)

Claude Code is installed via `npm`, which comes with Node.js.

**Mac:**
```bash
brew install node
```

**Windows:** Download and run the installer from [nodejs.org](https://nodejs.org) (choose the LTS version).

**Verify:**
```bash
node --version   # should show v18 or higher
npm --version
```

### Install Claude Code

```bash
npm install -g @anthropic/claude-code
```

### Launch it in this project

```bash
cd link-opportunities
claude
```

Claude Code reads all the project files and understands the full codebase. Just describe what you want to change in plain English — you don't need to know which file to edit.

### Example prompts to get started

Just type these (or anything like them) after launching `claude`:

```
"Only show suggestions with a match score above 72%"
"Add a button to each card that marks it as 'already linked' and hides it"
"Make the sidebar wider on large screens"
"Add a /export endpoint that returns all index data as CSV"
"Change the orange color to blue throughout the sidebar"
"Explain how the scoring algorithm works"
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

*Built by [Orange Labs](https://orangelabs.co) · Powered by [Google Gemini](https://ai.google.dev) · Extended with [Claude Code](https://claude.ai/code)*
