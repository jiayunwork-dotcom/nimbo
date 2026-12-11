// The maps the packed viewer ships: the worktree's maps keep the bundled @jsnb/core and @jsnb/tokens sources (their
// real repository paths and text) for in-place debugging; the packed maps name and carry none of them, while every
// viewer segment keeps its exact generated column and original position, including on a generated line whose private
// segments sit beside the viewer's. A real `npm pack` round-trip proves the lifecycle hooks swap the maps for the
// tarball and put the worktree's back, and that the archive ships no private source file.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { restoreMaps, scrubMap, scrubMaps } from "../scripts/pack-maps.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");
const cache = join(root, "node_modules", ".cache", "pack-maps");

/** Every file below a folder, recursively. */
const filesIn = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });

/** The source maps a build writes: the viewer entry, the model entry and the shared chunk. */
const mapPaths = (): string[] => {
  const chunk = readdirSync(join(dist, "chunks")).find((file) => file.endsWith(".js.map"));
  if (chunk === undefined) throw new Error("the build wrote no shared chunk map");
  return ["index.js.map", "model/index.js.map", join("chunks", chunk)].map((file) =>
    join(dist, file),
  );
};

const isPrivateSource = (source: unknown): boolean =>
  typeof source === "string" && source.includes("node_modules/@jsnb/");

/** A decoded segment: [genColumn, sourceIdx, origLine, origColumn, nameIdx?], every field absolute. */
type Segment =
  [number] | [number, number, number, number] | [number, number, number, number, number];

/** The decoded mappings of a map, each segment absolute. */
function decode(mappings: string): Segment[][] {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const value = new Map(Array.from(chars, (char, index) => [char, index]));
  const read = (text: string, pos: { at: number }) => {
    let result = 0;
    let shift = 0;
    let digit: number;
    do {
      digit = value.get(text.charAt(pos.at++)) ?? 0;
      result |= (digit & 31) << shift;
      shift += 5;
    } while (digit & 32);
    return result & 1 ? -(result >> 1) : result >> 1;
  };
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
      const pos = { at: 0 };
      genColumn += read(part, pos);
      let segment: Segment = [genColumn];
      if (pos.at < part.length) {
        source += read(part, pos);
        origLine += read(part, pos);
        origColumn += read(part, pos);
        segment = [genColumn, source, origLine, origColumn];
        if (pos.at < part.length) {
          name += read(part, pos);
          segment = [genColumn, source, origLine, origColumn, name];
        }
      }
      segments.push(segment);
    }
    lines.push(segments);
  }
  return lines;
}

type PackedMap = {
  sources: string[];
  sourcesContent: (string | null)[];
  mappings: string;
  names: string[];
};

/** The source indices a map's private entries occupy. */
const privateIndices = (map: PackedMap) =>
  new Set(
    map.sources
      .map((source, index) => (isPrivateSource(source) ? index : -1))
      .filter((i) => i >= 0),
  );

