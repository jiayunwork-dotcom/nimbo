// Scrubs @jsnb/core and @jsnb/tokens out of the build's source maps for the packed package. The worktree's maps keep
// those sources (with their text and their real repository paths) so the contract tests can debug the bundled private
// code in place; pack-maps.mjs swaps in the scrubbed maps for the pack and swaps the originals back, so only the
// tarball changes. A viewer segment is untouched, including on a generated line that also holds a private segment:
// private segments are dropped by regenerating the VLQ stream, never by shifting the columns of the segments beside
// them.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

export type SourceMap = {
  version?: number;
  file?: string;
  sources: string[];
  sourcesContent: (string | null)[];
  mappings: string;
  names?: string[];
  [key: string]: unknown;
};

/** A decoded segment: [genColumn, sourceIdx, origLine, origColumn, nameIdx?], every field absolute. */
type Segment =
  [number] | [number, number, number, number] | [number, number, number, number, number];

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const CHAR = new Map(Array.from(B64, (char, index) => [char, index]));

/** The value a Base64 character encodes; any input outside the alphabet is a malformed map. */
function charValue(char: string | undefined): number {
  if (char === undefined) throw new Error("malformed Base64 VLQ: read past the field");
  return CHAR.get(char) ?? 0;
}

/** One Base64 VLQ integer starting at str[pos]; returns [value, nextPos]. */
function readVlq(str: string, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  let digit: number;
  do {
    digit = charValue(str.at(pos++));
    result |= (digit & 31) << shift;
    shift += 5;
  } while (digit & 32);
  return [result & 1 ? -(result >> 1) : result >> 1, pos];
}

/** A signed integer as its shortest Base64 VLQ encoding. */
function writeVlq(value: number): string {
  let bits = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = "";
  do {
    let digit = bits & 31;
    bits >>>= 5;
    if (bits > 0) digit |= 32;
    const char = B64.at(digit);
    if (char === undefined) throw new Error(`no Base64 character for ${String(digit)}`);
    out += char;
  } while (bits > 0);
  return out;
}

/** The segments of a mappings string: the source, original-line, original-column and name deltas run across lines,
 * only the generated column restarts at zero on each. */
function parseMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let source = 0;
  let origLine = 0;
  let origColumn = 0;
  let name = 0;
  for (const line of mappings.split(";")) {
    const segments: Segment[] = [];
    let genColumn = 0;
    for (const part of line.split(",")) {
      if (part === "") continue;
      let pos = 0;
      let delta: number;
      [delta, pos] = readVlq(part, pos);
      genColumn += delta;
      let segment: Segment = [genColumn];
      if (pos < part.length) {
        [delta, pos] = readVlq(part, pos);
        source += delta;
        [delta, pos] = readVlq(part, pos);
        origLine += delta;
        [delta, pos] = readVlq(part, pos);
        origColumn += delta;
        segment = [genColumn, source, origLine, origColumn];
        if (pos < part.length) {
          [delta] = readVlq(part, pos);
          name += delta;
          segment = [genColumn, source, origLine, origColumn, name];
        }
      }
      segments.push(segment);
    }
    lines.push(segments);
  }
  return lines;
}

/** Re-encode absolute segments: every field but the generated column keeps its running delta across lines, and a
 * segment keeps its arity — one without a name field does not gain one, nor does it move the running name delta. */
function encodeMappings(lines: Segment[][]): string {
  const parts: string[] = [];
  let previousSource = 0;
  let previousLine = 0;
  let previousColumn = 0;
  let previousName = 0;
  for (const segments of lines) {
    const lineParts: string[] = [];
    let previousGenerated = 0;
    for (const segment of segments) {
      let part = writeVlq(segment[0] - previousGenerated);
      previousGenerated = segment[0];
      if (segment.length === 4) {
        const [, source, line, column] = segment;
        part += writeVlq(source - previousSource);
        part += writeVlq(line - previousLine);
        part += writeVlq(column - previousColumn);
        previousSource = source;
        previousLine = line;
        previousColumn = column;
      } else if (segment.length === 5) {
        const [, source, line, column, name] = segment;
        part += writeVlq(source - previousSource);
        part += writeVlq(line - previousLine);
        part += writeVlq(column - previousColumn);
        part += writeVlq(name - previousName);
        previousSource = source;
        previousLine = line;
        previousColumn = column;
        previousName = name;
      }
      lineParts.push(part);
    }
    parts.push(lineParts.join(","));
  }
  return parts.join(";");
}

