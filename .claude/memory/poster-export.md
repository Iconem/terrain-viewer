---
name: poster-export
description: Poster export internals - why it was slow, the offscreen map's MapLibre 6.13 gotchas for off-axis pieces, tile classification, custom layers copied to the print map (posterClone), pixel radii scaled to the print's zoom, what was measured
type: project
---

Poster export (`lib/poster.ts`, `lib/poster-render.ts`, `components/PosterExport.tsx`) left beta on 2026-12-26.

**Why it was slow (fixed).** The offscreen canvas was always 2000 x 2000 px whatever the piece: an A4 at 150 dpi loaded 36 DEM tiles where 20 are needed, an A3 landscape drew a second full canvas for a 264 px strip, a 30 cm square at 300 dpi took 4 pieces. Those tiles are one zoom deeper than the live map's, so none are cached. Drawing is about 0.3 s; the time is tile download. Now the canvas is the piece plus a 100 px margin, up to 4096 px (or the GPU's limit), in a multiple of `96 / gcd(dpi, 96)` CSS px.

**MapLibre 6.13 gotchas for the offscreen map.**
- The camera's transform is `map._camera.transform`; `map.transform` is undefined. Use `transformOf(map)`.
- "As seen" pieces are sub-frusta: same camera, the centre of perspective moved off the canvas' centre (`setCentreOfPerspective` redefines `_helper.centerPoint`, and wraps `clone` because symbol placement works on a clone). `EdgeInsets` padding cannot do it: it is clamped to the canvas.
- A style load swaps the transform (projection migration) and the shift is lost: wait for the style, set the shift, and check it again after idle.
- Sources recompute their tile cover only on a `move` event: `map.fire("move")` after the shift, or the last piece lacks terrain tiles.
- The sky shader places the horizon from the canvas' centre, wrong for an off-axis piece: the sheet's sky is painted in 2D (`paintSky`) and the style's sky colours are made transparent so only the fog is left to MapLibre.

**Tile classification.** A raster source whose address is a protocol is "computed" (half as deep, counted as terrain) unless its id holds basemap, overlay or imagery: dated imagery and COGs also come through protocols (`gehist://`, `cog://`).

**Custom layers (2026-12-26).** The live Phong, Matcap, terrain shadow and building shadow layers are MapLibre custom layers: not in `getStyle()`, so a live four-light or matcap poster was a blank sheet and live shadows were missing. A custom layer is drawn on a poster when its implementation has `posterClone()` (a new instance for the print map's WebGL context, same options) and, if it fetches by itself, `posterBusy()`: MapLibre's `idle` does not know about its tiles, so `renderMapInto` loops idle, layers at rest, idle. `posterCustomLayerPlan` (pure, tested) puts each copy under the layer it is under on screen. A custom layer without `posterClone` (3D landmarks, the Allmaps warp) is named in the panel (`posterUndrawnLayers`). To make a new custom layer printable, give it those two methods; it must take its pixel density from `map.getPixelRatio()`, not `window.devicePixelRatio` (the print map has its own).

**Pixel radii (2026-12-26).** `printModeAddress` rewrites the tile address of sky view, openness, local dominance and the pyramid LRM for the print's deeper tile zoom (radius doubled per zoom, `k` plus one), so they cover the ground they cover on screen. Do not rewrite `shadow://` (or `phong://`): their protocols drop a request whose light or radius is not the live map's newest (`noteMapShadowLight`), and the export then never comes to rest (seen: A3 300 dpi stuck at "138 of 138 tiles").

**Testing trap.** A 3D view at pitch 0 opens the panel on "As seen": set `view: "topdown"` after opening to test the flat path (the live layers draw through `render()` top-down and through `renderToTerrainTile` as seen).

**Not bugs.** A blurry strip on a Google Earth historical poster is the date's capture ending at a Keyhole packet boundary: `_pickTileForPath` keeps the exact date, coarser, by design. Patch edges in Esri imagery are Esri's mosaic; the seams are at the middle of the picture.

**River REM.** The trend grid is one module-level grid (`slot.grid`); the offscreen map reads it, so pieces agree. `riverRemTrendExtent()` feeds the panel's "frame past the computed area" warning.

**How to apply:** measure with a cold cache and alternate old and new, since tile server speed swings more than the code does. Dev handles: `window.__tvPoster` (open, setOptions, setFrame, last) and `window.__tvPosterMap` during an export.
