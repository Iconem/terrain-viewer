// What every mode is, whatever it computes: a tile scheme of its own
// registered with MapLibre, a source to add to the map, options that can
// change (`set`), the number under a point (`valueAt`), a colour ramp
// (`ramp`), and `remove`.
import { toTileImage, terrariumToElevation, type DemSource, type TileImage } from "@iconem/dem-core"
import { rampColors, rampTable, type RampName, type RampOptions } from "./ramps.ts"

/** The two functions of MapLibre GL JS a mode calls: pass the `maplibregl`
 *  your app already imports. */
export interface MapLibreProtocols {
  addProtocol(scheme: string, handler: (params: { url: string }, abortController: AbortController) => Promise<{ data: TileImage }>): void
  removeProtocol(scheme: string): void
}

/** The part of a MapLibre map `addTo` and `set` use. */
export interface MapWithSources {
  addSource(id: string, source: never): unknown
  getSource(id: string): unknown
}

export interface ModeSource {
  /** "raster-dem": the measure as Terrarium, for a `color-relief` (or
   *  `hillshade`) layer. "raster": a picture, for a `raster` layer. */
  type: "raster-dem" | "raster"
  tiles: string[]
  tileSize: number
  minzoom: number
  maxzoom: number
  encoding?: "terrarium"
  attribution?: string
}

/** How a measure is written in its tiles: tile = (value - offset) × scale,
 *  as Terrarium (steps of 1/256). */
export interface Measure {
  unit: string
  /** A range that suits a ramp on ordinary terrain, in `unit`. */
  range: readonly [number, number]
  scale: number
  offset: number
  /** The ramp `ramp()` and `colored: true` use when none is named. */
  ramp: RampName
}

/** A `color-relief-color` expression: stops of tile numbers and colours. */
export type RampExpression = ["interpolate", ["linear"], ["elevation"], ...(number | string)[]]

export interface ColoredOptions extends RampOptions {
  ramp?: RampName
}

export interface CommonModeOptions {
  /** Tiles as a painted picture (a `raster` source) instead of values: for a
   *  MapLibre without `color-relief`. `true` uses the mode's ramp and range. */
  colored?: boolean | ColoredOptions
  /** Called after each tile is computed, with the time it took (its
   *  elevation read, the kernel and, on a GPU path, the read back). */
  onTile?: (timing: { z: number; x: number; y: number; ms: number }) => void
}

export interface DemMode<O> {
  /** The tile scheme this mode registered. */
  readonly scheme: string
  /** The source to add to the map (new tiles address after each `set`). */
  readonly source: ModeSource
  readonly options: Readonly<O>
  /** The measure's unit and range, and how its tiles carry it; null for a
   *  mode that draws a picture (normals, Phong, matcap). */
  readonly measure: Measure | null
  /** `map.addSource(id, mode.source)`, and remembers the source so that
   *  `set` refreshes it. */
  addTo(map: MapWithSources, id: string): this
  /** Changes options. The tiles are asked again (a revision in their
   *  address); the elevation already decoded is not fetched again. */
  set(options: Partial<O>): void
  /** The number under a point, in the measure's unit, from the tile at
   *  `zoom` (default: the DEM's deepest). Null for a picture mode. */
  valueAt(lngLat: { lng: number; lat: number } | [number, number], zoom?: number): Promise<number | null>
  /** A `color-relief-color` expression over the measure's range. */
  ramp(name?: RampName, options?: RampOptions): RampExpression
  /** Unregisters the scheme. Remove the layers and the source from the map first. */
  remove(): void
}

export interface ModeDefinition<O> {
  /** Start of the scheme's name. */
  kind: string
  /** One tile as RGBA: a measure as Terrarium, or a picture. */
  tile(dem: DemSource, z: number, x: number, y: number, options: O, signal: AbortSignal): Promise<Uint8ClampedArray>
  /** The measure for these options; null for a picture. */
  measure(options: O): Measure | null
}

let nextId = 1

