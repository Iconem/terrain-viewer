#!/usr/bin/env node
// Converts the hand-made landmark models of OpenCities (github.com/william-wei-zhu/opencities,
// opencities.dev) into what the Landmarks read (lib/landmark-sources.ts), as a fourth catalog:
//
//   public/landmarks/opencities.json   the list: place, size, outline, credit, where each model is in the pack
//   public/landmarks/opencities.bin    every model as a gzipped GLB, one after the other
//
// Neither is tracked (heavy media never goes in git): they go on the `dataset-indexes` release,
// `pnpm datasets:push public/landmarks/opencities.json public/landmarks/opencities.bin`, and the
// app draws nothing from this catalog while they are absent.
//
// What a model becomes:
//   - far: its light shape (`corners` and `faces` of places/<country>/<place>/models/<id>.json,
//     decimetres east, up and north of `at`), flat colours, no normals (flat shading).
//   - near: its detailed file (near/<id>.bin, the format read by the project's own
//     packages/opencities/src/engine/near.ts): corners, normals, a colour per corner darkened
//     where the corner is enclosed (the file's own measure), and its pictures (clock faces,
//     signs), cut out of the sheet into one repeating texture each. The phone file
//     (<id>-small.bin) is taken instead over NEAR_MOST triangles.
//   A GLB is in metres, +X east, +Y up, +Z south, its origin at the anchor on the ground: the
//   axes of the other catalogs, packed with meshopt. Positions are 32-bit floats once read (the
//   library moves the footing's corners onto the terrain, which an integer grid would not survive). Not carried over: the
//   weathering, the stone joints and the night lights that OpenCities draws in its own shaders.
//   - outline: the OpenStreetMap buildings the model replaces (`building`, `replaces`), asked
//     once from Overpass and kept in .cache; the model seen from above for a wing (`partly`), a
//     bridge (`road`: what stands on the ground only) and what OpenStreetMap has no outline for.
//
// Licences: places/ is ODbL 1.0 as a database, and each model names its own (`license`). Only
// those of OPEN below are converted; any other value is listed and left out.
//
//   node scripts/build-landmarks-opencities.mjs                 (clones the repository, 800 MB, into the temp folder)
//   node scripts/build-landmarks-opencities.mjs --repo <folder> (an existing clone)
//   node scripts/build-landmarks-opencities.mjs --refresh       (asks Overpass again)
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync, gzipSync } from "node:zlib"
import { MeshoptEncoder } from "meshoptimizer"
import sharp from "sharp"
import { encodePolygons, silhouette, simplify, toLngLat, toMetres, ringArea, TOLERANCE_M } from "./landmark-outline.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const OUT = join(ROOT, "public/landmarks")
const CACHE = join(ROOT, ".cache/landmarks-opencities")
const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1] }
const REPO = resolve(arg("--repo") ?? join(tmpdir(), "opencities"))
const REFRESH = process.argv.includes("--refresh")
const GIT_URL = "https://github.com/william-wei-zhu/opencities"

/** The licences a model may carry to be copied and served again, and how the credit writes them. */
const OPEN = { MIT: "MIT", "CC-BY-4.0": "CC BY 4.0", "ODbL-1.0": "ODbL 1.0", "CC0-1.0": "CC0" }
/** Over this many triangles the detailed file is the one made for phones (45,000 triangles at most). */
const NEAR_MOST = 100_000

// --- Reading OpenCities --------------------------------------------------------------------

if (!existsSync(join(REPO, "places"))) {
  console.log(`Cloning ${GIT_URL} into ${REPO}`)
  execFileSync("git", ["clone", "--depth", "1", GIT_URL, REPO], { stdio: "inherit" })
}
const commit = execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"]).toString().trim()

function placesWithModels() {
  const out = []
  for (const country of readdirSync(join(REPO, "places"))) for (const place of readdirSync(join(REPO, "places", country))) {
    const folder = join(REPO, "places", country, place)
    if (!existsSync(join(folder, "models"))) continue
    const models = readdirSync(join(folder, "models")).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(folder, "models", f), "utf8")))
    out.push({ key: `${country}/${place}`, slug: place, folder, about: JSON.parse(readFileSync(join(folder, "place.json"), "utf8")), models })
  }
  return out
}

