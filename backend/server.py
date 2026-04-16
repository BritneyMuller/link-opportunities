"""
server.py — Link Opportunities API
Serves real-time link suggestions to the Chrome extension.

Run with: python3 server.py
"""

from fastapi import FastAPI, HTTPException, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Optional
import numpy as np
import json
import re
import os
import asyncio
import hashlib
import time
import random
from pathlib import Path
from collections import Counter
from dotenv import load_dotenv
from google import genai
from google.genai import types as genai_types

load_dotenv()

app = FastAPI(title="Link Opportunities API", version="2.0")

# Allow Chrome extension + localhost to call this API
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["POST", "GET", "DELETE"],
    allow_headers=["*"],
)

# ── Gemini Setup ──────────────────────────────────────────────────────────────
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")
if not GEMINI_API_KEY:
    raise RuntimeError("Missing GEMINI_API_KEY in .env file")
gemini = genai.Client(api_key=GEMINI_API_KEY)

# ── Embedding Cache ───────────────────────────────────────────────────────────
# Key includes task_type so RETRIEVAL_QUERY and RETRIEVAL_DOCUMENT never collide.
_embedding_cache: dict[str, tuple[list[float], float]] = {}
CACHE_TTL_SECONDS = 120

def _cache_key(text: str, task_type: str) -> str:
    return f"{task_type}:{hashlib.md5(text[:2000].encode()).hexdigest()}"

# ── Simple JSON Vector Store ──────────────────────────────────────────────────
INDEX_FILE = Path("./site_index.json")

def load_index() -> dict:
    if INDEX_FILE.exists():
        with open(INDEX_FILE) as f:
            return json.load(f)
    return {}

def save_index(index: dict):
    with open(INDEX_FILE, "w") as f:
        json.dump(index, f)

# ── Models ────────────────────────────────────────────────────────────────────
class SuggestRequest(BaseModel):
    content: str                        # Text of the page currently being edited
    current_url: str                    # URL of the page being edited (to exclude)
    existing_links: list[str] = []      # URLs already linked in the document
    top_k: int = 8                      # Max suggestions to return
    page_title: Optional[str] = None    # Browser tab title (strong topical signal)

class IndexRequest(BaseModel):
    site_url: str
    sitemap_url: Optional[str] = None

class AnchorSuggestion(BaseModel):
    url: str
    title: str
    snippet: str = ""                   # Most relevant passage from the indexed page

class AnchorRequest(BaseModel):
    content: str
    suggestions: list[AnchorSuggestion]


# ── Embedding ─────────────────────────────────────────────────────────────────
def get_embedding(text: str, task_type: str = "RETRIEVAL_DOCUMENT") -> list[float]:
    """
    Convert text to a Gemini embedding vector with proper task type.

    task_type should be:
      "RETRIEVAL_DOCUMENT" — for indexed site pages (set at index time)
      "RETRIEVAL_QUERY"    — for the current editor content (set at query time)

    Using the right task type gives a meaningful lift in retrieval quality because
    gemini-embedding-001 is trained with asymmetric (query vs. document) pairs.
    """
    text = text[:8000].strip()
    key = _cache_key(text, task_type)

    if key in _embedding_cache:
        vector, ts = _embedding_cache[key]
        if time.time() - ts < CACHE_TTL_SECONDS:
            return vector

    result = gemini.models.embed_content(
        model="gemini-embedding-001",
        contents=text,
        config=genai_types.EmbedContentConfig(task_type=task_type),
    )
    vector = result.embeddings[0].values
    _embedding_cache[key] = (vector, time.time())

    # Keep cache lean
    if len(_embedding_cache) > 100:
        oldest = min(_embedding_cache, key=lambda k: _embedding_cache[k][1])
        del _embedding_cache[oldest]

    return vector


def cosine_similarity(a: list[float], b: list[float]) -> float:
    va, vb = np.array(a), np.array(b)
    denom = np.linalg.norm(va) * np.linalg.norm(vb)
    if denom == 0:
        return 0.0
    return float(np.dot(va, vb) / denom)


