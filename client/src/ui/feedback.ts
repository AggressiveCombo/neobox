// The bug report and suggestion form, and the buttons that open it: in the work-in-progress line (every screen but the
// menu and game views), on the main menu and in the match menu. Opening it loses no state.

import { errorText } from "../account";
import { sendFeedback, type FeedbackKind } from "../api";
import type { AppCtx } from "../ctx";
import { GAME_MODES } from "../protocol";
import { buildId } from "../version";
import { h } from "./dom";
import { icon, type IconName } from "./icons";
import { openModal, seg } from "./kit";

const MAX_LEN = 1000;

function captureContext(ctx: AppCtx): { screen: string; context: string; summary: string; name: string } {
  const s = ctx.store.state;
  const screen = s.screen;
  const parts: string[] = [];
  const summaryParts: string[] = [`screen: ${screen}`];

  if (s.room) {
    parts.push(`room=${s.room.code}`);
    summaryParts.push(`room ${s.room.code}`);
    if (s.room.map_name) {
      parts.push(s.room.map ? `map=${s.room.map_name} (#${s.room.map.id})` : `map=${s.room.map_name}`);
      summaryParts.push(`map "${s.room.map_name}"`);
    }
    const modeNum = s.room.settings["game_mode"];
    if (typeof modeNum === "number") {
      const mName = GAME_MODES.find((m) => m.id === modeNum)?.name ?? String(modeNum);
      parts.push(`mode=${mName}`);
    }
    if (s.inMatch) parts.push("in_match=true");
  }
  const renderer = document.documentElement.dataset.renderer;
  if (renderer) parts.push(`renderer=${renderer}`);
  parts.push(`viewport=${window.innerWidth}x${window.innerHeight}`);
  if (buildId) parts.push(`build=${buildId.slice(0, 12)}`);

  const name = s.account?.name || s.name || "Guest";
  return {
    screen,
    context: parts.join(" | "),
    summary: summaryParts.join(" · "),
    name,
  };
}

export function openFeedbackModal(ctx: AppCtx, initialKind: FeedbackKind): void {
  let kind: FeedbackKind = initialKind;
  let busy = false;
  const snap = captureContext(ctx);

  const textarea = h("textarea", {
    class: "feedback-textarea",
    rows: 5,
    maxlength: MAX_LEN,
    placeholder: "",
    "aria-label": "Details",
  });
  const counter = h("span", { class: "feedback-count" }, `0 / ${MAX_LEN}`);
  const metaLine = h("div", { class: "feedback-meta" }, h("span", null, `Context: ${snap.summary}`), counter);
  const statusEl = h("p", { class: "field-hint feedback-err", role: "alert", hidden: true });

  const submitBtn = h("button", { type: "button", class: "primary feedback-submit", disabled: true }, icon("send", 18), h("span"));
  const submitLabel = submitBtn.lastElementChild as HTMLElement;

  let modal: { close(): void } | null = null;

  const syncKind = (next: FeedbackKind): void => {
    kind = next;
    textarea.placeholder =
      kind === "bug"
        ? "What went wrong? Describe what happened and how to reproduce it..."
        : "What would make neobox better? Share your idea or feature request...";
    submitLabel.textContent = kind === "bug" ? "Send bug report" : "Send suggestion";
    if (titleEl) titleEl.textContent = kind === "bug" ? "Report a bug" : "Send a suggestion";
  };

  const syncInput = (): void => {
    const len = textarea.value.length;
    counter.textContent = `${len} / ${MAX_LEN}`;
    submitBtn.disabled = busy || textarea.value.trim().length === 0;
    if (!statusEl.hidden && textarea.value.trim().length > 0) statusEl.hidden = true;
  };
  textarea.addEventListener("input", syncInput);

  const send = async (): Promise<void> => {
    const message = textarea.value.trim();
    if (!message || busy) return;
    if (!navigator.onLine) {
      statusEl.textContent = "You are offline — connect to the internet to send this.";
      statusEl.hidden = false;
      return;
    }
    busy = true;
    submitBtn.disabled = true;
    statusEl.hidden = true;
    try {
      await sendFeedback({
        kind,
        message,
        screen: snap.screen,
        context: snap.context,
        name: snap.name,
      });
      modal?.close();
      ctx.toast(kind === "bug" ? "Bug report sent — thank you!" : "Suggestion sent — thank you!");
    } catch (err) {
      statusEl.textContent = errorText(err);
      statusEl.hidden = false;
      busy = false;
      syncInput();
    }
  };

  submitBtn.addEventListener("click", () => void send());
  textarea.addEventListener("keydown", (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void send();
    }
  });

  const kindSeg = seg<FeedbackKind>(
    "Feedback type",
    [
      { value: "bug", label: "Bug report", icon: "bug" },
      { value: "suggestion", label: "Suggestion", icon: "lightbulb" },
    ],
    kind,
    (v) => syncKind(v),
  );

  let titleEl: HTMLElement | null = null;
  modal = openModal({
    title: kind === "bug" ? "Report a bug" : "Send a suggestion",
    body: [
      h("div", { class: "feedback-form" }, kindSeg.el, textarea, metaLine, statusEl),
    ],
    actions: [
      submitBtn,
      h("button", { type: "button", onclick: () => modal?.close() }, icon("x", 18), "Cancel"),
    ],
  });
  // Update the dialog title dynamically when toggling between Bug report & Suggestion.
  titleEl = document.querySelector<HTMLElement>("dialog.modal[open] .modal-title");
  syncKind(kind);
  syncInput();
  textarea.focus();
}

const BUTTONS: Record<FeedbackKind, { icon: IconName; short: string; label: string }> = {
  bug: { icon: "bug", short: "Bug", label: "Report a bug" },
  // Each label holds its short text, so voice control finds the button by what it shows.
  suggestion: { icon: "lightbulb", short: "Suggest", label: "Suggest an idea" },
};

/** A button that opens the bug or suggestion form: in the work-in-progress line, on the main menu ("short" text) and in
 *  the match menu ("label"). */
export function feedbackButton(ctx: AppCtx, kind: FeedbackKind, text: "short" | "label", className?: string): HTMLButtonElement {
  const { icon: glyph, short, label } = BUTTONS[kind];
  return h(
    "button",
    { type: "button", class: className, title: label, "aria-label": label, onclick: () => ctx.openFeedback(kind) },
    icon(glyph, text === "short" ? 14 : 18),
    h("span", null, text === "short" ? short : label),
  );
}

/** Puts Bug and Suggest into the work-in-progress line, once, at startup. */
export function mountFeedbackBar(ctx: AppCtx): void {
  const wip = document.querySelector<HTMLElement>("[data-wip]");
  if (!wip) return;
  wip.appendChild(h("div", { class: "wip-actions" }, feedbackButton(ctx, "bug", "short", "wip-btn"), feedbackButton(ctx, "suggestion", "short", "wip-btn")));
}