/** sRGB 0-255 to the linear value a glTF vertex colour holds, 0 to 1. */
const linear = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }

/** The light shape: corners in metres (x east, y up, z south), triangles grouped by surface. */
function lightShape(model) {
  const n = model.corners.length / 3, at = new Float64Array(n * 3)
  for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) at[i * 3 + j] = model.corners[i * 3 + j] + (i ? at[(i - 1) * 3 + j] : 0)
  const position = [], color = [], known = new Map(), groups = new Map()
  for (const [hex, kind, ...corners] of model.faces) {
    if (!/^#[0-9a-f]{6}$/i.test(hex) || corners.length % 3) throw new Error(`${model.id}: a face that cannot be read`)
    const rgb = [1, 3, 5].map((k) => Math.round(linear(parseInt(hex.slice(k, k + 2), 16)) * 255))
    const material = kind === "glass" ? "glass" : kind === "lit" ? "lamp" : "matte"
    if (!groups.has(material)) groups.set(material, [])
    for (const c of corners) {
      if (!(c >= 0 && c < n)) throw new Error(`${model.id}: a corner that is not there`)
      const key = `${c} ${hex}`
      let v = known.get(key)
      if (v === undefined) {
        known.set(key, (v = position.length / 3))
        position.push(at[c * 3] / 10, at[c * 3 + 1] / 10, -at[c * 3 + 2] / 10)
        color.push(...rgb, 255)
      }
      groups.get(material).push(v)
    }
  }
  return { position: new Float32Array(position), color: new Uint8Array(color), groups: [...groups].map(([material, index]) => ({ material, index: new Uint32Array(index) })) }
}

const KINDS = ["matte", "matte", "matte", "matte", "matte", "metal", "gold", "matte", "glass", "lamp"] // then 10 a lit picture, 11 a picture

/** The detailed shape, read as packages/opencities/src/engine/near.ts reads it. */
async function nearShape(file) {
  const all = gunzipSync(file), size = all.readUInt32LE(0), head = JSON.parse(all.subarray(4, 4 + size).toString("utf8"))
  const n = head.corners, m = head.faces * 3
  if (4 + size + m * 3 + n * 15 + head.drawn * 4 + head.picture !== all.length) throw new Error("a detailed file of another length than its header says")
  let at = 4 + size
  const plane = (length) => all.subarray(at, (at += length))
  const triple = (length) => { const [a, b, c] = [plane(length), plane(length), plane(length)]; return (i) => a[i] | (b[i] << 8) | (c[i] << 16) }
  const index = new Uint32Array(m), back = triple(m)
  for (let i = 0, top = 0; i < m; i++) { const v = top - back(i); index[i] = v; if (v === top) top++ }
  const position = new Float32Array(n * 3)
  for (const j of [0, 1, 2]) { const change = triple(n); for (let i = 0, v = 0; i < n; i++) { const z = change(i); v += (z >>> 1) ^ -(z & 1); position[i * 3 + j] = head.low[j] + v * head.step } }
  const normal = new Int8Array(n * 4)
  for (const j of [0, 1, 2]) { const p = plane(n); for (let i = 0; i < n; i++) normal[i * 4 + j] = (p[i] << 24) >> 24 }
  for (let i = 0; i < n; i++) {
    const [x, y, z] = [normal[i * 4], normal[i * 4 + 1], normal[i * 4 + 2]], len = Math.hypot(x, y, z) || 1
    normal.set([Math.round((x / len) * 127), Math.round((y / len) * 127), Math.round((z / len) * 127)], i * 4)
  }
  const kind = plane(n), paint = plane(n), open = plane(n), spots = plane(head.drawn * 4)
  const palette = Array.from({ length: head.palette.length / 6 }, (_, i) => [0, 2, 4].map((k) => parseInt(head.palette.slice(i * 6 + k, i * 6 + k + 2), 16)))
  const color = new Uint8Array(n * 4), uv = head.drawn ? new Float32Array(n * 2) : null
  for (let i = 0, d = 0; i < n; i++) {
    // The share of the sky a corner sees, 0 to 31: OpenCities lights by it; here it shades the colour.
    const shade = 0.72 + 0.36 * Math.sqrt(Math.min(1, open[i] / 31))
    const pictured = (kind[i] & 15) >= 10
    color.set([...palette[paint[i]].map((v) => Math.min(255, Math.round(linear(v) * (pictured ? 1 : shade) * 255))), 255], i * 4)
    if (pictured) { uv[i * 2] = ((spots[d] | (spots[d + 1] << 8)) / 65535) * 32; uv[i * 2 + 1] = ((spots[d + 2] | (spots[d + 3] << 8)) / 65535) * 32; d += 4 }
  }
  // A triangle is of the surface of its corners (a corner is never shared by two surfaces).
  const groups = new Map()
  for (let t = 0; t < m; t += 3) {
    const k = kind[index[t]], material = (k & 15) >= 10 ? `picture ${k >> 4}` : KINDS[k & 15]
    if (!groups.has(material)) groups.set(material, [])
    groups.get(material).push(index[t], index[t + 1], index[t + 2])
  }
  // Each picture out of the sheet, as a texture of its own that can repeat.
  const images = new Map()
  if (head.picture) {
    const sheet = all.subarray(at), { width, height } = await sharp(sheet).metadata()
    for (const material of groups.keys()) {
      if (!material.startsWith("picture ")) continue
      const [x, y, w, h] = head.spots?.[Number(material.slice(8))] ?? [0, 0, 1, 1]
      const left = Math.max(0, Math.round(x * width - 0.5)), top = Math.max(0, Math.round(y * height - 0.5))
      const box = { left, top, width: Math.min(width - left, Math.round(w * width + 1)), height: Math.min(height - top, Math.round(h * height + 1)) }
      images.set(material, await sharp(sheet).extract(box).webp({ quality: 82 }).toBuffer())
    }
  }
  return { position, normal, color, uv, groups: [...groups].map(([material, list]) => ({ material, index: new Uint32Array(list) })), images, faces: head.faces }
}

