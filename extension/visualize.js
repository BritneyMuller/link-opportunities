// ── Config ────────────────────────────────────────────────────────────────────
const params      = new URLSearchParams(location.search);
const BACKEND_URL = params.get('backend') || 'http://127.0.0.1:8000';
const CURRENT_URL = params.get('current') || '';

// ── State ─────────────────────────────────────────────────────────────────────
let allPoints   = [];
let sections    = {};     // section label → { color, count }
let filterQuery = '';
let hoveredIdx  = -1;

// Pan/zoom state
let panX = 0, panY = 0, scale = 1;
let isPanning = false, panStartX = 0, panStartY = 0, panStartPanX = 0, panStartPanY = 0;

// Data bounds (in data space)
let minX, maxX, minY, maxY, rangeX, rangeY;

const canvas   = document.getElementById('canvas');
const ctx      = canvas.getContext('2d');
const tooltip  = document.getElementById('tooltip');
const overlay  = document.getElementById('overlay');

// ── Fetch data ────────────────────────────────────────────────────────────────
async function loadData() {
  overlay.innerHTML = '<div class="spinner"></div><span>Fetching embedding data…</span>';
  overlay.style.display = 'flex';

  try {
    const res  = await fetch(`${BACKEND_URL}/visualize`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    if (!data.points?.length) {
      overlay.innerHTML = `<span>⚠️ No pages indexed yet.<br><small>Use the popup to index your site first.</small></span>`;
      return;
    }

    allPoints = data.points;
    buildSections();
    computeBounds();
    resetView();
    updateStats(data);
    buildLegend();
    overlay.style.display = 'none';
    draw();

  } catch (e) {
    overlay.innerHTML = `<span>❌ Could not reach backend.<br><small>${e.message}</small><br><small style="color:#94a3b8">Is <code>python3 server.py</code> running?</small></span>`;
  }
}

// ── Section coloring ──────────────────────────────────────────────────────────
// Color each dot by the first URL path segment (e.g. /blog/, /products/).
// This lets you see at a glance whether topically related pages cluster together.
function getSection(url) {
  try {
    const path = new URL(url).pathname;
    const seg  = path.split('/').filter(Boolean)[0];
    return seg ? `/${seg}/` : '/ (root)';
  } catch { return '(other)'; }
}

function sectionColor(label) {
  // Deterministic hue from label text
  let hash = 5381;
  for (let i = 0; i < label.length; i++) {
    hash = ((hash << 5) + hash) ^ label.charCodeAt(i);
  }
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue}, 65%, 52%)`;
}

function buildSections() {
  sections = {};
  for (const p of allPoints) {
    const sec = getSection(p.url);
    if (!sections[sec]) sections[sec] = { color: sectionColor(sec), count: 0 };
    sections[sec].count++;
    p._section = sec;
    p._color   = sections[sec].color;
    p._isCurrent = CURRENT_URL && p.url === CURRENT_URL;
  }
}

// ── Bounds & view ─────────────────────────────────────────────────────────────
function computeBounds() {
  const xs = allPoints.map(p => p.x);
  const ys = allPoints.map(p => p.y);
  minX = Math.min(...xs); maxX = Math.max(...xs);
  minY = Math.min(...ys); maxY = Math.max(...ys);
  // Add 10% padding
  const padX = (maxX - minX) * 0.10;
  const padY = (maxY - minY) * 0.10;
  minX -= padX; maxX += padX;
  minY -= padY; maxY += padY;
  rangeX = maxX - minX || 1;
  rangeY = maxY - minY || 1;
}

function resetView() {
  panX = 0; panY = 0; scale = 1;
}

// ── Coordinate transforms ─────────────────────────────────────────────────────
// Data → canvas pixel (accounting for pan/zoom)
function toCanvas(dx, dy) {
  const W = canvas.width, H = canvas.height;
  const bx = ((dx - minX) / rangeX) * W;
  const by = ((dy - minY) / rangeY) * H;
  return [
    (bx - W / 2) * scale + W / 2 + panX,
    (by - H / 2) * scale + H / 2 + panY,
  ];
}

// Canvas pixel → data space
function toData(cx, cy) {
  const W = canvas.width, H = canvas.height;
  const bx = (cx - panX - W / 2) / scale + W / 2;
  const by = (cy - panY - H / 2) / scale + H / 2;
  return [
    bx / W * rangeX + minX,
    by / H * rangeY + minY,
  ];
}

// ── Stats / legend ────────────────────────────────────────────────────────────
function updateStats(data) {
  const visible = visiblePoints().length;
  document.getElementById('stat-pages').textContent    = data.total;
  document.getElementById('stat-filter').textContent   = visible;
  document.getElementById('stat-sections').textContent = Object.keys(sections).length;
  document.getElementById('stat-variance').textContent = `${data.variance_explained}%`;
  document.getElementById('variance-fill').style.width = `${Math.min(data.variance_explained, 100)}%`;
}

let activeSection = null;

function buildLegend() {
  const container = document.getElementById('legend-items');
  container.innerHTML = '';
  const sorted = Object.entries(sections).sort((a, b) => b[1].count - a[1].count);
  for (const [label, { color, count }] of sorted) {
    const item = document.createElement('div');
    item.className = 'legend-item';
    item.innerHTML = `
      <div class="legend-dot" style="background:${color}"></div>
      <span class="legend-label" title="${label}">${label}</span>
      <span class="legend-count">${count}</span>
    `;
    item.addEventListener('click', () => {
      activeSection = activeSection === label ? null : label;
      item.style.background = activeSection === label ? '#fde7d8' : '';
      document.getElementById('search').value = '';
      filterQuery = '';
      draw();
      updateFilterCount();
    });
    container.appendChild(item);
  }
}

function visiblePoints() {
  const q = filterQuery.toLowerCase();
  return allPoints.filter(p => {
    if (activeSection && p._section !== activeSection) return false;
    if (!q) return true;
    return p.title.toLowerCase().includes(q) || p.url.toLowerCase().includes(q);
  });
}

function updateFilterCount() {
  document.getElementById('stat-filter').textContent = visiblePoints().length;
}

// ── Draw ──────────────────────────────────────────────────────────────────────
const DOT_R = 6;

function draw() {
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  // Light grid lines to give spatial reference
  ctx.strokeStyle = '#f1f5f9';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 10; i++) {
    const x = (i / 10) * W; const y = (i / 10) * H;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }

  // Axis labels: "← unrelated  |  related →"  (rough guide)
  ctx.fillStyle = '#cbd5e1';
  ctx.font = '10px Poppins, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('← semantically distant', W * 0.18, H - 8);
  ctx.fillText('semantically close →',   W * 0.82, H - 8);

  const visible = new Set(visiblePoints().map(p => p.url));
  const q = filterQuery.toLowerCase();

  for (let i = 0; i < allPoints.length; i++) {
    const p = allPoints[i];
    const [cx, cy] = toCanvas(p.x, p.y);

    // Skip points outside canvas
    if (cx < -20 || cx > W + 20 || cy < -20 || cy > H + 20) continue;

    const isVisible = visible.has(p.url);
    const isHovered = i === hoveredIdx;
    const isCurrent = p._isCurrent;

    const r = isHovered ? DOT_R + 3 : isCurrent ? DOT_R + 2 : DOT_R;

    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);

    if (!isVisible) {
      ctx.fillStyle = 'rgba(200,210,220,0.25)';
      ctx.fill();
      continue;
    }

    // Current page: special ring
    if (isCurrent) {
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.strokeStyle = '#F15722';
      ctx.lineWidth = 3;
      ctx.stroke();
      // Inner dot
      ctx.beginPath();
      ctx.arc(cx, cy, r - 3, 0, Math.PI * 2);
      ctx.fillStyle = '#F15722';
      ctx.fill();
    } else {
      ctx.fillStyle = isHovered ? lighten(p._color) : p._color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.8)';
      ctx.lineWidth = isHovered ? 2 : 1.5;
      ctx.stroke();
    }

    // Label: only show on hover or if very few points
    if (isHovered || allPoints.length <= 12) {
      ctx.fillStyle = '#1e293b';
      ctx.font = `${isHovered ? 600 : 400} 11px Poppins, sans-serif`;
      ctx.textAlign = 'left';
      const label = p.title.length > 32 ? p.title.slice(0, 32) + '…' : p.title;
      // White backing for readability
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillRect(cx + r + 3, cy - 9, tw + 6, 14);
      ctx.fillStyle = isHovered ? '#F15722' : '#1e293b';
      ctx.fillText(label, cx + r + 6, cy + 1);
    }
  }
}

function lighten(color) {
  // Turn hsl(H, S%, L%) → hsl(H, S%, L%+15%)
  return color.replace(/(\d+)%\)$/, (_, l) => `${Math.min(Number(l) + 15, 90)}%)`);
}

// ── Resize ────────────────────────────────────────────────────────────────────
function resize() {
  const wrap = document.getElementById('canvas-wrap');
  canvas.width  = wrap.clientWidth;
  canvas.height = wrap.clientHeight;
  draw();
}
window.addEventListener('resize', resize);

// ── Interaction ───────────────────────────────────────────────────────────────
function hitTest(mx, my) {
  for (let i = 0; i < allPoints.length; i++) {
    const [cx, cy] = toCanvas(allPoints[i].x, allPoints[i].y);
    const dx = cx - mx, dy = cy - my;
    if (dx * dx + dy * dy <= (DOT_R + 4) ** 2) return i;
  }
  return -1;
}

canvas.addEventListener('mousemove', (e) => {
  if (isPanning) {
    panX = panStartPanX + (e.clientX - panStartX);
    panY = panStartPanY + (e.clientY - panStartY);
    draw();
    return;
  }

  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  const idx = hitTest(mx, my);

  if (idx !== hoveredIdx) {
    hoveredIdx = idx;
    canvas.style.cursor = idx >= 0 ? 'pointer' : 'crosshair';
    draw();
  }

  if (idx >= 0) {
    const p = allPoints[idx];
    const headsHtml = p.headings?.length
      ? `<div class="tt-head">${p.headings.map(h => `<span class="tt-chip">${h}</span>`).join('')}</div>`
      : '';
    tooltip.innerHTML = `
      <div class="tt-title">${p.title}</div>
      <div class="tt-url">${p.url}</div>
      ${p.meta ? `<div class="tt-meta">${p.meta}</div>` : ''}
      ${headsHtml}
      <div class="tt-coords">PCA: (${p.x.toFixed(3)}, ${p.y.toFixed(3)})</div>
    `;
    // Position tooltip — keep within window
    const tipW = 290, tipH = 160;
    let tx = e.clientX + 16, ty = e.clientY - 20;
    if (tx + tipW > window.innerWidth)  tx = e.clientX - tipW - 10;
    if (ty + tipH > window.innerHeight) ty = window.innerHeight - tipH - 10;
    tooltip.style.left = tx + 'px';
    tooltip.style.top  = ty + 'px';
    tooltip.classList.add('visible');
  } else {
    tooltip.classList.remove('visible');
  }
});

canvas.addEventListener('mouseleave', () => {
  hoveredIdx = -1;
  tooltip.classList.remove('visible');
  draw();
});

canvas.addEventListener('click', (e) => {
  if (Math.abs(e.clientX - panStartX) > 4) return; // was a drag
  const rect = canvas.getBoundingClientRect();
  const idx  = hitTest(e.clientX - rect.left, e.clientY - rect.top);
  if (idx >= 0) window.open(allPoints[idx].url, '_blank');
});

// Pan
canvas.addEventListener('mousedown', (e) => {
  isPanning = true;
  panStartX    = e.clientX; panStartY    = e.clientY;
  panStartPanX = panX;      panStartPanY = panY;
  canvas.style.cursor = 'grabbing';
});
window.addEventListener('mouseup', () => {
  isPanning = false;
  canvas.style.cursor = hoveredIdx >= 0 ? 'pointer' : 'crosshair';
});

// Scroll to zoom
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const rect  = canvas.getBoundingClientRect();
  const mx    = e.clientX - rect.left, my = e.clientY - rect.top;
  const delta = e.deltaY > 0 ? 0.85 : 1.18;
  // Zoom toward cursor
  panX = mx + (panX - mx) * delta;
  panY = my + (panY - my) * delta;
  scale = Math.max(0.2, Math.min(scale * delta, 30));
  draw();
}, { passive: false });

// ── Controls ──────────────────────────────────────────────────────────────────
document.getElementById('search').addEventListener('input', (e) => {
  filterQuery   = e.target.value;
  activeSection = null;
  document.querySelectorAll('.legend-item').forEach(el => el.style.background = '');
  draw();
  updateFilterCount();
});

document.getElementById('refresh-btn').addEventListener('click', () => {
  allPoints = [];
  loadData();
});

document.getElementById('reset-btn').addEventListener('click', () => {
  resetView();
  draw();
});

// ── Boot ──────────────────────────────────────────────────────────────────────
resize();
loadData();