/** The index of every source the bundle took from a private workspace package. */
function privateIndices(sources: readonly string[]): Set<number> {
  const indices = new Set<number>();
  sources.forEach((source, index) => {
    if (source.includes("node_modules/@jsnb/")) indices.add(index);
  });
  return indices;
}

/**
 * The map with its private sources gone: their sources array entries, their sourcesContent and every segment that
 * named them. Surviving source indices are remapped and the mappings re-encoded; a surviving segment's generated
 * column, original line and original column stay exactly what they were.
 */
export function scrubMap(map: SourceMap): SourceMap {
  const hidden = privateIndices(map.sources);
  if (hidden.size === 0) return map;
  const kept = map.sources.map((_, index) => index).filter((index) => !hidden.has(index));
  const remap = new Map<number, number>(kept.map((index, at) => [index, at]));
  const lines = parseMappings(map.mappings).map((segments) =>
    segments
      .filter((segment) => segment.length === 1 || !hidden.has(segment[1]))
      .map((segment): Segment => {
        if (segment.length === 1) return segment;
        const source = remap.get(segment[1]);
        if (source === undefined) throw new Error("a surviving segment named a removed source");
        if (segment.length === 5) {
          return [segment[0], source, segment[2], segment[3], segment[4]];
        }
        return [segment[0], source, segment[2], segment[3]];
      }),
  );
  return {
    ...map,
    sources: kept.map((index) => sourceAt(map, index)),
    sourcesContent: map.sourcesContent.filter((_, index) => !hidden.has(index)),
    mappings: encodeMappings(lines),
  };
}

/** A map's source at an index, failing loudly if the build produced a gap in its sources array. */
function sourceAt(map: SourceMap, index: number): string {
  const source = map.sources[index];
  if (source === undefined) throw new Error(`source map has no source ${index.toString()}`);
  return source;
}

/** Narrowing: an array of strings. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Narrowing: an array of source texts, each present or explicitly null. */
function isContentArray(value: unknown): value is (string | null)[] {
  return Array.isArray(value) && value.every((item) => item === null || typeof item === "string");
}

/** A map the build wrote on disk, parsed and shaped: anything missing means the build's map is not one we can scrub. */
function readMap(file: string): SourceMap {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`${file} is not a source map object`);
  }
  const sources: unknown = Reflect.get(parsed, "sources");
  const sourcesContent: unknown = Reflect.get(parsed, "sourcesContent");
  const mappings: unknown = Reflect.get(parsed, "mappings");
  if (!isStringArray(sources) || !isContentArray(sourcesContent) || typeof mappings !== "string") {
    throw new Error(`${file} is not a source map with sources, sourcesContent and mappings`);
  }
  return { ...parsed, sources, sourcesContent, mappings };
}

/** Every *.js.map below a folder. */
function mapFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return mapFiles(path);
    return path.endsWith(".map") ? [path] : [];
  });
}

/** Where a dist map's original waits out the pack: under node_modules/.cache, which no package's file list ships. */
const cacheFor = (dist: string): string =>
  join(dirname(dist), "node_modules", ".cache", "pack-maps");

/**
 * Replaces every map under dist with a scrubbed copy, moving the originals to node_modules/.cache/pack-maps for
 * restoreMaps. A second scrub with no restore in between is a no-op, so a repack of an already scrubbed tree is safe.
 */
export function scrubMaps(dist: string): void {
  const cache = cacheFor(dist);
  for (const file of mapFiles(dist)) {
    const backup = join(cache, relative(dist, file));
    if (existsSync(backup)) continue;
    mkdirSync(dirname(backup), { recursive: true });
    renameSync(file, backup);
    writeFileSync(file, JSON.stringify(scrubMap(readMap(backup))));
  }
}

/** Restores the maps scrubMaps moved aside, deleting the scrubbed copies and the cache folder. */
export function restoreMaps(dist: string): void {
  const cache = cacheFor(dist);
  if (!existsSync(cache)) return;
  for (const backup of mapFiles(cache)) {
    const file = join(dist, relative(cache, backup));
    renameSync(backup, file);
  }
  rmSync(cache, { recursive: true, force: true });
}