// --- Writing a GLB -------------------------------------------------------------------------

const MATERIALS = {
  matte: { pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.9 } },
  metal: { pbrMetallicRoughness: { metallicFactor: 0.3, roughnessFactor: 0.5 } },
  gold: { pbrMetallicRoughness: { metallicFactor: 0.3, roughnessFactor: 0.4 } },
  glass: { pbrMetallicRoughness: { metallicFactor: 0.1, roughnessFactor: 0.2 } },
  // What glows after dark in OpenCities (a lit tower): its own colour by day, the only light here.
  lamp: { pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.8 } },
}

/** One mesh: the corners once, then the triangles of each surface. Corners and triangles are
 *  packed with meshopt (EXT_meshopt_compression, read by the library without a decoder file);
 *  positions go through its exponential filter, so they are 32-bit floats again once read. */
function glb({ position, normal, color, uv, groups, images }, name) {
  const chunks = [], views = [], accessors = []
  let length = 0, raw = 0
  const store = (bytes) => {
    const at = length
    chunks.push(bytes)
    length += bytes.length
    const pad = (4 - (length % 4)) % 4
    if (pad) { chunks.push(Buffer.alloc(pad)); length += pad }
    return at
  }
  /** A view as the file holds it (packed) and as it is once read (in the buffer that is not there). */
  const view = (data, stride, target, mode, filter) => {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength), count = bytes.length / stride
    const source = filter === "EXPONENTIAL" ? MeshoptEncoder.encodeFilterExp(data, count, stride, 16, "SharedComponent") : bytes
    const packed = mode === "TRIANGLES" ? MeshoptEncoder.encodeIndexBuffer(source, count, stride) : MeshoptEncoder.encodeVertexBufferLevel(source, count, stride, 2, 0)
    views.push({ buffer: 1, byteOffset: raw, byteLength: bytes.length, ...(mode === "ATTRIBUTES" ? { byteStride: stride } : {}), target, extensions: { EXT_meshopt_compression: { buffer: 0, byteOffset: store(Buffer.from(packed)), byteLength: packed.length, byteStride: stride, mode, count, ...(filter ? { filter } : {}) } } })
    raw += bytes.length + ((4 - (bytes.length % 4)) % 4)
    return views.length - 1
  }
  const accessor = (a) => accessors.push(a) - 1
  const count = position.length / 3
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < position.length; i++) { min[i % 3] = Math.min(min[i % 3], position[i]); max[i % 3] = Math.max(max[i % 3], position[i]) }
  const attributes = { POSITION: accessor({ bufferView: view(position, 12, 34962, "ATTRIBUTES", "EXPONENTIAL"), componentType: 5126, count, type: "VEC3", min, max }) }
  if (normal) attributes.NORMAL = accessor({ bufferView: view(normal, 4, 34962, "ATTRIBUTES"), componentType: 5120, normalized: true, count, type: "VEC3" })
  attributes.COLOR_0 = accessor({ bufferView: view(color, 4, 34962, "ATTRIBUTES"), componentType: 5121, normalized: true, count, type: "VEC4" })
  if (uv) attributes.TEXCOORD_0 = accessor({ bufferView: view(uv, 8, 34962, "ATTRIBUTES"), componentType: 5126, count, type: "VEC2" })
  const materials = [], textures = [], pictures = [], primitives = []
  for (const { material, index } of groups) {
    const picture = images?.get(material)
    if (picture) {
      views.push({ buffer: 0, byteOffset: store(picture), byteLength: picture.length })
      pictures.push({ bufferView: views.length - 1, mimeType: "image/webp" })
      textures.push({ sampler: 0, extensions: { EXT_texture_webp: { source: pictures.length - 1 } } })
      materials.push({ name: material, doubleSided: true, alphaMode: "MASK", alphaCutoff: 0.5, pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.6, baseColorTexture: { index: textures.length - 1 } } })
    } else materials.push({ name: material, doubleSided: true, ...(MATERIALS[material] ?? MATERIALS.matte) })
    const small = count <= 65535
    primitives.push({ attributes, material: materials.length - 1, indices: accessor({ bufferView: view(small ? Uint16Array.from(index) : index, small ? 2 : 4, 34963, "TRIANGLES"), componentType: small ? 5123 : 5125, count: index.length, type: "SCALAR" }) })
  }
  const used = ["EXT_meshopt_compression", ...(normal ? ["KHR_mesh_quantization"] : []), ...(pictures.length ? ["EXT_texture_webp"] : [])]
  const json = {
    asset: { version: "2.0", generator: "terrain-viewer scripts/build-landmarks-opencities.mjs" },
    extensionsUsed: used, extensionsRequired: used,
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name, mesh: 0 }], meshes: [{ primitives }],
    materials, accessors, bufferViews: views, buffers: [{ byteLength: length }, { byteLength: raw, extensions: { EXT_meshopt_compression: { fallback: true } } }],
    ...(pictures.length ? { images: pictures, textures, samplers: [{ wrapS: 10497, wrapT: 10497, magFilter: 9729, minFilter: 9987 }] } : {}),
  }
  let text = Buffer.from(JSON.stringify(json))
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)])
  const header = Buffer.alloc(12), a = Buffer.alloc(8), b = Buffer.alloc(8)
  header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + text.length + 8 + length, 8)
  a.writeUInt32LE(text.length, 0); a.writeUInt32LE(0x4e4f534a, 4)
  b.writeUInt32LE(length, 0); b.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, a, text, b, ...chunks])
}