# ── LLM Call with Retry + Graceful Rate-Limit Handling ───────────────────────
# Anchor-text analysis uses a generative call which can hit:
#   503 UNAVAILABLE  — transient overload, safe to retry with backoff
#   429 RESOURCE_EXHAUSTED — quota hit (especially on free tier), return empty
#     rather than erroring so the extension still shows the semantic results.
_ANCHOR_CACHE: dict[str, list] = {}   # key → validated anchors list

def _anchor_cache_key(content: str, suggestions: list) -> str:
    sig = content[:500] + "".join(s.url for s in suggestions)
    return hashlib.md5(sig.encode()).hexdigest()

async def generate_with_retry(prompt: str,
                               model: str = "gemini-2.0-flash",
                               max_retries: int = 3) -> str | None:
    """
    Call Gemini generate_content with exponential backoff for 503 errors.
    Returns None (instead of raising) on 429 quota exhaustion so callers
    can degrade gracefully rather than returning HTTP 500 to the extension.
    """
    for attempt in range(max_retries):
        try:
            response = await asyncio.to_thread(
                lambda: gemini.models.generate_content(
                    model=model,
                    contents=prompt,
                )
            )
            return response.text

        except Exception as e:
            err = str(e)
            is_unavailable = "503" in err or "UNAVAILABLE" in err
            is_rate_limit  = "429" in err or "RESOURCE_EXHAUSTED" in err

            if is_rate_limit:
                # Extract retry-after seconds from the error if present
                import re as _re
                delay_match = _re.search(r'retry.*?(\d+)s', err, _re.IGNORECASE)
                wait = int(delay_match.group(1)) if delay_match else 35
                print(f"[anchor-text] Rate limit (429) — returning empty. "
                      f"Retry after ~{wait}s.")
                return None   # Caller will return {"anchors": []} gracefully

            if is_unavailable and attempt < max_retries - 1:
                wait = (2 ** attempt) + random.uniform(0, 1)
                print(f"[anchor-text] 503 on attempt {attempt + 1}, "
                      f"retrying in {wait:.1f}s…")
                await asyncio.sleep(wait)
                continue

            # Unexpected error — re-raise so it's visible in logs
            raise

    return None


# ── Keyword Helpers ───────────────────────────────────────────────────────────
_STOP_WORDS = {
    "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for",
    "of", "with", "by", "from", "as", "is", "was", "are", "were", "be",
    "been", "have", "has", "had", "do", "does", "did", "will", "would",
    "could", "should", "may", "might", "it", "its", "this", "that", "these",
    "those", "i", "you", "he", "she", "we", "they", "what", "which", "who",
    "how", "when", "where", "why", "all", "both", "each", "more", "most",
    "other", "some", "such", "than", "then", "there", "too", "very", "just",
    "also", "here", "so", "if", "not", "no", "our", "your", "their", "use",
    "used", "using", "can", "get", "need", "make", "new", "one", "two",
    "first", "last", "many", "own", "same", "great", "good", "well",
}

def extract_keywords(text: str, top_n: int = 30) -> set[str]:
    """Extract the most frequent meaningful terms from text."""
    words = re.findall(r'\b[a-z][a-z0-9]{2,}\b', text.lower())
    filtered = [w for w in words if w not in _STOP_WORDS]
    counts = Counter(filtered)
    return {word for word, _ in counts.most_common(top_n)}


