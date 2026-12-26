// Outlines for the landmark catalogs: the geometry scripts/build-landmark-index.mjs and
// scripts/build-landmarks-opencities.mjs share. Metres east (x) and north (y) of a model's anchor.

export const LOW_M = 2.5 // what stays under it is ground, not a building
export const TOLERANCE_M = 1.5 // outline simplification; the library shrinks an outline by 1.5 m
export const MIN_PART_M2 = 45 // with its margin: a part of about 4 m by 4 m
export const MIN_HOLE_M2 = 5000 // inside the walls of the Tower of London, not the arena of the Colosseum
export const MARGIN_M = 1.5 // what the library takes off every outline, given back to the drawn ones

export const M_PER_DEG = (2 * Math.PI * 6378137) / 360
export const toLngLat = ([lng, lat], [x, y]) => [lng + x / (M_PER_DEG * Math.cos((lat * Math.PI) / 180)), lat + y / M_PER_DEG]
export const toMetres = ([lng, lat], [x, y]) => [(x - lng) * M_PER_DEG * Math.cos((lat * Math.PI) / 180), (y - lat) * M_PER_DEG]
export const ringArea = (ring) => ring.reduce((a, p, i) => { const q = ring[(i + 1) % ring.length]; return a + p[0] * q[1] - q[0] * p[1] }, 0) / 2

/** Douglas-Peucker on a closed ring (open list of points), split at its two farthest points. */
export function simplify(ring, tolerance) {
  const line = (pts) => {
    if (pts.length < 3) return pts
    const [a, b] = [pts[0], pts[pts.length - 1]]
    const len = Math.hypot(b[0] - a[0], b[1] - a[1])
    let worst = 0, at = 0
    for (let i = 1; i < pts.length - 1; i++) {
      const d = len ? Math.abs((b[0] - a[0]) * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * (b[1] - a[1])) / len : Math.hypot(pts[i][0] - a[0], pts[i][1] - a[1])
      if (d > worst) { worst = d; at = i }
    }
    return worst <= tolerance ? [a, b] : [...line(pts.slice(0, at + 1)).slice(0, -1), ...line(pts.slice(at))]
  }
  const far = (from) => ring.reduce((best, p, i) => (Math.hypot(p[0] - from[0], p[1] - from[1]) > Math.hypot(ring[best][0] - from[0], ring[best][1] - from[1]) ? i : best), 0)
  const i = far(ring[0]), turned = [...ring.slice(i), ...ring.slice(0, i)]
  const j = turned.reduce((best, p, k) => (Math.hypot(p[0] - turned[0][0], p[1] - turned[0][1]) > Math.hypot(turned[best][0] - turned[0][0], turned[best][1] - turned[0][1]) ? k : best), 0)
  return [...line(turned.slice(0, j + 1)).slice(0, -1), ...line([...turned.slice(j), turned[0]]).slice(0, -1)]
}