describe("scrubMap on the build's maps", () => {
  it("keeps the viewer sources verbatim and drops every private source and its text", () => {
    for (const file of mapPaths()) {
      const original = JSON.parse(readFileSync(file, "utf8")) as PackedMap;
      const scrubbed = scrubMap(structuredClone(original)) as PackedMap;
      const privateAt = privateIndices(original);
      expect(scrubbed.sources.some(isPrivateSource)).toBe(false);
      const kept = original.sources
        .map((_, index) => index)
        .filter((index) => !privateAt.has(index));
      expect(scrubbed.sources).toEqual(kept.map((index) => original.sources[index]));
      expect(scrubbed.sourcesContent).toEqual(kept.map((index) => original.sourcesContent[index]));
      expect(scrubbed.names).toEqual(original.names);
    }
  });

  it("leaves every surviving segment's column and original position untouched, and removes the private ones", () => {
    for (const file of mapPaths()) {
      const original = JSON.parse(readFileSync(file, "utf8")) as PackedMap;
      const scrubbed = scrubMap(structuredClone(original)) as PackedMap;
      const privateAt = privateIndices(original);
      const remap = new Map(
        original.sources
          .map((_, index) => index)
          .filter((index) => !privateAt.has(index))
          .map((index, at) => [index, at]),
      );
      const before = decode(original.mappings);
      const after = decode(scrubbed.mappings);
      expect(after.length).toBe(before.length);
      before.forEach((segments, lineIndex) => {
        const expected = segments
          .filter((segment) => segment.length === 1 || !privateAt.has(segment[1]))
          .map((segment): Segment => {
            if (segment.length === 1) return segment;
            const source = remap.get(segment[1]);
            if (source === undefined) throw new Error("a surviving segment named a removed source");
            if (segment.length === 5) {
              return [segment[0], source, segment[2], segment[3], segment[4]];
            }
            return [segment[0], source, segment[2], segment[3]];
          });
        expect(after[lineIndex]).toEqual(expected);
        for (const segment of after[lineIndex] ?? []) {
          if (segment.length > 1) expect(segment[1]).toBeLessThan(scrubbed.sources.length);
        }
      });
    }
  });

  it("splits the shared chunk's mixed lines: private columns reach no source, viewer columns stay put", () => {
    const chunk = mapPaths().find((file) => file.includes("chunks"));
    if (chunk === undefined) throw new Error("the build wrote no shared chunk map");
    const original = JSON.parse(readFileSync(chunk, "utf8")) as PackedMap;
    const scrubbed = scrubMap(structuredClone(original)) as PackedMap;
    const privateAt = privateIndices(original);
    const before = decode(original.mappings);
    const after = decode(scrubbed.mappings);
    const mixed = before
      .map((segments, lineIndex) => ({ segments, lineIndex }))
      .filter(
        ({ segments }) =>
          segments.some((s) => s.length !== 1 && privateAt.has(s[1])) &&
          segments.some((s) => s.length !== 1 && !privateAt.has(s[1])),
      );
    expect(mixed.length).toBeGreaterThan(0);
    for (const { segments, lineIndex } of mixed) {
      for (const segment of segments) {
        if (segment.length === 1) continue;
        const column = segment[0];
        // the last segment starting at or before this column, as a consumer resolves a position
        let hit: Segment | undefined;
        const afterLine = after[lineIndex];
        if (afterLine === undefined) throw new Error("the scrubbed map has fewer mapping lines");
        for (const candidate of afterLine) {
          if (candidate[0] > column) break;
          hit = candidate;
        }
        if (privateAt.has(segment[1])) {
          expect(
            hit === undefined || hit.length === 1 || !isPrivateSource(scrubbed.sources[hit[1]]),
          ).toBe(true);
        } else {
          expect(hit?.[0]).toBe(column);
        }
      }
    }
  });
});

/** A map's source path at an index, or a failure naming the map's gap. */
const sourceAt = (map: PackedMap, index: number): string => {
  const source = map.sources[index];
  if (source === undefined) throw new Error(`source map has no source ${index.toString()}`);
  return source;
};

/** A map's source text at an index, narrowed from the string-or-null the format allows. */
const contentAt = (map: PackedMap, index: number): string => {
  const content = map.sourcesContent[index];
  if (typeof content !== "string")
    throw new Error(`source map has no text for source ${index.toString()}`);
  return content;
};

/** Asserts a decoded position lands inside its source's lines. */
const expectPositionIn = (text: string, line: number, column: number): void => {
  const lines = text.split("\n");
  expect(line).toBeGreaterThanOrEqual(0);
  expect(line).toBeLessThan(lines.length);
  expect(column).toBeGreaterThanOrEqual(0);
  const target = lines[line];
  if (target === undefined) throw new Error(`source has no line ${line.toString()}`);
  expect(column).toBeLessThanOrEqual(target.length);
};

/** A TypeScript source: its map columns index its own text. A .vue's template columns index the compiler's generated
 * render code, so a column need not sit inside the raw SFC line and is not checked that way. */
const isTypeScriptSource = (source: string): boolean => source.endsWith(".ts");

describe("the worktree maps stay debuggable", () => {
  it("resolves every private source to an in-repo file whose text is the map's sourcesContent", () => {
    for (const file of mapPaths()) {
      const map = JSON.parse(readFileSync(file, "utf8")) as PackedMap;
      const privateAt = privateIndices(map);
      if (privateAt.size === 0) continue;
      for (const index of privateAt) {
        const source = sourceAt(map, index);
        expect(source).toContain("node_modules/@jsnb/");
        const resolved = join(dirname(file), source);
        expect(existsSync(resolved), `${source} exists in the repository`).toBe(true);
        expect(readFileSync(resolved, "utf8")).toBe(map.sourcesContent[index]);
      }
    }
  });

  it("points every private segment at a line and column inside that source's text", () => {
    for (const file of mapPaths()) {
      const map = JSON.parse(readFileSync(file, "utf8")) as PackedMap;
      const privateAt = privateIndices(map);
      if (privateAt.size === 0) continue;
      for (const segment of decode(map.mappings).flat()) {
        if (segment.length === 1 || !privateAt.has(segment[1])) continue;
        const [, sourceIndex, origLine, origColumn] = segment;
        if (!isTypeScriptSource(sourceAt(map, sourceIndex))) continue;
        expectPositionIn(contentAt(map, sourceIndex), origLine, origColumn);
      }
    }
  });

  it("resolves every viewer source to its src file, with matching text and in-range TypeScript positions", () => {
    for (const file of mapPaths()) {
      const map = JSON.parse(readFileSync(file, "utf8")) as PackedMap;
      const privateAt = privateIndices(map);
      const viewerAt = map.sources
        .map((_, index) => index)
        .filter((index) => !privateAt.has(index));
      for (const index of viewerAt) {
        const source = sourceAt(map, index);
        const resolved = join(dirname(file), source);
        expect(existsSync(resolved)).toBe(true);
        expect(relative(root, resolved).split("/")[0]).toBe("src");
        expect(readFileSync(resolved, "utf8")).toBe(map.sourcesContent[index]);
      }
      for (const segment of decode(map.mappings).flat()) {
        if (segment.length === 1 || privateAt.has(segment[1])) continue;
        const [, sourceIndex, origLine, origColumn] = segment;
        if (!isTypeScriptSource(sourceAt(map, sourceIndex))) continue;
        expectPositionIn(contentAt(map, sourceIndex), origLine, origColumn);
      }
    }
  });
});