def find_best_snippet(content: str, query_keywords: set[str],
                      snippet_len: int = 260) -> str:
    """
    Return the passage in `content` most topically aligned with the query.

    Splits the page into overlapping sentence windows, scores each by keyword
    overlap with the query terms, and returns the highest-scoring window.
    This avoids showing the opener boilerplate that often isn't the most
    relevant part of the page.
    """
    if not content or not query_keywords:
        return content[:snippet_len] + ("…" if len(content) > snippet_len else "")

    # Split into sentences on common terminators
    sentences = re.split(r'(?<=[.!?])\s+(?=[A-Z])', content)
    sentences = [s.strip() for s in sentences if len(s.strip()) > 30]

    if not sentences:
        return content[:snippet_len] + "…"

    best_score = -1
    best_idx = 0

    for i, sentence in enumerate(sentences):
        words = set(re.findall(r'\b[a-z][a-z0-9]{2,}\b', sentence.lower()))
        overlap = len(words & query_keywords)
        # Small bonus for being early (intro sentences are higher quality)
        position_bonus = max(0, (len(sentences) - i) / len(sentences)) * 0.5
        score = overlap + position_bonus
        if score > best_score:
            best_score = score
            best_idx = i

    # Build a 2–3 sentence window around the best hit
    start = max(0, best_idx - 1)
    end = min(len(sentences), best_idx + 2)
    snippet = " ".join(sentences[start:end])

    if len(snippet) > snippet_len:
        snippet = snippet[:snippet_len].rsplit(" ", 1)[0] + "…"

    return snippet