// --- Outlines from OpenStreetMap -----------------------------------------------------------

const refOf = (id) => (/^[wrn]\d+$/.test(id) ? { type: { w: "way", r: "relation", n: "node" }[id[0]], id: Number(id.slice(1)) } : null)

/** The geometry of every way and relation named, in one question to Overpass, kept in .cache. */
async function osmOutlines(ids) {
  const file = join(CACHE, "overpass.json")
  const kept = existsSync(file) && !REFRESH ? JSON.parse(readFileSync(file, "utf8")) : { elements: {} }
  const missing = ids.filter((id) => !(id in kept.elements))
  if (missing.length) {
    const of = (letter) => missing.filter((id) => id[0] === letter).map((id) => id.slice(1)).join(",")
    const query = `[out:json][timeout:180];(${of("w") ? `way(id:${of("w")});` : ""}${of("r") ? `rel(id:${of("r")});` : ""});out geom qt;`
    let body = null
    for (const host of ["https://overpass-api.de", "https://overpass.kumi.systems", "https://overpass.private.coffee"]) {
      try {
        console.log(`Overpass (${host}): ${missing.length} elements`)
        const res = await fetch(`${host}/api/interpreter`, { method: "POST", body: new URLSearchParams({ data: query }), headers: { "user-agent": "landmark-outline-builder/1.0" } })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        body = await res.json()
        break
      } catch (err) { console.warn(`  ${err.message}`) }
    }
    if (!body) throw new Error("Overpass did not answer: run again later (what was read is kept)")
    for (const e of body.elements) kept.elements[`${e.type[0]}${e.id}`] = e.type === "way" ? { g: e.geometry?.map((p) => [p.lon, p.lat]) ?? [] } : { m: (e.members ?? []).filter((m) => m.type === "way" && m.geometry).map((m) => ({ role: m.role, g: m.geometry.map((p) => [p.lon, p.lat]) })) }
    // Asked and not there (deleted since, or a node): never asked again.
    for (const id of missing) kept.elements[id] ??= {}
    mkdirSync(CACHE, { recursive: true })
    writeFileSync(file, JSON.stringify(kept))
  }
  return kept.elements
}

