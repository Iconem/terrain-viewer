import { getGlobalDispatcher, importScriptInWorkers } from "maplibre-gl"
// The script MapLibre's workers import: maplibre-contour plus the
// tv-contour:// protocol, bundled by Vite into a file of its own.
import contourWorkerEntryUrl from "./contour-worker-entry.js?worker&url"
import { loadTileBitmap } from "./normal-derived-protocol"

/**
 * Contours in MapLibre's workers (Settings, Streaming, "Contours in a worker").
 *
 * Off (the default), ContoursLayer.tsx uses maplibre-contour's DemSource: its
 * own worker for plain http(s) DEMs, but the MAIN thread for every custom
 * scheme (vrt://, lerc://, demdiff://, lrm://, ...), because that worker's
 * fetch() cannot reach the app's protocol handlers.
 *
 * On, the route HarelM described on maplibre-style-spec#1374:
 * - importScriptInWorkers loads contour-worker-entry.js (maplibre-contour
 *   inside) into MapLibre's own workers, where it registers a `tv-contour://`
 *   protocol.
 *   The contour vector source asks for those URLs, MapLibre loads vector
 *   tiles in its workers, so isolines and vector-tile encoding run there.
 * - The worker reads the DEM: plain http(s) by itself, everything else by a
 *   `tv-contour-tile` message to the main thread, answered below with
 *   loadTileBitmap (the same loader every derived mode uses, so every scheme
 *   it knows works). The bitmap is transferred back, not copied.
 *
 * The DEM decode of a custom scheme (a VRT reprojection, a LERC inflate)
 * still runs on the main thread: that is where its handler is registered.
 */
let ready: Promise<void> | null = null

export function ensureContourWorker(): Promise<void> {
  if (ready) return ready
  ready = (async () => {
    const dispatcher = getGlobalDispatcher()
    // Main-thread side: resolve any DEM tile URL a worker asks for.
    dispatcher.registerMessageHandler("tv-contour-tile" as never, (async (_mapId: string, params: { url: string }, abortController: AbortController) => {
      return loadTileBitmap(params.url, abortController.signal)
    }) as never)
    // MapLibre loads a script into a worker in one of two ways: a true
    // `import()` when the address ends in ".mjs", otherwise it fetches the
    // text and runs it through `eval`. The second was used until 2026-12-26,
    // on a Blob: in the MCP app frame (no origin, a content security policy)
    // the worker's fetch of the blob: address failed, and `eval` needs
    // 'unsafe-eval' there anyway, so contours never started. Now the script
    // is a built file of the app, imported from the same address as
    // MapLibre's own worker (what a frame must allow for the map to draw at
    // all). The "#.mjs" fragment only selects the import route; the file
    // keeps Vite's name. Absolute, because the worker's own address may be a
    // blob: or data: one.
    const url = new URL(contourWorkerEntryUrl, document.baseURI)
    url.hash = ".mjs"
    await importScriptInWorkers(url.href)
  })()
  ready.catch(() => { ready = null })
  return ready
}

let counter = 0

/** Sends a DEM to every worker; returns the key its contour URLs carry. A
 *  new configuration for the same prefix replaces the old one. */
export async function configureContourWorker(
  prefix: string,
  dem: { demUrlPattern: string; encoding: string; maxzoom: number },
): Promise<string> {
  await ensureContourWorker()
  const key = `${prefix}-${++counter}`
  await getGlobalDispatcher().broadcast("tv-contour-config" as never, { prefix, key, ...dem } as never)
  return key
}

/** Same options object as maplibre-contour's contourProtocolUrl. */
export function workerContourUrl(key: string, options: Record<string, unknown>): string {
  return `tv-contour://${key}/{z}/{x}/{y}?o=${encodeURIComponent(JSON.stringify(options))}`
}