# ── Endpoints ─────────────────────────────────────────────────────────────────
@app.post("/suggest")
async def suggest_links(req: SuggestRequest):
    """
    Given the current document text, return the most semantically similar
    pages on your site that aren't already linked.

    Scoring uses:
      1. Cosine similarity between RETRIEVAL_QUERY embedding of the current
         content and RETRIEVAL_DOCUMENT embeddings stored in the index.
      2. A small keyword-overlap bonus to surface pages that share concrete
         terminology with the document.

    Results are deduplicated so near-identical pages don't crowd the sidebar.
    """
    index = load_index()

    if not index:
        raise HTTPException(
            status_code=400,
            detail="Site not indexed yet. Use the extension popup to index your site first."
        )

    # Build query text: page title provides a strong topical anchor
    query_parts = []
    if req.page_title:
        query_parts.append(req.page_title)
    query_parts.append(req.content)
    query_text = "\n\n".join(query_parts)[:6000]

    # RETRIEVAL_QUERY task type — the key upgrade over vanilla cosine similarity
    query_embedding = get_embedding(query_text, task_type="RETRIEVAL_QUERY")
    query_keywords  = extract_keywords(query_text)
    query_arr       = np.array(query_embedding)

    excluded = set(req.existing_links + [req.current_url])

    # ── Site semantic centroid ────────────────────────────────────────────────
    # On a niche site (all pages about LLMs, SEO, etc.), raw cosine similarity
    # compresses — every page scores ~63% because the "average direction" in
    # embedding space points at the site's dominant topic. All pages are
    # similarly far from any query on that topic, so scores bunch together.
    #
    # Fix: subtract the centroid before comparing. This recenters the space so
    # similarity now measures "is this page's *distinctive* content aligned with
    # what the author is writing?" rather than "does this page live in the same
    # broad topic area?" Pages that specifically address the query's subtopic
    # score much higher; tangentially-related pages score much lower.
    all_embs  = np.array([d["embedding"] for d in index.values()])
    centroid  = all_embs.mean(axis=0)

    query_centered      = query_arr - centroid
    q_centered_norm     = np.linalg.norm(query_centered) + 1e-10
    query_centered_unit = query_centered / q_centered_norm

    # ── Score every candidate page ────────────────────────────────────────────
    # raw_sim  : absolute cosine similarity (or max-chunk if page is chunked)
    # c_sim    : centered cosine similarity — the discrimination signal
    # kw_boost : small bonus for shared concrete terminology
    candidates: list[tuple] = []

    for url, data in index.items():
        if url in excluded:
            continue

        page_arr = np.array(data["embedding"])

        # If the page was indexed with paragraph-level chunks (new indexer),
        # use the highest-scoring chunk similarity — this is far more precise
        # for niche sites because the page's most relevant *section* (not its
        # diluted whole-page average) is matched against the query.
        best_chunk_text = None
        if data.get("chunks"):
            chunk_sims = [
                cosine_similarity(query_embedding, c["embedding"])
                for c in data["chunks"]
            ]
            raw_sim = float(max(chunk_sims))
            best_chunk_text = data["chunks"][int(np.argmax(chunk_sims))].get("text", "")
        else:
            raw_sim = cosine_similarity(query_embedding, data["embedding"])

        # Centered similarity: magnitude of alignment in the "distinctive" subspace
        page_centered      = page_arr - centroid
        p_centered_norm    = np.linalg.norm(page_centered) + 1e-10
        page_centered_unit = page_centered / p_centered_norm
        c_sim = float(np.dot(query_centered_unit, page_centered_unit))

        # Keyword overlap boost
        page_keywords = extract_keywords(
            data.get("content", "") + " " + data.get("title", "")
        )
        kw_boost = min(len(query_keywords & page_keywords) * 0.003, 0.03)

        candidates.append((raw_sim, c_sim, kw_boost, url, data, best_chunk_text))

    # ── Gate on minimum absolute relevance ────────────────────────────────────
    # Keep pages with raw_sim ≥ 0.45.  On a niche site this may admit many
    # pages; centered similarity will differentiate them clearly.
    RAW_THRESHOLD = 0.45
    candidates = [c for c in candidates if c[0] >= RAW_THRESHOLD]

    if not candidates:
        return {"suggestions": [], "total_indexed": len(index)}

    # ── Normalize centered similarity across this candidate set ───────────────
    # This maps "how distinctive is this match" to a consistent 0–1 scale
    # relative to the other results, so the display score spreads meaningfully
    # even when all raw cosine values are bunched in a narrow range.
    c_vals = [c[1] for c in candidates]
    c_min, c_max = min(c_vals), max(c_vals)
    c_range = c_max - c_min or 1e-6

    def centered_norm(c_sim: float) -> float:
        return (c_sim - c_min) / c_range          # 0 (least distinctive) → 1 (most)

    # ── Blend score (ranking) ─────────────────────────────────────────────────
    # raw_sim (40%) preserves absolute semantic relevance
    # centered_norm (55%) rewards pages whose *distinctive* features align best
    # kw_boost (5%) breaks ties in favour of shared concrete terminology
    def blend(raw: float, c: float, kw: float) -> float:
        return raw * 0.40 + centered_norm(c) * 0.55 + kw

    scored = [
        (blend(r, c, kw), r, c, url, data, chunk)
        for r, c, kw, url, data, chunk in candidates
    ]
    scored.sort(key=lambda x: x[0], reverse=True)

    # ── Display score ─────────────────────────────────────────────────────────
    # We want the sidebar to show a score that clearly separates good from great
    # recommendations — not a raw cosine that gives everything 63%.
    # Formula: 35% raw (absolute relevance anchor) + 65% centered-norm
    # → best match in the set ≈ 90%, clearly less relevant pages ≈ 45-60%.
    def display_pct(raw: float, c: float) -> float:
        return round((raw * 0.35 + centered_norm(c) * 0.65) * 100, 1)

    # ── Dedup + select top_k ──────────────────────────────────────────────────
    DEDUP_THRESHOLD = 0.93
    suggestions     = []
    seen_embs: list[list[float]] = []

    for bl, raw_sim, c_sim, url, data, chunk_text in scored[: req.top_k * 3]:
        page_emb = data["embedding"]
        if any(cosine_similarity(page_emb, prev) > DEDUP_THRESHOLD for prev in seen_embs):
            continue
        seen_embs.append(page_emb)

        # Prefer the best-matching chunk as snippet (most topically on-point);
        # fall back to keyword-based passage extraction, then meta description.
        if chunk_text:
            snippet = chunk_text[:280]
        else:
            snippet = find_best_snippet(data.get("content", ""), query_keywords)
            if not snippet:
                snippet = data.get("meta_description", "")

        suggestions.append({
            "url":              url,
            "title":            data.get("title", url),
            "similarity":       display_pct(raw_sim, c_sim),
            "snippet":          snippet,
            "meta_description": data.get("meta_description", ""),
            "headings":         data.get("headings", [])[:5],
        })

        if len(suggestions) >= req.top_k:
            break

    return {"suggestions": suggestions, "total_indexed": len(index)}


