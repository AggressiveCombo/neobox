// Map documents as files and codes. A document is the map JSON the sim reads; the
// engine validates it when it is tested or encoded, so this module only checks
// the outer shape.

import type { Engine } from "../engine";
import { type Obj, BODY, LIST_KEYS, MAP, asObj, emptyDoc, list } from "./schema";

/** Check the outer shape of a map and keep every other key and the key order. */
export function normalise(value: unknown): Obj {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("The map is not a JSON object");
  const src = value as Obj;
  // Any other JSON (a Hitbox file, a random download) has none of the keys a map is made of.
  if (![...LIST_KEYS, MAP.settings].some((key) => src[key] !== undefined)) throw new Error("This is not a neobox map.");
  for (const key of LIST_KEYS) {
    const v = src[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.some((x) => x === null || typeof x !== "object" || Array.isArray(x))) {
      throw new Error(`"${key}" must be a list of objects`);
    }
  }
  const settings = src[MAP.settings];
  if (settings !== undefined && (settings === null || typeof settings !== "object" || Array.isArray(settings))) {
    throw new Error(`"${MAP.settings}" must be an object`);
  }
  // The encoder leaves out a body id of 0 (its default), which the editor would read as "no body", the ground.
  const bodies = (src[MAP.bodies] as Obj[] | undefined)?.map((b) => (b[BODY.id] === undefined ? { [BODY.id]: 0, ...b } : b));
  return { ...src, ...(bodies && { [MAP.bodies]: bodies }), [MAP.settings]: asObj(settings) };
}

/** Parse map JSON text (a file or the engine's decoded map) into a document. */
export function parseMap(text: string): Obj {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("That is not valid JSON");
  }
  return normalise(value);
}

/** The document as file text. Parsing it back with `parseMap` gives the same document. */
export function mapText(doc: Obj): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The document of a map code. */
export function decodeMap(engine: Pick<Engine, "mapDecode">, code: string): Obj {
  let text: string;
  try {
    text = engine.mapDecode(code.trim());
  } catch {
    throw new Error("That is not a map code.");
  }
  return parseMap(text);
}

const EMPTY_SETTINGS = JSON.stringify(emptyDoc()[MAP.settings]);

/** Nothing drawn and the settings untouched: there is nothing to lose. */
export function isEmptyDoc(doc: Obj): boolean {
  return LIST_KEYS.every((key) => list(doc, key).length === 0) && JSON.stringify(doc[MAP.settings]) === EMPTY_SETTINGS;
}

/** A file name for a map's title: characters that file systems refuse become spaces. */
export function fileName(name: string | null): string {
  const clean = (name ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  return `${clean || "neobox-map"}.json`;
}

export function downloadMap(doc: Obj, name: string | null): void {
  const url = URL.createObjectURL(new Blob([mapText(doc)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName(name);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function readMapFile(file: File): Promise<Obj> {
  return parseMap(await file.text());
}