export function createMode<O extends CommonModeOptions>(maplibregl: MapLibreProtocols, dem: DemSource, definition: ModeDefinition<O>, initial: O): DemMode<O> {
  const scheme = `dem-${definition.kind}-${nextId++}`
  let options = { ...initial }
  let revision = 1
  const bound: { map: MapWithSources; id: string }[] = []
  // The last few tiles computed, for valueAt (a point is asked many times as
  // the pointer moves over one tile).
  const recent = new Map<string, Promise<Uint8ClampedArray>>()

  const measure = () => definition.measure(options)
  const tilesOf = () => [`${scheme}://${revision}/{z}/{x}/{y}`]
  const painted = () => options.colored !== undefined && options.colored !== false

  function compute(z: number, x: number, y: number, signal: AbortSignal): Promise<Uint8ClampedArray> {
    return definition.tile(dem, z, x, y, options, signal)
  }

  /** Terrarium values painted with a ramp. */
  function paint(pixels: Uint8ClampedArray): Uint8ClampedArray {
    const m = measure()
    if (!m) return pixels
    const colored: ColoredOptions = typeof options.colored === "object" ? options.colored : {}
    const min = colored.min ?? m.range[0], max = colored.max ?? m.range[1]
    const table = rampTable(colored.ramp ?? m.ramp, colored.reverse)
    const out = new Uint8ClampedArray(pixels.length)
    const span = max - min || 1
    for (let p = 0; p < pixels.length; p += 4) {
      const value = terrariumToElevation(pixels[p], pixels[p + 1], pixels[p + 2]) / m.scale + m.offset
      const i = Math.max(0, Math.min(255, Math.round(((value - min) / span) * 255))) * 4
      out[p] = table[i]; out[p + 1] = table[i + 1]; out[p + 2] = table[i + 2]; out[p + 3] = pixels[p + 3]
    }
    return out
  }

  // The tiles being computed under the options of now, by tile: every
  // request of a tile waits on the one computation. It stops when all the
  // requests waiting on it are cancelled.
  interface Flight { promise: Promise<Uint8ClampedArray<ArrayBuffer>>; controller: AbortController; waiters: number }
  const flights = new Map<string, Flight>()

  function flightOf(key: string, z: number, x: number, y: number): Flight {
    let flight = flights.get(key)
    if (flight) return flight
    const controller = new AbortController()
    const started = performance.now()
    const made = options
    const promise = new Promise<Uint8ClampedArray<ArrayBuffer>>((resolve, reject) => {
      // Stopped: the requests waiting are told at once, not when the tile
      // function notices (a kernel in a worker runs to its end).
      controller.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
      compute(z, x, y, controller.signal).then((pixels) => {
        if (controller.signal.aborted) return
        made.onTile?.({ z, x, y, ms: performance.now() - started })
        resolve(pixels as Uint8ClampedArray<ArrayBuffer>)
      }, reject)
    })
    flight = { promise, controller, waiters: 0 }
    flights.set(key, flight)
    const mine = flight
    const done = () => { if (flights.get(key) === mine) flights.delete(key) }
    promise.then(done, done)
    return flight
  }

  /** The tile under the options of now, for one request. */
  async function currentTile(z: number, x: number, y: number, signal: AbortSignal): Promise<Uint8ClampedArray<ArrayBuffer>> {
    const key = `${revision}/${z}/${x}/${y}`
    const flight = flightOf(key, z, x, y)
    flight.waiters++
    const leave = () => {
      if (--flight.waiters > 0) return
      // No request wants it any more: stopped, and not given to a later one.
      flight.controller.abort()
      if (flights.get(key) === flight) flights.delete(key)
    }
    signal.addEventListener("abort", leave, { once: true })
    try {
      return await flight.promise
    } finally {
      signal.removeEventListener("abort", leave)
    }
  }

  // A request is answered with the tile of the options of now, whatever the
  // revision in its address, and is refused only when MapLibre cancelled it.
  //
  // Why: `set` makes MapLibre ask every tile on screen again, and for a tile
  // still loading it starts the new request without cancelling the old one
  // (it only forgets its AbortController). Two requests are then in flight for
  // one tile, and the first to answer decides its state. This handler used to
  // refuse the older one with an AbortError ("a tile of options since
  // replaced"). MapLibre takes a refusal it did not ask for as a failed tile;
  // a raster-dem tile that has drawn once then drops the newer answer (it only
  // takes one while "expired" or "reloading") and stays failed, and at the
  // next `set` is asked again as "loading", takes no answer at all, and
  // stays "loading" for good: the map never comes to rest (2026-12-26). So
  // both requests get the same pixels, those of the options of now, computed
  // once: whichever answers first, the tile is right.
  maplibregl.addProtocol(scheme, async (params, abortController) => {
    const m = params.url.match(/:\/\/(\d+)\/(\d+)\/(-?\d+)\/(-?\d+)/)
    if (!m) throw new Error(`Invalid ${scheme} tile address: ${params.url}`)
    const signal = abortController.signal
    const z = Number(m[2]), x = Number(m[3]), y = Number(m[4])
    const n = dem.tileSize
    for (;;) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError")
      const asked = revision
      const paintNow = painted()
      let pixels: Uint8ClampedArray<ArrayBuffer>
      try {
        pixels = await currentTile(z, x, y, signal)
      } catch (error) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError")
        // The options changed under it (`set` stops what it replaces).
        if (asked !== revision) continue
        throw error
      }
      if (signal.aborted) throw new DOMException("Aborted", "AbortError")
      // The options changed meanwhile: the tile of the new ones.
      if (asked !== revision) continue
      return { data: await toTileImage((paintNow ? paint(pixels) : pixels) as Uint8ClampedArray<ArrayBuffer>, n, n) }
    }
  })

  const mode: DemMode<O> = {
    scheme,
    get source(): ModeSource {
      const picture = painted() || !measure()
      return {
        type: picture ? "raster" : "raster-dem",
        tiles: tilesOf(),
        tileSize: dem.tileSize,
        minzoom: dem.minzoom,
        maxzoom: dem.maxzoom,
        ...(picture ? {} : { encoding: "terrarium" as const }),
        ...(dem.attribution ? { attribution: dem.attribution } : {}),
      }
    },
    get options() { return options },
    get measure() { return measure() },
    addTo(map, id) {
      map.addSource(id, mode.source as never)
      bound.push({ map, id })
      return mode
    },
    set(changes) {
      options = { ...options, ...changes }
      revision++
      recent.clear()
      // What was being computed under the options before is stopped; the
      // requests waiting on it get the tile of the new ones (see the handler).
      for (const flight of flights.values()) flight.controller.abort()
      flights.clear()
      for (const { map, id } of bound) {
        const source = map.getSource(id) as { setTiles?: (tiles: string[]) => void } | undefined
        source?.setTiles?.(tilesOf())
      }
    },
    async valueAt(lngLat, zoom) {
      const m = measure()
      const [lng, lat] = Array.isArray(lngLat) ? lngLat : [lngLat.lng, lngLat.lat]
      const z = Math.max(dem.minzoom, Math.min(dem.maxzoom, Math.round(zoom ?? dem.maxzoom)))
      const world = 2 ** z, n = dem.tileSize
      const fx = ((lng + 180) / 360) * world
      const sin = Math.sin((lat * Math.PI) / 180)
      const fy = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * world
      if (!(fy >= 0 && fy < world)) return null
      const x = ((Math.floor(fx) % world) + world) % world, y = Math.floor(fy)
      const key = `${z}/${x}/${y}`
      let tile = recent.get(key)
      if (!tile) {
        tile = compute(z, x, y, new AbortController().signal)
        recent.set(key, tile)
        tile.catch(() => recent.delete(key))
        if (recent.size > 8) recent.delete(recent.keys().next().value as string)
      }
      const pixels = await tile
      const col = Math.min(n - 1, Math.floor((fx - Math.floor(fx)) * n)), row = Math.min(n - 1, Math.floor((fy - y) * n))
      const p = (row * n + col) * 4
      // A picture: the alpha, 0 to 1 (cast shadows: 1 in shadow).
      if (!m) return pixels[p + 3] / 255
      return terrariumToElevation(pixels[p], pixels[p + 1], pixels[p + 2]) / m.scale + m.offset
    },
    ramp(name, rampOptions) {
      const m = measure()
      if (!m) throw new Error(`${definition.kind}: a picture mode has no ramp`)
      const colors = rampColors(name ?? m.ramp, rampOptions?.reverse)
      const min = rampOptions?.min ?? m.range[0], max = rampOptions?.max ?? m.range[1]
      const expression: RampExpression = ["interpolate", ["linear"], ["elevation"]]
      colors.forEach((color, i) => {
        const value = min + ((max - min) * i) / (colors.length - 1)
        expression.push((value - m.offset) * m.scale, color)
      })
      return expression
    },
    remove() {
      maplibregl.removeProtocol(scheme)
      for (const flight of flights.values()) flight.controller.abort()
      flights.clear()
      bound.length = 0
      recent.clear()
    },
  }
  return mode
}
