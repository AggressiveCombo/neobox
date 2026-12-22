// Notifications from the neobox team: one unread count for the app, polled while signed in, and the bell that shows
// it (the menu's top-right tools). Opening the bell lists the messages and marks them read.

import { errorText } from "../account";
import { fetchNotifications, markNotificationsRead, type NotificationItem, type NotificationList } from "../api";
import type { AppCtx } from "../ctx";
import { h } from "./dom";
import { icon } from "./icons";
import { openModal } from "./kit";

const POLL_MS = 60_000;

let unread = 0;
/** Set once this account's first count is in: messages already waiting then are not announced. */
let counted = false;
const listeners = new Set<() => void>();

function setUnread(n: number): void {
  unread = n;
  for (const l of listeners) l();
}

/** Fetches the unread count for a signed-in player and polls it every minute while the page is visible. Guests have
 *  no notifications: nothing is fetched and the count is 0. Call once. */
export function startNotifications(ctx: AppCtx): void {
  const refresh = async (): Promise<void> => {
    if (ctx.store.state.account === null) return;
    try {
      const count = (await fetchNotifications()).unread;
      if (counted && count > unread) ctx.sfx.ui("notify");
      counted = true;
      setUnread(count);
    } catch {
      // Offline or the session ended: keep the last count; the next poll tries again.
    }
  };
  ctx.store.subscribe((state, prev) => {
    if (state.account?.id === prev.account?.id) return;
    counted = false;
    if (state.account === null) setUnread(0);
    else void refresh();
  });
  void refresh();
  setInterval(() => {
    if (document.visibilityState === "visible") void refresh();
  }, POLL_MS);
}

/** The bell: hidden for guests, its badge shows the unread count. `destroy` stops following the count. */
export function notificationBell(ctx: AppCtx): { el: HTMLButtonElement; destroy(): void } {
  const badge = h("span", { class: "home-bell-count", "aria-hidden": "true", hidden: true });
  const el = h(
    "button",
    { type: "button", class: "icon quiet home-tool home-bell", title: "Notifications", onclick: () => void openNotifications(ctx) },
    icon("bell", 20),
    badge,
  );
  const sync = (): void => {
    // Guests have no notifications. The tools are right-aligned, so the bell appearing moves nothing else.
    el.hidden = ctx.store.state.account === null;
    badge.textContent = unread > 99 ? "99+" : String(unread);
    badge.hidden = unread === 0;
    el.setAttribute("aria-label", unread === 0 ? "Notifications" : `Notifications, ${unread} unread`);
  };
  sync();
  listeners.add(sync);
  const unsub = ctx.store.subscribe((state, prev) => {
    if (state.account !== prev.account) sync();
  });
  return {
    el,
    destroy() {
      listeners.delete(sync);
      unsub();
    },
  };
}

/** Opens the player's notifications, newest first. Opening marks them all read, which clears the badge. */
async function openNotifications(ctx: AppCtx): Promise<void> {
  let list: NotificationList;
  try {
    list = await fetchNotifications();
  } catch (err) {
    ctx.toast(errorText(err), "error");
    return;
  }
  openModal({
    title: "Notifications",
    body: [
      list.items.length === 0
        ? h("p", { class: "muted notify-empty" }, "No notifications yet.")
        : h("ul", { class: "notify-list" }, ...list.items.map(notificationRow)),
    ],
  });
  try {
    await markNotificationsRead();
    setUnread(0);
  } catch (err) {
    ctx.toast(errorText(err), "error");
  }
}

function notificationRow(n: NotificationItem): HTMLElement {
  const when = new Date(n.created * 1000);
  const shown = when.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return h(
    "li",
    { class: n.read ? "notify-item" : "notify-item unread" },
    h(
      "div",
      { class: "notify-meta" },
      h("span", { class: "notify-from" }, "neobox team"),
      h("time", { datetime: when.toISOString() }, shown),
      n.read ? null : h("span", { class: "notify-new" }, "New"),
    ),
    h("p", { class: "notify-text" }, n.body),
  );
}
