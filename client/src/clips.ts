// Clips: the last part of a match, recorded by the server (/record) and played on
// the main menu. Typed wrappers over /api/clips; failures carry the server's `error` text.

import { pageFetch } from "./page-leave";
import { HttpError } from "./http-error";

/** One clip in the listing (GET /api/clips), newest first. */
export interface ClipSummary {
  id: number;
  recorder: string;
  map_name: string;
  created: number;
  size: number;
}

async function clipRequest(path: string, init?: RequestInit): Promise<Response> {
  const res = await pageFetch(path, init);
  if (res.ok) return res;
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  throw typeof body?.error === "string" ? new Error(body.error) : new HttpError(res.status);
}

/**
 * One page of clips, newest first. `before`: the id of the last clip of the previous page.
 * `signal` abandons the request when the page is leaving (see menu-clips.ts).
 */
export async function listClips(before?: number, signal?: AbortSignal): Promise<ClipSummary[]> {
  const query = before === undefined ? "" : `?before=${before}`;
  const res = await clipRequest(`/api/clips${query}`, { headers: { accept: "application/json" }, signal });
  return (await res.json()) as ClipSummary[];
}

/** The replay JSON text of a clip, ready for `Engine.replayLoad`. */
export async function fetchClipReplay(id: number, signal?: AbortSignal): Promise<string> {
  const res = await clipRequest(`/api/clips/${id}`, { signal });
  return res.text();
}