describe("the pack lifecycle on dist", () => {
  it("swaps scrubbed maps in and restores the worktree's maps with their private sources", () => {
    const worktreeMaps = new Map(mapPaths().map((file) => [file, readFileSync(file, "utf8")]));
    try {
      scrubMaps(dist);
      for (const file of mapPaths()) {
        const packed = JSON.parse(readFileSync(file, "utf8")) as PackedMap;
        expect(packed.sources.some(isPrivateSource)).toBe(false);
        expect(packed.sourcesContent.every((text) => typeof text === "string")).toBe(true);
      }
      // the originals wait outside the packed tree, not under dist
      expect(filesIn(dist).some((file) => file.includes("pack-maps"))).toBe(false);
      expect(filesIn(cache).length).toBe(worktreeMaps.size);
    } finally {
      restoreMaps(dist);
    }
    for (const [file, bytes] of worktreeMaps) expect(readFileSync(file, "utf8")).toBe(bytes);
    const chunkMap = readdirSync(join(dist, "chunks")).find((f) => f.endsWith(".map"));
    if (chunkMap === undefined) throw new Error("the build wrote no shared chunk map");
    const restored = JSON.parse(readFileSync(join(dist, "chunks", chunkMap), "utf8")) as PackedMap;
    expect(restored.sources.some(isPrivateSource)).toBe(true);
    expect(existsSync(cache)).toBe(false);
  });

  it("packs no private source path, text or file, while the worktree maps stay debuggable", () => {
    const before = new Map(mapPaths().map((file) => [file, readFileSync(file, "utf8")]));
    const work = mkdtempSync(join(tmpdir(), "output-view-pack-"));
    try {
      const packed = spawnSync("npm", ["pack", root, "--pack-destination", work], {
        encoding: "utf8",
      });
      expect(packed.status, packed.stderr).toBe(0);
      const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));
      expect(tarball).toBeDefined();
      if (tarball === undefined) throw new Error("npm pack wrote no tarball");
      const untar = spawnSync("tar", ["-xzf", join(work, tarball), "-C", work], {
        encoding: "utf8",
      });
      expect(untar.status, untar.stderr).toBe(0);
      const packagedDist = join(work, "package", "dist");
      const files = filesIn(join(work, "package"));
      expect(files.some((file) => file.includes("@jsnb"))).toBe(false);
      for (const file of files.filter((path) => path.endsWith(".map"))) {
        const map = JSON.parse(readFileSync(file, "utf8")) as PackedMap;
        expect(map.sources.some(isPrivateSource)).toBe(false);
        const worktreeBytes = before.get(join(dist, relative(packagedDist, file)));
        if (worktreeBytes === undefined) throw new Error("no worktree map for a packed map");
        const worktree = JSON.parse(worktreeBytes) as PackedMap;
        const privateText = worktree.sources
          .map((source, index) => (isPrivateSource(source) ? worktree.sourcesContent[index] : null))
          .filter((text): text is string => typeof text === "string");
        for (const text of privateText) expect(map.sourcesContent).not.toContain(text);
      }
      // the packed scripts are the worktree's, byte for byte
      for (const script of files.filter((file) => file.endsWith(".js"))) {
        expect(readFileSync(script)).toEqual(
          readFileSync(join(dist, relative(packagedDist, script))),
        );
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
      restoreMaps(dist);
    }
    for (const [file, bytes] of before) expect(readFileSync(file, "utf8")).toBe(bytes);
  });
});
