"""
indexer.py — Site Crawler + Embedder
Crawls your site via sitemap.xml, extracts page content,
generates Gemini embeddings, and saves to a local JSON file.

Can also be run standalone:
  python3 indexer.py https://yoursite.com
"""

import httpx
import asyncio
import os
import json
import xml.etree.ElementTree as ET
from pathlib import Path
from bs4 import BeautifulSoup
from dotenv import load_dotenv
from google import genai
from google.genai import types as genai_types

load_dotenv()

gemini = genai.Client(api_key=os.getenv("GEMINI_API_KEY"))

INDEX_FILE = Path("./site_index.json")

# ── Sitemap Parsing ───────────────────────────────────────────────────────────
SITEMAP_NS = {"sm": "http://www.sitemaps.org/schemas/sitemap/0.9"}

async def get_urls_from_sitemap(sitemap_url: str, client: httpx.AsyncClient) -> list[str]:
    """Recursively parse sitemap XML. Returns a flat list of all page URLs."""
    urls = []
    try:
        resp = await client.get(sitemap_url, timeout=15, follow_redirects=True)
        if resp.status_code != 200:
            print(f"  ⚠️  Sitemap returned {resp.status_code}: {sitemap_url}")
            return urls

        root = ET.fromstring(resp.text)

        # Sitemap index (a sitemap of sitemaps)
        for sub in root.findall("sm:sitemap/sm:loc", SITEMAP_NS):
            sub_urls = await get_urls_from_sitemap(sub.text.strip(), client)
            urls.extend(sub_urls)

        # Regular sitemap
        for url in root.findall("sm:url/sm:loc", SITEMAP_NS):
            urls.append(url.text.strip())

    except ET.ParseError:
        print(f"  ⚠️  Could not parse sitemap XML at: {sitemap_url}")
    except Exception as e:
        print(f"  ⚠️  Sitemap error ({sitemap_url}): {e}")

    return urls


# ── Page Content Extraction ───────────────────────────────────────────────────
SKIP_PATTERNS = [
    "/wp-admin", "/wp-login", "/wp-json", "/feed",
    "/tag/", "/author/", "/page/",
    "?", "#", ".pdf", ".jpg", ".png", ".gif",
    "/cdn-cgi/", "/wp-content/uploads/"
]

def should_skip(url: str) -> bool:
    return any(p in url for p in SKIP_PATTERNS)


