---
name: contour-worker
description: The "Contours in a Worker" setting (2026-11-16) - maplibre-contour inside MapLibre's own workers via importScriptInWorkers, DEM tiles answered from the main thread; gotchas and how it was tested
type: project
---

Since 2026-11-18 there is no switch: `contourWorkerAtom` was removed and ContoursLayer.tsx's `contourWorker` is a constant `true` (the old DemSource paths stay, unreachable, until Jonathan says to delete them). It routes ContoursLayer.tsx
through `lib/contour-worker-client.ts` + `lib/contour-worker-entry.js` instead
of maplibre-contour's DemSource. HarelM's suggestion on maplibre-style-spec#1374
(2026-11-15); it makes our maplibre-contour#434 request unnecessary.

- The worker script is `lib/contour-worker-entry.js`, an ES module that
  imports maplibre-contour, bundled by Vite into its own file
  (`?worker&url`) and loaded with `importScriptInWorkers(<absolute address> + "#.mjs")`.
  MapLibre 6 imports a script whose address ends in ".mjs" with a true
  `import()`; any other address is fetched as text and run through `eval`.
  Until 2026-12-26 it was a Blob (UMD text plus a plain body) on that second
  route: in a frame without an origin (sandbox without allow-same-origin: the
  MCP app frame, any sandboxed embed) the worker's fetch of the page's blob:
  address fails ("[ContoursLayer] Worker init error: Failed to fetch", five
  times, no contours), and under a content security policy `eval` is refused
  as well. Proven in headed Chrome with `mcp/host-test.mjs`
  (`HOST_ARGS` with the contours mode, `TV_BASE_URL` on a local build).
- `tv-contour://<key>/{z}/{x}/{y}?o=<JSON>` is registered in the workers; MapLibre
  loads vector tiles there, so isolines run off the main thread.
- DEM reads: http(s) fetched in the worker; any other scheme goes to the main
  thread as a `tv-contour-tile` message answered by `loadTileBitmap`.
- **Gotcha:** a worker message to the main thread must carry
  `targetMapId: "global-dispatcher"`. Without it every map's actor receives it
  and the ones without the handler complete it with null.
- **Gotcha when testing in the preview browser:** import maplibre-gl with the
  same `?v=` query the app uses, or you get a second module copy with its own
  worker pool and broadcasts hang.
- Verified 2026-11-16 in the preview browser without rendering (a test script
  in the workers called `self.makeRequest` on a `tv-contour://` URL): Mapterhorn
  53 KB tile in 0.27 s, LRM over Mapterhorn 50 KB in 1.1 s. Drawn contours not
  yet checked in a real browser.
- "cog-local" and the client COG path keep their own single worker (lib/cog-contour-worker.ts).
- MapLibre's pool is 4 workers since 2026-11-18 (src/main.tsx, was 1 on Chrome): each worker has its own LocalDemManager and cache. Timings in [[raster-compute-worker]].
- Fixed 2026-11-18: with the switch OFF, LRM contours were empty (a bitmap wrapped as PNG bytes); buildLrmDemSource now goes through buildRegistryDemSource.

**Why:** custom-scheme contours (VRT, LERC, demdiff, LRM) were traced on the main thread.
**How to apply:** always on since 2026-11-18; buildRegistryDemSource/buildLrmDemSource and the toggle were deleted on 2026-12-02, so the worker is the only contour path besides the COG worker.