@app.post("/anchor-text")
async def anchor_text(req: AnchorRequest):
    """
    Given document text + a list of relevant pages, use Gemini to find the
    single best sentence in the document for each link and extract the ideal
    anchor text phrase.

    Now includes the target page's snippet so the model understands what each
    page is actually about — not just its title.
    Uses gemini-2.0-flash for higher reasoning quality on the complex
    "find the most natural anchor" task.
    """
    if not req.suggestions:
        return {"anchors": []}

    # Build the target pages section with page context snippets
    pages_list = "\n".join(
        f"{i+1}. TITLE: \"{s.title}\" | URL: {s.url}"
        + (f"\n   PAGE CONTEXT: {s.snippet[:220]}" if s.snippet else "")
        for i, s in enumerate(req.suggestions)
    )

    # Use more of the document for better coverage of longer articles
    doc_preview = req.content[:6000]

    prompt = f"""You are a world-class SEO content strategist identifying internal link placement opportunities.

For each TARGET PAGE below, you must:
1. Find the single sentence in the DOCUMENT where linking to that target page would feel completely natural to a real reader.
2. Identify the exact 2–6 word phrase within that sentence that best describes what the target page is about.

━━━ ANCHOR TEXT RULES (all required) ━━━
• Anchor text must describe the TARGET PAGE's specific topic — never the current document's topic.
• NEVER use generic phrases: "click here", "read more", "learn more", "this article", "this page", "here", "more information", "find out", "discover".
• Prefer specific noun phrases or verb phrases that name the actual concept, process, tool, or topic the target page covers.
• The anchor_text must be an EXACT character-for-character substring of the sentence you select — no paraphrasing.
• Minimum 2 words. Maximum 6 words.
• Do NOT select a sentence that already contains a hyperlink.

━━━ QUALITY BAR ━━━
Only include a result if a senior editor would agree the link adds genuine value for readers at that exact point.
If no sentence provides a natural, reader-first placement for a given page, omit it entirely — do not force links.

━━━ OUTPUT FORMAT ━━━
Return ONLY a valid JSON array. No markdown fences, no explanation, no commentary:
[
  {{
    "url": "exact url from input",
    "anchor_text": "exact phrase from the sentence (2-6 words)",
    "sentence": "the complete sentence containing the anchor text",
    "reason": "one sentence explaining why this anchor text and placement serves the reader"
  }}
]

━━━ TARGET PAGES ━━━
{pages_list}

━━━ DOCUMENT TO LINK FROM ━━━
{doc_preview}"""

    # Check cache first (same doc + same pages = same answer)
    cache_key = _anchor_cache_key(req.content, req.suggestions)
    if cache_key in _ANCHOR_CACHE:
        return {"anchors": _ANCHOR_CACHE[cache_key], "cached": True}

    raw = ""
    try:
        raw_response = await generate_with_retry(prompt, model="gemini-2.0-flash")

        # generate_with_retry returns None on 429 — degrade gracefully
        if raw_response is None:
            return {"anchors": [], "error": "rate_limited"}

        raw = raw_response.strip()
        # Strip markdown fences if the model wraps output in ```json ... ```
        if raw.startswith("```"):
            raw = raw.split("```")[1]
            if raw.startswith("json"):
                raw = raw[4:]
        raw = raw.strip()

        anchors = json.loads(raw)

        _GENERIC = {"click here", "read more", "learn more", "this article",
                    "this page", "here", "find out", "discover", "more info",
                    "more details", "this guide", "this post"}

        validated = []
        for a in anchors:
            if not isinstance(a, dict):
                continue
            anchor_text = a.get("anchor_text", "").strip()
            sentence    = a.get("sentence",    "").strip()
            if (anchor_text
                    and sentence
                    and anchor_text in sentence
                    and len(anchor_text.split()) >= 2
                    and anchor_text.lower() not in _GENERIC):
                validated.append(a)

        _ANCHOR_CACHE[cache_key] = validated
        # Keep cache from growing unbounded
        if len(_ANCHOR_CACHE) > 200:
            oldest_key = next(iter(_ANCHOR_CACHE))
            del _ANCHOR_CACHE[oldest_key]

        return {"anchors": validated}

    except json.JSONDecodeError as e:
        print(f"[anchor-text] JSON parse error: {e}\nRaw: {raw[:500]}")
        return {"anchors": []}
    except Exception as e:
        print(f"[anchor-text] Error: {type(e).__name__}: {e}")
        # Return empty instead of 500 so the extension still renders semantic results
        return {"anchors": [], "error": str(e)}