async def extract_page_content(url: str, client: httpx.AsyncClient) -> dict | None:
    """
    Fetch a page and return structured metadata + cleaned body text.

    Stores the following for each page:
      - title          : H1 or <title> tag
      - meta_description: <meta name="description"> content
      - headings       : list of H2/H3 text (topic map of the page)
      - first_paragraph: opening body paragraph (strong topic signal)
      - content        : cleaned body text (for snippet search at query time)
      - embed_text     : richly-weighted text fed to the embedding model
    """
    try:
        resp = await client.get(url, timeout=15, follow_redirects=True)
        if resp.status_code != 200:
            return None

        soup = BeautifulSoup(resp.text, "html.parser")

        # ── Extract metadata BEFORE removing elements ──────────────────────────
        # Meta description — the most concise topical summary of a page
        meta_desc_tag = soup.find("meta", attrs={"name": "description"})
        if not meta_desc_tag:
            meta_desc_tag = soup.find("meta", attrs={"property": "og:description"})
        meta_description = ""
        if meta_desc_tag and meta_desc_tag.get("content"):
            meta_description = meta_desc_tag["content"].strip()[:300]

        # H1 (primary topic declaration)
        h1 = soup.find("h1")
        title = (h1.get_text(strip=True) if h1
                 else (soup.title.string.strip() if soup.title else url))
        title = title[:200]

        # ── Remove chrome / UI elements FIRST ────────────────────────────────────
        # Tag-name removal
        for tag in soup(["nav", "footer", "header", "script", "style",
                          "aside", "form", "noscript", "svg", "button", "iframe"]):
            tag.decompose()
        # Class/ID-based removal for common CMS chrome patterns
        _CHROME_PATTERNS = [
            "cookie", "banner", "popup", "modal", "overlay", "newsletter",
            "sidebar", "widget", "promo", "advertisement", "social-share",
            "breadcrumb", "pagination", "related-posts", "comment",
        ]
        for el in soup.find_all(True):
            classes = " ".join(el.get("class", [])).lower()
            el_id   = (el.get("id") or "").lower()
            if any(p in classes or p in el_id for p in _CHROME_PATTERNS):
                el.decompose()

        # H2 / H3 headings — the subtopic map of the page.
        # Extracted AFTER chrome removal so nav/footer headings don't pollute the index.
        headings = []
        for h in soup.find_all(["h2", "h3"]):
            text = h.get_text(strip=True)
            if text and 3 < len(text) < 120:
                headings.append(text)
        headings = headings[:20]  # Cap to avoid embedding noise

        # ── Identify main content area ─────────────────────────────────────────
        main_el = (
            soup.find("main")
            or soup.find("article")
            or soup.find(id="content")
            or soup.find(id="main-content")
            or soup.find(class_=lambda c: c and any(
                kw in " ".join(c) for kw in ["post-content", "entry-content",
                                              "article-body", "page-content",
                                              "blog-content", "main-content"]
            ))
            or soup.find(class_=lambda c: c and "content" in " ".join(c).lower())
            or soup.body
        )

        # ── Extract first substantial paragraph ────────────────────────────────
        first_paragraph = ""
        if main_el:
            for p in main_el.find_all("p"):
                text = p.get_text(strip=True)
                if len(text) > 80:
                    first_paragraph = text[:500]
                    break

        body_text = main_el.get_text(separator=" ", strip=True) if main_el else ""

        # Minimum content gate
        if len(body_text) < 100:
            return None

        # ── Build embedding text ───────────────────────────────────────────────
        # Weighting strategy:
        #   - Title × 2: strongest topical signal, gets double weight
        #   - Meta description: curated topical summary (very high signal)
        #   - Headings: subtopic coverage (helps match specific sections)
        #   - First paragraph: the topic intro / thesis
        #   - Body text: full coverage for long-tail topic matching
        headings_str = " | ".join(headings) if headings else ""
        embed_parts = [
            title, title,           # doubled for emphasis
            meta_description,
            f"Topics: {headings_str}" if headings_str else "",
            first_paragraph,
            body_text[:6000],
        ]
        embed_text = "\n".join(p for p in embed_parts if p).strip()

        return {
            "url": url,
            "title": title,
            "meta_description": meta_description,
            "headings": headings,
            "first_paragraph": first_paragraph,
            "content": body_text[:8000],  # Stored for query-time snippet search
            "embed_text": embed_text[:8000],
        }

    except Exception as e:
        print(f"  ⚠️  Failed to fetch {url}: {e}")
        return None


# ── Chunking ──────────────────────────────────────────────────────────────────
def chunk_text(text: str,
               words_per_chunk: int = 300,
               overlap_words: int   = 60) -> list[str]:
    """
    Split body text into overlapping word-level windows.

    Why chunking matters:
    A page titled "Introduction to LLMs" covering 20 subtopics (transformers,
    training, inference, applications…) produces a full-page embedding that is
    the *average* of all those subtopics. When you write an article specifically
    about "what is an LLM definition", the average-LLM-page vector and a
    specific-LLM-definition-page vector both score ~63% — indistinguishable.

    With chunks, only the section of "Intro to LLMs" that defines what an LLM
    is gets matched against the query. That chunk scores much higher (85%+)
    than sections about training or inference, so the page correctly rises
    to the top of recommendations.

    Default: 300-word chunks with 60-word overlap ≈ 3–5 chunks per blog post.
    """
    words = text.split()
    if len(words) <= words_per_chunk:
        return [text] if text.strip() else []

    chunks = []
    step = max(1, words_per_chunk - overlap_words)
    for start in range(0, len(words), step):
        chunk = " ".join(words[start : start + words_per_chunk])
        if len(chunk) > 120:  # Skip tiny trailing slivers
            chunks.append(chunk)

    return chunks


# ── Embedding ─────────────────────────────────────────────────────────────────
def get_embedding(text: str) -> list[float]:
    """
    Embed a page using RETRIEVAL_DOCUMENT task type.
    This optimises the vector space for asymmetric retrieval — pages are
    the 'documents' that the query (current editor content) searches against.
    """
    result = gemini.models.embed_content(
        model="gemini-embedding-001",
        contents=text,
        config=genai_types.EmbedContentConfig(task_type="RETRIEVAL_DOCUMENT"),
    )
    return result.embeddings[0].values


