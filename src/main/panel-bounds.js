'use strict';

// HUD layout uses CSS pixels. WebContentsView expects window-local DIP.
// Scale both edges once, using the host zoom (not the embedded page or Retina scale).
function panelBounds(window, rect, { clip = false } = {}) {
  if (!rect) return null;
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 || y < 0 || width < 1 || height < 1) return null;
  const right = x + width;
  const bottom = y + height;
  if (!Number.isSafeInteger(right) || !Number.isSafeInteger(bottom)) return null;
  const zoom = window.webContents.getZoomFactor();
  if (!Number.isFinite(zoom) || zoom <= 0) return null;
  const [left, top, endX, endY] = [x, y, right, bottom].map(edge => Math.round(edge * zoom));
  if (![left, top, endX, endY].every(Number.isSafeInteger)) return null;
  const size = window.getContentBounds();
  if (!clip && (endX > size.width || endY > size.height)) return null;
  const w = Math.min(endX, size.width) - left;
  const h = Math.min(endY, size.height) - top;
  return w > 0 && h > 0 ? { x: left, y: top, width: w, height: h } : null;
}

module.exports = { panelBounds };
