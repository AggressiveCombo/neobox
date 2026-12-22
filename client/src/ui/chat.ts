// The chat box of the lobby and the match: its placeholder, how a line is sent, the sent lines that Up and Down
// recall, and the unsent text carried from one screen to the other.

import { recordClip } from "../clips";
import type { AppCtx } from "../ctx";
import { appendChat } from "../state";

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

/** Sends a line. `/record` in a running match is cut from this client's own recording; its outcome is a local line. */
export function sendLine(ctx: AppCtx, text: string): void {
  sent.push(text);
  if (sent.length > SENT_LIMIT) sent.shift();
  keepDraft("");
  if (text.toLowerCase() === "/record" && ctx.store.state.inMatch) {
    void recordClip(ctx).then((notice) => ctx.store.set({ chat: appendChat(ctx.store.state.chat, { from: null, name: "", text: notice }) }));
  } else {
    ctx.send({ t: "chat", text });
  }
}

/** Up (1) steps back through the sent lines, Down (-1) forward again; past the newest, what was typed returns. */
export function recallLine(input: HTMLInputElement, step: 1 | -1): void {
  if (back === -1) {
    if (step < 0 || sent.length === 0) return;
    typed = input.value;
  }
  back = Math.max(-1, Math.min(back + step, sent.length - 1));
  input.value = back === -1 ? typed : sent[sent.length - 1 - back];
}

/** Recall starts again from the newest line (the box was cleared). */
export function endRecall(): void {
  back = -1;
}