# ── Main Indexer ──────────────────────────────────────────────────────────────
async def run_indexer(site_url: str, sitemap_url: str = None):
    """Full crawl → embed → save pipeline."""
    site_url = site_url.rstrip("/")
    print(f"\n🕷️  Starting indexer for: {site_url}")

    # Load existing index so we don't re-embed pages we already have
    index = {}
    if INDEX_FILE.exists():
        with open(INDEX_FILE) as f:
            index = json.load(f)
        print(f"📦 Loaded existing index ({len(index)} pages)")

    async with httpx.AsyncClient(
        headers={"User-Agent": "LinkOpportunitiesBot/1.0 (internal SEO tool)"},
        timeout=20
    ) as client:

        sitemap = sitemap_url or f"{site_url}/sitemap.xml"
        print(f"📋 Fetching sitemap: {sitemap}")
        urls = await get_urls_from_sitemap(sitemap, client)

        if not urls:
            print("⚠️  No URLs found in sitemap. Indexing homepage only.")
            urls = [site_url]

        urls = [u for u in urls if u.startswith(site_url) and not should_skip(u)]
        urls = list(dict.fromkeys(urls))  # Deduplicate

        print(f"✅ Found {len(urls)} pages to index\n")

        indexed = 0
        skipped = 0

        for i, url in enumerate(urls, 1):
            # Skip if already fully indexed with chunks.
            # Re-index if: new page, missing metadata, or missing chunks
            # (chunks are the new addition that fixes score compression).
            existing = index.get(url)
            has_rich  = existing and "meta_description" in existing and "headings" in existing
            has_chunks = existing and "chunks" in existing and len(existing["chunks"]) > 0
            if has_rich and has_chunks:
                print(f"[{i}/{len(urls)}] Skipping (fully indexed): {url}")
                continue

            print(f"[{i}/{len(urls)}] {url}", end=" ... ")

            page = await extract_page_content(url, client)
            if not page:
                print("skipped (no content)")
                skipped += 1
                continue

            try:
                # ── Full-page embedding (weighted embed_text) ──────────────────
                embedding = get_embedding(page["embed_text"])

                # ── Paragraph-level chunk embeddings ───────────────────────────
                # Each chunk is an overlapping 300-word window of the body text.
                # Stored as {text, embedding} pairs — the server uses max-chunk
                # similarity at query time so the page is scored by its most
                # relevant section, not its whole-page average.
                raw_chunks = chunk_text(page["content"])
                chunk_records = []
                for j, chunk in enumerate(raw_chunks):
                    try:
                        chunk_emb = get_embedding(chunk)
                        chunk_records.append({
                            "text":      chunk[:400],   # Store truncated for display
                            "embedding": chunk_emb,
                        })
                        await asyncio.sleep(0.08)       # Rate-limit chunk calls
                    except Exception as ce:
                        print(f"\n  ⚠️  chunk {j} embed error: {ce}")
                        await asyncio.sleep(2)

                index[url] = {
                    "title":            page["title"],
                    "meta_description": page["meta_description"],
                    "headings":         page["headings"],
                    "first_paragraph":  page["first_paragraph"],
                    "content":          page["content"],
                    "embedding":        embedding,
                    "chunks":           chunk_records,   # ← new: section-level vectors
                }

                # Save after every page so progress isn't lost on interruption
                with open(INDEX_FILE, "w") as f:
                    json.dump(index, f)

                meta_flag  = " [+meta]" if page["meta_description"] else ""
                chunk_flag = f" [{len(chunk_records)} chunks]"
                print(f"✓ [{page['title'][:48]}]{meta_flag}{chunk_flag}")
                indexed += 1

                await asyncio.sleep(0.1)

            except Exception as e:
                print(f"embedding error: {e}")
                await asyncio.sleep(2)

    print(f"\n🎉 Done! {indexed} new pages indexed, {skipped} skipped.")
    print(f"📦 Total in index: {len(index)} pages\n")


# ── CLI usage ─────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import sys
    if len(sys.argv) < 2:
        print("Usage: python3 indexer.py https://yoursite.com [sitemap_url]")
        sys.exit(1)

    site = sys.argv[1]
    sitemap = sys.argv[2] if len(sys.argv) > 2 else None
    asyncio.run(run_indexer(site, sitemap))