@app.post("/index")
async def index_site(req: IndexRequest, background_tasks: BackgroundTasks):
    """Trigger a full crawl + embedding of your site (runs in background)."""
    from indexer import run_indexer
    background_tasks.add_task(run_indexer, req.site_url, req.sitemap_url)
    return {"status": "indexing_started", "site": req.site_url}


@app.get("/status")
async def status():
    """Check how many pages are indexed."""
    index = load_index()
    count = len(index)
    # Report how many pages have the new rich metadata
    rich_count = sum(1 for v in index.values() if "meta_description" in v)
    return {
        "indexed_pages": count,
        "rich_metadata_pages": rich_count,
        "status": "ready" if count > 0 else "empty — index your site first",
    }


@app.delete("/clear")
async def clear_index():
    """Wipe the index."""
    if INDEX_FILE.exists():
        INDEX_FILE.unlink()
    return {"status": "index cleared"}


@app.get("/visualize")
async def visualize_embeddings():
    """
    Return all indexed pages projected to 2D via PCA so the extension can
    render a scatter plot.  Uses numpy SVD — no extra dependencies needed.

    PCA preserves the relative distances between pages as faithfully as
    possible in 2D. Pages on similar topics will cluster together; unrelated
    pages will be far apart. The variance_explained value tells you how much
    of the original structure survives the projection — 15–40% is typical
    for a diverse content site.
    """
    index = load_index()
    n = len(index)

    if n < 2:
        return {"points": [], "variance_explained": 0, "total": n,
                "note": "Need at least 2 indexed pages to visualize."}

    urls   = list(index.keys())
    matrix = np.array([index[url]["embedding"] for url in urls], dtype=np.float64)

    # ── PCA via SVD (pure numpy, no sklearn) ─────────────────────────────────
    # 1. Center the data: subtract the mean vector across all pages.
    #    This removes the "average page" and focuses on what makes pages differ.
    centered = matrix - matrix.mean(axis=0)

    # 2. Singular Value Decomposition.
    #    Vt rows are the principal component directions (ordered by variance).
    #    S values tell us how much variance each direction captures.
    _, S, Vt = np.linalg.svd(centered, full_matrices=False)

    # 3. Project each page onto the first 2 PCs.
    coords = centered @ Vt[:2].T   # shape: (n_pages, 2)

    # Variance explained: how much of the 3072-dim structure survives in 2D.
    variance_explained = round(float(np.sum(S[:2] ** 2) / np.sum(S ** 2)) * 100, 1)

    points = []
    for i, url in enumerate(urls):
        data = index[url]
        points.append({
            "url":      url,
            "title":    data.get("title",            url),
            "meta":     data.get("meta_description", ""),
            "headings": data.get("headings",         [])[:4],
            "x":        float(coords[i, 0]),
            "y":        float(coords[i, 1]),
        })

    return {
        "points":            points,
        "variance_explained": variance_explained,
        "total":             n,
    }


# ── Run ───────────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn
    print("🔗 Link Opportunities server starting on http://127.0.0.1:8000")
    uvicorn.run(app, host="127.0.0.1", port=8000, reload=False)
