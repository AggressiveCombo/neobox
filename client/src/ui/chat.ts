// The chat box of the lobby and the match: its placeholder, how a line is sent, the sent lines that Up and Down
// recall, and the unsent text carried from one screen to the other.

import type { AppCtx } from "../ctx";

/** The chat input placeholder for this device: touch players tap the box to type, everyone else presses Enter. */
export function chatPlaceholder(): string {
  const touch = matchMedia("(pointer: coarse)").matches || navigator.maxTouchPoints > 0;
  return touch ? "Tap here to send a message" : "Press Enter to send a message";
}

/** Lines remembered for recall. */
const SENT_LIMIT = 50;
/** Lines sent since the page loaded, oldest first. */
const sent: string[] = [];
/** How many lines back the recall is (-1: not recalling), and what was typed before it began. */
let back = -1;
let typed = "";
/** The text left in the chat box of the screen that closed last. */
export let chatDraft = "";

/** A chat screen closes: its unsent text waits for the next one. */
export function keepDraft(text: string): void {
  chatDraft = text;
  back = -1;
}

/** Sends a line. */
export function sendLine(ctx: AppCtx, text: string): void {
  sent.push(text);
  if (sent.length > SENT_LIMIT) sent.shift();
  keepDraft("");
  ctx.send({ t: "chat", text });
}

/** Up (1) steps back through the sent lines, Down (-1) forward again; past the newest, what was typed returns. False when there is no line that way. */
export function recallLine(input: HTMLInputElement, step: 1 | -1): boolean {
  if (back === -1) {
    if (step < 0 || sent.length === 0) return false;
    typed = input.value;
  }
  back = Math.max(-1, Math.min(back + step, sent.length - 1));
  input.value = back === -1 ? typed : sent[sent.length - 1 - back];
  return true;
}

/** Recall starts again from the newest line (the box was cleared). */
export function endRecall(): void {
  back = -1;
}