const same = (a, b) => a[0] === b[0] && a[1] === b[1]
/** Closed rings out of a relation's outer ways, joined end to end. */
function ringsOf(element) {
  if (element.g) return element.g.length >= 4 && same(element.g[0], element.g.at(-1)) ? [element.g] : []
  const lines = (element.m ?? []).filter((m) => m.role !== "inner" && m.role !== "part" && m.g.length >= 2).map((m) => [...m.g]), rings = []
  while (lines.length) {
    let line = lines.pop()
    for (let grown = true; grown && !same(line[0], line.at(-1)); ) {
      grown = false
      for (let i = 0; i < lines.length; i++) {
        const other = lines[i]
        const joined = same(line.at(-1), other[0]) ? [...line, ...other.slice(1)] : same(line.at(-1), other.at(-1)) ? [...line, ...other.reverse().slice(1)] : same(line[0], other.at(-1)) ? [...other, ...line.slice(1)] : same(line[0], other[0]) ? [...other.reverse(), ...line.slice(1)] : null
        if (joined) { line = joined; lines.splice(i, 1); grown = true; break }
      }
    }
    if (line.length >= 4 && same(line[0], line.at(-1))) rings.push(line)
  }
  return rings
}

// --- The catalog ---------------------------------------------------------------------------

await MeshoptEncoder.ready
const places = placesWithModels()
const everything = places.flatMap((p) => p.models.map((m) => ({ place: p, model: m })))
const licences = new Map()
for (const { model } of everything) licences.set(String(model.license), (licences.get(String(model.license)) ?? 0) + 1)
console.log(`OpenCities ${commit.slice(0, 8)}: ${everything.length} models in ${places.length} places`)
for (const [l, n] of [...licences].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)} ${l}${OPEN[l] ? "" : "   (not converted)"}`)
const left = everything.filter(({ model }) => !OPEN[model.license])
for (const { place, model } of left) console.log(`  left out: ${place.key}/${model.id} (${model.license})`)
const taken = everything.filter(({ model }) => OPEN[model.license])

const wanted = [...new Set(taken.filter(({ model }) => !model.partly && !model.road).flatMap(({ model }) => [model.building, ...(model.replaces ?? [])]).filter((id) => refOf(id) && id[0] !== "n"))].sort()
const osm = await osmOutlines(wanted)

/** Who to name for a model: the entry of the place's sources that its `source` belongs to, else its author. */
function creditOf(place, model) {
  const from = place.about.sources?.filter((s) => s.url && model.source?.startsWith(s.url)).sort((a, b) => b.url.length - a.url.length)[0]
  const who = from ? from.name.replace(/,? edited by OpenCities$/, "").replace(/, original landmark shapes$/, "") : model.by
  return `${who} (${OPEN[model.license]})${from && !who.includes(model.by) && who !== "OpenCities" ? `, model by ${model.by}` : ""}`
}

const round = (v) => Math.round(v * 1e6) / 1e6
const packed = [], models = [], credits = []
let offset = 0, fromOsm = 0, drawn = 0, withNear = 0, phone = 0, farTriangles = [], nearTriangles = []
const put = (buffer) => {
  const gz = gzipSync(buffer, { level: 9 })
  packed.push(gz)
  offset += gz.length
  return [offset - gz.length, gz.length, buffer.length]
}
for (const { place, model } of taken) {
  const anchor = [model.at[1], model.at[0]]
  const light = lightShape(model)
  const triangles = []
  for (const { index } of light.groups) for (let t = 0; t < index.length; t += 3) triangles.push([0, 1, 2].flatMap((k) => [...light.position.subarray(index[t + k] * 3, index[t + k] * 3 + 3)]))
  farTriangles.push(triangles.length)
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  light.position.forEach((v, i) => { min[i % 3] = Math.min(min[i % 3], v); max[i % 3] = Math.max(max[i % 3], v) })
  const [w, s] = toLngLat(anchor, [min[0], -max[2]]), [e, n] = toLngLat(anchor, [max[0], -min[2]])

  // The buildings it stands for, as OpenStreetMap draws them; else its own shape from above.
  let polygons = []
  if (!model.partly && !model.road) {
    polygons = [model.building, ...(model.replaces ?? [])].flatMap((id) => (osm[id] ? ringsOf(osm[id]) : []))
      .map((ring) => simplify(ring.slice(0, -1).map((p) => toMetres(anchor, p)), TOLERANCE_M)).filter((ring) => ring.length >= 3 && Math.abs(ringArea(ring)) > 4).map((ring) => [ring])
    // An outline far from the model is another element's: the id is wrong or was reused.
    const near = ([ring]) => ring.some(([x, y]) => x > min[0] - 30 && x < max[0] + 30 && -y > min[2] - 30 && -y < max[2] + 30)
    polygons = polygons.filter(near)
  }
  if (polygons.length) fromOsm++
  else { polygons = silhouette(triangles, Boolean(model.road)); if (polygons.length) drawn++ }

  const far = put(glb(light, model.id))
  let near = null
  const full = join(place.folder, "near", `${model.id}.bin`), small = join(place.folder, "near", `${model.id}-small.bin`)
  if (existsSync(full)) {
    let shape = await nearShape(readFileSync(full))
    if (shape.faces > NEAR_MOST && existsSync(small)) { shape = await nearShape(readFileSync(small)); phone++ }
    near = put(glb(shape, model.id))
    nearTriangles.push(shape.faces)
    withNear++
  }
  const credit = creditOf(place, model)
  if (!credits.includes(credit)) credits.push(credit)
  models.push({
    id: `${place.slug}/${model.id}`, name: model.name, anchor: anchor.map(round), bounds: [w, s, e, n].map(round), height: Math.ceil(max[1]),
    far, ...(near ? { near } : {}), credit: credits.indexOf(credit),
    outline: encodePolygons(polygons.map((rings) => rings.map((r) => r.map((p) => toLngLat(anchor, p))))),
  })
}
models.sort((a, b) => (a.id < b.id ? -1 : 1))

const pack = Buffer.concat(packed)
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1]
const index = {
  note: "Built by scripts/build-landmarks-opencities.mjs from github.com/william-wei-zhu/opencities (places/, ODbL 1.0; each model under the licence its credit names). Positions and outlines: © OpenStreetMap contributors, ODbL 1.0. This file and opencities.bin are a derived database, under the ODbL 1.0.",
  built: new Date().toISOString().slice(0, 10), commit, count: models.length,
  pack: { bytes: pack.length, sha256: createHash("sha256").update(pack).digest("hex") },
  credits,
}
const text = `{${JSON.stringify(index).slice(1, -1)},"models":[\n${models.map((m) => JSON.stringify(m)).join(",\n")}]}\n`
JSON.parse(text)
mkdirSync(OUT, { recursive: true })
writeFileSync(join(OUT, "opencities.bin"), pack)
writeFileSync(join(OUT, "opencities.json"), text)
console.log(`${models.length} models: ${fromOsm} outlines from OpenStreetMap, ${drawn} drawn from the model, ${models.length - fromOsm - drawn} that hide nothing`)
console.log(`  far: ${median(farTriangles)} triangles at the median, ${Math.max(...farTriangles)} at most`)
console.log(`  near: ${withNear} models (${phone} from the phone file), ${median(nearTriangles)} triangles at the median, ${Math.max(...nearTriangles)} at most`)
console.log(`public/landmarks/opencities.json: ${Math.round(Buffer.byteLength(text) / 1000)} KB`)
console.log(`public/landmarks/opencities.bin: ${(pack.length / 1e6).toFixed(1)} MB`)
