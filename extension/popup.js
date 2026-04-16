/**
 * popup.js — Extension Settings Popup
 * Handles: indexing trigger, status check, settings persistence
 */

document.addEventListener('DOMContentLoaded', async () => {
  // ── Load saved settings ──────────────────────────────────────────────────
  const saved = await chrome.storage.local.get(['siteUrl', 'sitemapUrl', 'backendUrl']);

  if (saved.siteUrl)    document.getElementById('siteUrl').value    = saved.siteUrl;
  if (saved.sitemapUrl) document.getElementById('sitemapUrl').value = saved.sitemapUrl;
  if (saved.backendUrl) document.getElementById('backendUrl').value = saved.backendUrl;

  // ── Index button ──────────────────────────────────────────────────────────
  document.getElementById('indexBtn').addEventListener('click', async () => {
    const siteUrl    = document.getElementById('siteUrl').value.trim();
    const sitemapUrl = document.getElementById('sitemapUrl').value.trim();
    const backendUrl = document.getElementById('backendUrl').value.trim();
    const status     = document.getElementById('status');

    if (!siteUrl) {
      status.innerHTML = '⚠️ Please enter a site URL first.';
      return;
    }

    // Save settings
    await chrome.storage.local.set({ siteUrl, sitemapUrl, backendUrl });

    status.innerHTML = '⏳ Connecting to backend…';

    try {
      const body = { site_url: siteUrl };
      if (sitemapUrl) body.sitemap_url = sitemapUrl;

      const res = await fetch(`${backendUrl}/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        status.innerHTML = `❌ ${err.detail || 'Server error'}`;
        return;
      }

      status.innerHTML = `
        ✅ Indexing started for <strong>${siteUrl}</strong><br>
        <span style="font-size:11px;color:#64748b">Watch your terminal for progress. This may take a few minutes.</span>
      `;

    } catch {
      status.innerHTML = `
        <span class="badge badge-red">❌ Backend offline</span><br>
        <span style="font-size:11px;color:#64748b;margin-top:4px;display:block">
          Run: <code style="background:#f1f5f9;padding:1px 4px;border-radius:3px">python server.py</code>
        </span>
      `;
    }
  });

  // ── Status button ─────────────────────────────────────────────────────────
  document.getElementById('statusBtn').addEventListener('click', async () => {
    const backendUrl = document.getElementById('backendUrl').value.trim();
    const status     = document.getElementById('status');

    status.innerHTML = '⏳ Checking…';

    try {
      const res  = await fetch(`${backendUrl}/status`);
      const data = await res.json();

      if (data.indexed_pages > 0) {
        status.innerHTML = `
          <span class="badge badge-green">✅ ${data.indexed_pages} pages indexed</span><br>
          <span style="font-size:11px;color:#64748b;margin-top:4px;display:block">
            Ready to suggest links as you write!
          </span>
        `;
      } else {
        status.innerHTML = `
          <span class="badge badge-red">⚠️ Index is empty</span><br>
          <span style="font-size:11px;color:#64748b;margin-top:4px;display:block">
            Enter your site URL above and click "Index My Site".
          </span>
        `;
      }
    } catch {
      status.innerHTML = `<span class="badge badge-red">❌ Backend not reachable</span>`;
    }
  });
});
