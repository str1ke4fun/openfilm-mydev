// Group per-frame boxes into temporal tracks. Used by `overlays` to turn a
// stream of detections into lasting decorations (logos, subtitles, lower thirds).
/**
 * @typedef {{ t: number, x: number, y: number, w: number, h: number }} Box
 * @typedef {{ t0: number, t1: number, frames: number, box: { x: number, y: number, w: number, h: number }, boxes: Box[] }} Track
 */

/**
 * @param {Box} a
 * @param {Box} b
 */
function iou(a, b) {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  const overlap = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const union = a.w * a.h + b.w * b.h - overlap;
  return union > 0 ? overlap / union : 0;
}

/**
 * @param {Box[]} boxes
 * @param {{ iou?: number, gap?: number }} [options]
 * @returns {Track[]}
 */
export function clusterBoxes(boxes, { iou: minIou = 0.5, gap = 0.5 } = {}) {
  const sorted = [...boxes].sort((a, b) => a.t - b.t);
  /** @type {Box[][]} */
  const groups = [];
  for (const box of sorted) {
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < groups.length; i++) {
      const last = groups[i][groups[i].length - 1];
      if (box.t - last.t > gap) continue;
      const score = iou(last, box);
      if (score >= minIou && score > bestScore) {
        best = i;
        bestScore = score;
      }
    }
    if (best >= 0) groups[best].push(box);
    else groups.push([box]);
  }
  return groups.map((group) => {
    const xs = group.map((box) => box.x);
    const ys = group.map((box) => box.y);
    const ws = group.map((box) => box.w);
    const hs = group.map((box) => box.h);
    const median = (values) => {
      const ordered = [...values].sort((a, b) => a - b);
      return ordered[Math.floor(ordered.length / 2)];
    };
    return {
      t0: group[0].t,
      t1: group[group.length - 1].t,
      frames: group.length,
      box: { x: median(xs), y: median(ys), w: median(ws), h: median(hs) },
      boxes: group,
    };
  });
}
