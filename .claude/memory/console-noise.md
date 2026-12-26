---
name: console-noise
description: Console errors and warnings fixed on 2026-12-26 (contours in a sandboxed frame, split-view dependency list, center tile, HEAD probe, isoline maxzoom) and the ones left, with how to reproduce
type: project
---

Fixed on 2026-12-26 (branch `fix/console-errors`):

- "[ContoursLayer] Worker init error" in a frame without an origin: see [[contour-worker]].
- "The final argument passed to useEffect changed size between renders" on
  every split on and off: a dependency list with one entry per ACTIVE view
  (the host-down fix effect in TerrainViewer.tsx). A dependency list spreads
  `VIEW_IDS`, never `activeViewIds`.
- "Failed to fetch center tile": dem-core's `CenterTileError` says whether the
  source simply has no tile there (`isMissingTileError`: silent, and the live
  shadow and Phong/Matcap layers do not ask again) or a fault (one warning
  per layer). A loader that answers null on a bad status calls
  `noteTileHttpStatus`, or a 500 reads as "no tile".
- A CORS error on every load: the max-zoom probe (lib/tile-max-zoom.ts) sent
  HEAD to the AWS bucket, which allows GET only. Hosts that refuse HEAD are
  remembered.
- "Unable to update <Source> prop: maxzoom": the isoline sources' keys lacked
  the max zoom, so the probed ceiling never reached them either.

Left, not fixable from the page's code:

- "Failed to load resource: 404" lines for Mapterhorn tiles at sea and above
  the depth it has at a place (MapLibre's own requests, the probe's steps).
  The browser prints them whatever the code does; only knowing the coverage
  beforehand would avoid the requests.
- MapLibre's "Max vertices per segment is 65535" on dense contour tiles.
- A tile that fails with a server error is asked again on every frame by the
  live shadow and Phong layers (625 requests in 18 s with a simulated 500):
  no backoff. Not changed.
- `wasm-eval` report in the MCP frame without `'wasm-unsafe-eval'` (LERC, the COG reader).

**How to reproduce:** headed Chrome (playwright-core from `slides/node_modules`,
`channel: "chrome"`), dev build, drive `window.__tv.setState` (split styles,
grid layouts, modes) and `__tv.mapRefs.A.current.getMap().jumpTo`, collect
`console` and `response` events. The coast of the Netherlands (53.0, 4.68)
shows the missing sea tiles.
