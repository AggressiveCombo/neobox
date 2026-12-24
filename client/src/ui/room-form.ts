// A room's name, password, size and visibility as a form in a dialog: Create a room, and Edit room for its host.

import "./room-form.css";
import { MAX_ROOM_NAME_LEN, MAX_ROOM_PASSWORD_LEN, ROOM_MAX_PLAYERS, ROOM_MIN_PLAYERS } from "../protocol";
import { h } from "./dom";
import { icon, type IconName } from "./icons";
import { field, openModal, uid } from "./kit";

/** What the form holds. The caller's object is written while the player types, so it can serve as a draft. */
export interface RoomDraft {
  name: string;
  password: string;
  max: number;
  isPublic: boolean;
}

/** The message fields of `create_room` and `edit_room`. A null password is none given: a new room has none, an edited one keeps its own. */
export interface RoomFields {
  name: string;
  password: string | null;
  max_players: number;
  public: boolean;
}

interface RoomFormOptions {
  title: string;
  action: string;
  actionIcon: IconName;
  draft: RoomDraft;
  nameHint: string;
  /** The room has a password already: an empty field keeps it, and a switch removes it. */
  hasPassword?: boolean;
  /** The smallest size on offer: a room is never made smaller than the players in it. */
  min?: number;
  onsubmit(fields: RoomFields): void;
  onclose?(): void;
}

export function openRoomForm(opts: RoomFormOptions): { close(): void } {
  const { draft } = opts;
  const min = Math.max(ROOM_MIN_PLAYERS, opts.min ?? 0);
  /** The size typed, brought into range and written back. */
  const readMax = (): number => {
    const parsed = Number.parseInt(max.value, 10);
    draft.max = Number.isFinite(parsed) ? Math.min(ROOM_MAX_PLAYERS, Math.max(min, parsed)) : draft.max;
    max.value = String(draft.max);
    return draft.max;
  };
  const name = h("input", {
    type: "text",
    maxlength: MAX_ROOM_NAME_LEN,
    autocomplete: "off",
    value: draft.name,
    oninput: () => {
      draft.name = name.value;
    },
  });
  const password = h("input", {
    type: "password",
    maxlength: MAX_ROOM_PASSWORD_LEN,
    autocomplete: "new-password",
    value: draft.password,
    oninput: () => {
      draft.password = password.value;
    },
  });
  const max = h("input", { type: "number", min, max: ROOM_MAX_PLAYERS, step: 1, value: draft.max, onchange: readMax });
  const isPublic = h("input", {
    type: "checkbox",
    role: "switch",
    checked: draft.isPublic,
    onchange: () => {
      draft.isPublic = isPublic.checked;
    },
  });
  const publicHint = h("p", { class: "field-hint", id: uid("h") }, "Public rooms show in the list. Private rooms open only with the code.");
  isPublic.setAttribute("aria-describedby", publicHint.id);
  const noPassword = h("input", {
    type: "checkbox",
    role: "switch",
    onchange: () => {
      password.disabled = noPassword.checked;
    },
  });

  // Each modal gets its own id: a closing modal stays in the DOM for its exit animation, so a shared id would match it.
  const id = uid("room-form");
  const form = h(
    "form",
    {
      id,
      class: "room-form",
      onsubmit: (e: Event) => {
        e.preventDefault();
        opts.onsubmit({
          name: name.value.trim(),
          password: noPassword.checked ? "" : password.value === "" ? null : password.value,
          max_players: readMax(),
          public: isPublic.checked,
        });
        modal.close();
      },
    },
    field("Room name", name, opts.nameHint),
    field("Password", password, opts.hasPassword ? "Leave empty to keep the password it has." : "Optional. Players type it to join."),
    opts.hasPassword ? h("label", { class: "check" }, noPassword, "Remove the password") : null,
    field("Max players", max, `${min} to ${ROOM_MAX_PLAYERS} players`),
    h("div", null, h("label", { class: "check" }, isPublic, "Public"), publicHint),
  );
  // The submit button sits in the modal's action row, outside the form, so it names the form.
  const submit = h("button", { type: "submit", class: "primary" }, icon(opts.actionIcon, 18), opts.action);
  submit.setAttribute("form", id);
  const modal = openModal({
    title: opts.title,
    body: [form],
    actions: [h("button", { type: "button", onclick: () => modal.close() }, icon("x", 18), "Cancel"), submit],
    onclose: opts.onclose,
  });
  return modal;
}