/** The model seen from above as polygons, in metres. `standing`: only what reaches the ground. */
export function silhouette(triangles, standing) {
  const used = triangles.filter((t) => {
    const low = Math.min(t[1], t[4], t[7]), high = Math.max(t[1], t[4], t[7])
    return standing ? low < 3 && high > 6 : high > LOW_M
  })
  if (!used.length) return []
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const t of used) for (let k = 0; k < 9; k += 3) {
    x0 = Math.min(x0, t[k]); x1 = Math.max(x1, t[k]); y0 = Math.min(y0, -t[k + 2]); y1 = Math.max(y1, -t[k + 2])
  }
  const cell = Math.max(0.5, Math.max(x1 - x0, y1 - y0) / 2000)
  const PAD = 8
  const w = Math.ceil((x1 - x0) / cell) + 2 * PAD, h = Math.ceil((y1 - y0) / cell) + 2 * PAD
  let mask = new Uint8Array(w * h)
  const px = (x) => (x - x0) / cell + PAD, py = (z) => (-z - y0) / cell + PAD
  for (const t of used) {
    const p = [[px(t[0]), py(t[2])], [px(t[3]), py(t[5])], [px(t[6]), py(t[8])]]
    for (let e = 0; e < 3; e++) {
      const [a, b] = [p[e], p[(e + 1) % 3]]
      const steps = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) * 1.5) || 1
      for (let s = 0; s <= steps; s++) mask[Math.floor(a[1] + ((b[1] - a[1]) * s) / steps) * w + Math.floor(a[0] + ((b[0] - a[0]) * s) / steps)] = 1
    }
    const top = Math.max(0, Math.floor(Math.min(p[0][1], p[1][1], p[2][1]))), bottom = Math.min(h - 1, Math.ceil(Math.max(p[0][1], p[1][1], p[2][1])))
    for (let y = top; y <= bottom; y++) {
      const c = y + 0.5, xs = []
      for (let e = 0; e < 3; e++) {
        const [a, b] = [p[e], p[(e + 1) % 3]]
        if ((a[1] > c) !== (b[1] > c)) xs.push(a[0] + ((c - a[1]) * (b[0] - a[0])) / (b[1] - a[1]))
      }
      if (xs.length === 2) for (let x = Math.ceil(Math.min(...xs) - 0.5); x + 0.5 <= Math.max(...xs); x++) mask[y * w + x] = 1
    }
  }
  // Close gaps of up to about 2 m: thin parts, seams between pieces.
  const grow = (from, value) => {
    const out = from.slice()
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      if (from[i] !== value && (from[i - 1] === value || from[i + 1] === value || from[i - w] === value || from[i + w] === value)) out[i] = value
    }
    return out
  }
  const r = cell > 1 ? 1 : 2
  for (let k = 0; k < r; k++) mask = grow(mask, 1)
  for (let k = 0; k < r; k++) mask = grow(mask, 0)
  for (let k = 0; k < Math.min(PAD - 1 - r, Math.round(MARGIN_M / cell)); k++) mask = grow(mask, 1)
  // Holes are filled (Overture's parts of the Colosseum are whole rings), but for the largest,
  // where other buildings stand; specks are dropped.
  const seen = new Uint8Array(w * h)
  for (let i = 0; i < mask.length; i++) {
    if (seen[i]) continue
    const value = mask[i], region = [i]
    let edge = false
    seen[i] = 1
    for (let k = 0; k < region.length; k++) {
      const q = region[k], x = q % w
      if (x === 0 || x === w - 1 || q < w || q >= w * (h - 1)) edge = true
      for (const n of [x > 0 ? q - 1 : -1, x < w - 1 ? q + 1 : -1, q - w, q + w]) if (n >= 0 && n < mask.length && !seen[n] && mask[n] === value) { seen[n] = 1; region.push(n) }
    }
    const area = region.length * cell * cell
    if (value ? area < MIN_PART_M2 : !edge && (standing || area < MIN_HOLE_M2)) for (const q of region) mask[q] = value ? 0 : 1
  }
  // Cell edges between inside and outside, inside on the left, joined into rings.
  const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] === 1
  const next = new Map()
  const push = (ax, ay, bx, by) => { const k = ay * (w + 1) + ax; const v = by * (w + 1) + bx; next.has(k) ? next.get(k).push(v) : next.set(k, [v]) }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (at(x, y)) {
    if (!at(x, y - 1)) push(x, y, x + 1, y)
    if (!at(x + 1, y)) push(x + 1, y, x + 1, y + 1)
    if (!at(x, y + 1)) push(x + 1, y + 1, x, y + 1)
    if (!at(x - 1, y)) push(x, y + 1, x, y)
  }
  const polygons = [], holes = []
  for (const start of next.keys()) {
    while (next.get(start)?.length) {
      const ring = []
      let k = start
      do { ring.push([((k % (w + 1)) - PAD) * cell + x0, (Math.floor(k / (w + 1)) - PAD) * cell + y0]); k = next.get(k).pop() } while (k !== start)
      const simple = simplify(ring, TOLERANCE_M)
      if (simple.length >= 3) ringArea(ring) > 0 ? polygons.push([simple]) : holes.push(simple)
    }
  }
  const inside = ([x, y], ring) => ring.reduce((odd, p, i) => { const q = ring[(i + 1) % ring.length]; return (p[1] > y) !== (q[1] > y) && x < ((q[0] - p[0]) * (y - p[1])) / (q[1] - p[1]) + p[0] ? !odd : odd }, false)
  for (const hole of holes) polygons.filter(([outer]) => inside(hole[0], outer)).sort(([a], [b]) => Math.abs(ringArea(a)) - Math.abs(ringArea(b)))[0]?.push(hole)
  return polygons
}

// --- Polylines (Google's encoding, in steps of 0.000005 degree: about 0.5 m) ---------------

export const STEPS = 2e5 // the same in lib/landmark-sources.ts
export function encodeRing(ring) {
  let out = "", px = 0, py = 0
  const put = (n) => { let v = n < 0 ? ~(n << 1) : n << 1; while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5 } out += String.fromCharCode(v + 63) }
  for (const [lng, lat] of ring) { const x = Math.round(lng * STEPS), y = Math.round(lat * STEPS); put(y - py); put(x - px); px = x; py = y }
  return out
}
export const encodePolygons = (polygons) => polygons.map((rings) => rings.map(encodeRing).join(" "))
