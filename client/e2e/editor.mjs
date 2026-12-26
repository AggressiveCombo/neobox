// Scenarios for keeping maps: Save and the library link, the room editor, drafts, version history, Hitbox.io imports,
// cleaning up the library and the editor on phones.

import { deflateSync } from "node:zlib";

import {
  adminPost,
  adminRoom,
  builtinMaps,
  button,
  createRoom,
  draftWhere,
  editorReady,
  gotoApp,
  ipIn,
  menuName,
  navTo,
  PASSWORD,
  regionServers,
  pressUpload,
  signedIn,
  signUp,
  sleep,
  startMatch,
  startServer,
  uniqueName,
  waitStable,
} from "./lib.mjs";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

const toast = (page, text) => page.locator(".toast").filter({ hasText: text }).first().waitFor();

/** The editor with its map loaded; returns the canvas box. */
async function openSoloEditor(page) {
  await navTo(page, "Map editor");
  return editorReady(page);
}

/** Draws a box with its corner at (fx, fy), fractions of the canvas, and returns to the Select tool. */
async function drawBox(page, box, fx, fy) {
  await button(page, "Box").click();
  await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * (fx + 0.1), box.y + box.height * (fy + 0.08), { steps: 5 });
  await page.mouse.up();
  await button(page, "Select").click();
}

async function shapeCount(page) {
  return Number(/^(\d+)/.exec(await page.locator(".editor-lag").textContent())[1]);
}

// Attached, not visible: an empty map and the scope bar hide the readout.
const shapes = (page, n) => page.locator(".editor-lag").filter({ hasText: new RegExp(`^${n} physics shape`) }).waitFor({ state: "attached" });

const state = (page, text) => page.locator(".editor-state").filter({ hasText: new RegExp(`^${text}$`) }).waitFor();

async function openMenu(page) {
  await button(page, "Menu").click();
  await page.locator(".editor-menu").waitFor({ state: "visible" });
  return page.locator(".editor-menu");
}

/** Opens one of the player's own maps from the menu. */
async function openOwn(page, name) {
  const menu = await openMenu(page);
  await menu.locator(".editor-map-row .editor-item").filter({ hasText: `${name} ·` }).first().click();
}

async function mine(h, base) {
  const res = await h.context.request.get(`${base}/api/library/mine`);
  return (await res.json()).map((m) => m.name).sort();
}

async function saveNewMap(page, name, title = "Save to library") {
  const dialog = page.getByRole("dialog", { name: title, exact: true });
  await dialog.waitFor();
  await dialog.getByLabel("Map name", { exact: true }).fill(name);
  await button(dialog, "Save").click();
  await toast(page, "Saved to your library");
}

/** The save dialog is there before the library has answered. A name that turns out to be taken is asked about, not saved twice. */
async function editorSaveAtOnce(s) {
  const user = await signedIn(s, "early");
  const { page } = user;
  await upload(user, s.base, "Tower", "unlisted", RACE);
  const box = await openSoloEditor(page);
  await drawBox(page, box, 0.3, 0.3);
  let answer;
  const held = new Promise((resolve) => (answer = resolve));
  await page.route("**/api/library/mine", async (route) => {
    await held;
    await route.continue();
  });
  await page.keyboard.press("Control+s");
  const dialog = page.getByRole("dialog", { name: "Save to library", exact: true });
  await dialog.getByRole("radio", { name: "Private", exact: true, checked: true }).waitFor();
  await dialog.getByLabel("Map name", { exact: true }).fill("Tower");
  await button(dialog, "Save").click();
  await state(page, "Saving…");
  answer();
  await dialog.getByText("You already have a map called “Tower”.").waitFor();
  await dialog.getByRole("radio", { name: "Unlisted", exact: true, checked: true }).waitFor();
  const before = await mine(user, s.base);
  check(before.join() === "Tower", `the library has ${before.join(", ")} before the question was answered`);
  await button(dialog, "Keep both").click();
  await toast(page, "Saved to your library");
  const after = await mine(user, s.base);
  check(after.join() === "Tower,Tower (2)", `the library has ${after.join(", ")} after keeping both`);
  return "the dialog opens at once and a taken name is asked about when the list arrives";
}

/** Save updates the map that was opened, reopening shows it, unsaved work survives, and a name clash is said. */
async function editorSaveFlow(s) {
  const user = await signedIn(s, "saver");
  const { page } = user;
  let box = await openSoloEditor(page);
  await state(page, "Not in your library");
  await drawBox(page, box, 0.2, 0.3);
  await page.keyboard.press("Control+s");
  const dialog = page.getByRole("dialog", { name: "Save to library", exact: true });
  await dialog.getByRole("radio", { name: "Private", exact: true, checked: true }).waitFor();
  await saveNewMap(page, "Tower");
  await state(page, "Saved");
  await drawBox(page, box, 0.6, 0.3);
  await state(page, "Unsaved changes");
  await button(page, "Save").click();
  await page.locator(".toast-info").filter({ hasText: /^Saved$/ }).waitFor();
  check((await page.locator("dialog[open]").count()) === 0, "saving a map that is in the library opened a dialog");
  await state(page, "Saved");
  // The library copy is what was just saved, not the code the lists cached earlier.
  await openOwn(page, "Tower");
  await shapes(page, 2);
  await state(page, "Saved");

  await page.reload();
  await menuName(page).waitFor();
  box = await openSoloEditor(page);
  await shapes(page, 2);
  await state(page, "Saved");
  await drawBox(page, box, 0.4, 0.6);
  await draftWhere(page, (d) => d.dirty && d.doc.b.length === 3, "with the unsaved third box");
  await page.reload();
  await menuName(page).waitFor();
  box = await openSoloEditor(page);
  await shapes(page, 3);
  await state(page, "Unsaved changes");

  // Opening another map asks first, and the unsaved work stays under Recent work.
  await openOwn(page, "Tower");
  const replace = page.getByRole("alertdialog", { name: "Replace the current map?", exact: true });
  await button(replace, "Replace map").click();
  await shapes(page, 2);
  let menu = await openMenu(page);
  await menu.locator(".editor-recent-item").filter({ hasText: "unsaved changes" }).first().click();
  await shapes(page, 3);
  await state(page, "Unsaved changes");

  menu = await openMenu(page);
  await button(menu, "Save a copy").click();
  const copy = page.getByRole("dialog", { name: "Save a copy", exact: true });
  check((await copy.getByLabel("Map name", { exact: true }).inputValue()) === "Tower (2)", "the copy is not offered as Tower (2)");
  await button(copy, "Save").click();
  await toast(page, "Saved to your library");
  await state(page, "Saved");
  check(JSON.stringify(await mine(user, s.base)) === '["Tower","Tower (2)"]', `library after a copy: ${await mine(user, s.base)}`);

  // A new map under a taken name can replace that map instead of adding a second one.
  menu = await openMenu(page);
  await button(menu, "New map").click();
  await shapes(page, 0);
  box = await editorReady(page);
  await drawBox(page, box, 0.5, 0.4);
  await page.keyboard.press("Control+s");
  await dialog.getByLabel("Map name", { exact: true }).fill("Tower");
  await dialog.getByText("You already have a map called “Tower”.").waitFor();
  await button(dialog, "Keep both").waitFor();
  await button(dialog, "Replace it").click();
  await toast(page, "Saved to your library");
  check(JSON.stringify(await mine(user, s.base)) === '["Tower","Tower (2)"]', `library after replacing: ${await mine(user, s.base)}`);
  await openOwn(page, "Tower (2)");
  await shapes(page, 3);
  await openOwn(page, "Tower");
  await shapes(page, 1);
  return "Ctrl+S and Save update the map, reopen shows it, drafts survive reload, Recent work, copy and replace";
}

/** Without an account Save keeps the map on this device: past the newest ten drafts, through a room, until it is deleted or uploaded. */
async function editorGuestSave(s) {
  const guest = await s.open("gsave", { name: uniqueName("gs") });
  const { page } = guest;
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  let box = await openSoloEditor(page);
  await state(page, "Not saved yet");
  await drawBox(page, box, 0.2, 0.3);
  await page.keyboard.press("Control+s");
  const dialog = page.getByRole("dialog", { name: "Save on this device", exact: true });
  await button(dialog, "Save").click();
  await dialog.getByText("Give the map a name.").waitFor();
  await dialog.getByLabel("Map name", { exact: true }).fill("Tower");
  await button(dialog, "Save").click();
  await toast(page, "Saved on this device");
  await state(page, "Saved on this device");

  // A later change is kept by itself, and Save asks nothing more.
  await drawBox(page, box, 0.6, 0.3);
  await state(page, "Saved on this device");
  await draftWhere(page, (d) => d.touched === 2 && d.doc.b.length === 2, "with the second box");
  await page.keyboard.press("Control+s");
  check((await page.locator("dialog[open]").count()) === 0, "saving again opened a dialog");

  // Newer work than the ten drafts that are kept pushes out unsaved work only.
  await button(await openMenu(page), "New map").click();
  await shapes(page, 0);
  check((await page.locator("[role=alertdialog]").count()) === 0, "a saved map asked before it was put away");
  box = await editorReady(page);
  await page.evaluate(async () => {
    const done = (r) => new Promise((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
    const db = await done(indexedDB.open("neobox.editor.drafts"));
    const store = db.transaction("drafts", "readwrite").objectStore("drafts");
    const tower = (await done(store.getAll())).find((d) => d.name === "Tower");
    for (let i = 0; i < 12; i++) await done(store.put({ ...tower, id: `filler-${i}`, name: `Filler ${i}`, touched: 1, savedAt: tower.savedAt + 1 + i }));
    db.close();
  });
  await drawBox(page, box, 0.4, 0.4);
  await draftWhere(page, (d) => d.name === null && d.doc.b.length === 1, "of the third map");
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  await openSoloEditor(page);
  let menu = await openMenu(page);
  await menu.locator(".editor-recent-item").filter({ hasText: "Filler 11" }).waitFor();
  check((await menu.locator(".editor-recent-item").filter({ hasText: /Filler/ }).count()) === 9, "the drafts were not tidied to ten");
  check((await menu.locator(".editor-recent-item").filter({ hasText: "Tower" }).count()) === 0, "the saved map is under Recent work too");
  await button(menu, "Close").click();
  await openOwn(page, "Tower");
  await button(page.getByRole("alertdialog", { name: "Replace the current map?", exact: true }), "Replace map").click();
  await shapes(page, 2);
  await state(page, "Saved on this device");

  // Another map of that name: keep both numbers it, and replace leaves one.
  await button(await openMenu(page), "New map").click();
  await shapes(page, 0);
  box = await editorReady(page);
  await drawBox(page, box, 0.4, 0.4);
  await page.keyboard.press("Control+s");
  await dialog.getByLabel("Map name", { exact: true }).fill("tower");
  await dialog.getByText("You already have a map called “Tower” on this device.").waitFor();
  await button(dialog, "Keep both").click();
  await state(page, "Saved on this device");
  check((await page.getByLabel("Editor map name", { exact: true }).inputValue()) === "tower (2)", "the second map is not numbered");
  await button(await openMenu(page), "New map").click();
  await shapes(page, 0);
  await drawBox(page, box, 0.3, 0.3);
  await page.keyboard.press("Control+s");
  await dialog.getByLabel("Map name", { exact: true }).fill("tower (2)");
  await button(dialog, "Replace it").click();
  await dialog.waitFor({ state: "detached" });
  menu = await openMenu(page);
  const rows = menu.locator(".editor-map-row");
  await rows.nth(1).waitFor();
  check((await rows.count()) === 2, `${await rows.count()} maps on this device after replacing one of two`);

  // Deleting the map on screen leaves it as unsaved work.
  await button(menu, "Delete tower (2)").click();
  await button(page.getByRole("alertdialog"), "Delete map").click();
  await toast(page, "Map deleted.");
  // the list is read from the browser's storage again after the message
  await rows.nth(1).waitFor({ state: "detached" });
  check((await rows.count()) === 1, `${await rows.count()} maps on this device after deleting one of two`);
  await button(menu, "Close").click();
  await state(page, "Not saved yet");

  // Saved from a room's editor and sent to the room, the map is still a saved one when the editor opens again.
  await createRoom(guest, s.base, uniqueName("gsr"), { isPublic: false });
  await button(page, "Change map").click();
  await button(page, "Editor").click();
  box = await editorReady(page);
  await drawBox(page, box, 0.4, 0.2);
  await page.keyboard.press("Control+s");
  await dialog.getByLabel("Map name", { exact: true }).fill("Room map");
  await button(dialog, "Save").click();
  await state(page, "Saved on this device");
  await button(page, "Use in room").click();
  await page.locator(".room-map-name").filter({ hasText: "Room map" }).waitFor();
  await button(page, "Change map").click();
  await button(page, "Editor").click();
  await editorReady(page);
  await state(page, "Saved on this device");
  await draftWhere(page, (d) => d.name === "Room map" && d.touched === 2, "of the room's saved map");
  return "a guest's maps stay on the device past ten drafts and through a room; names, replace and delete work";
}

/** A map saved on this device goes to the library once its player signs in, and is then a library map only. */
async function editorDeviceToLibrary(s) {
  const user = await s.open("gsup");
  const { page } = user;
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  const box = await openSoloEditor(page);
  await drawBox(page, box, 0.2, 0.3);
  await page.keyboard.press("Control+s");
  const device = page.getByRole("dialog", { name: "Save on this device", exact: true });
  await device.getByLabel("Map name", { exact: true }).fill("Moved in");
  await button(device, "Save").click();
  await state(page, "Saved on this device");
  const name = uniqueName("gsup");
  await signUp(user, s.base, name);
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  await openSoloEditor(page);
  await state(page, "Saved on this device");
  await page.keyboard.press("Control+s");
  await saveNewMap(page, "Moved in");
  await state(page, "Saved");
  await draftWhere(page, (d) => d.link !== null && d.touched === 1, "linked to the library");
  const menu = await openMenu(page);
  await menu.locator(".editor-map-row").filter({ hasText: "Moved in ·" }).waitFor();
  check((await menu.locator(".editor-map-row").count()) === 1, "the uploaded map is listed on this device too");
  await button(menu, "Close").click();

  // Signed out, a changed library map that is only downloaded does not pass for the library's copy later.
  await user.context.request.post(`${s.base}/api/account/logout`);
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  await drawBox(page, await openSoloEditor(page), 0.6, 0.3);
  await button(await openMenu(page), "Download").click();
  await draftWhere(page, (d) => d.doc.b.length === 2, "with the second box");
  const login = await user.context.request.post(`${s.base}/api/account/login`, { data: { name, password: PASSWORD, remember: false } });
  check(login.ok(), `login: ${login.status()}`);
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  await openSoloEditor(page);
  await shapes(page, 2);
  await state(page, "Unsaved changes");
  return "signing in and saving moves a device map to the library; a download made signed out does not read as saved there";
}

/** A browser that refuses storage says the map was not kept, and Save does not claim otherwise. */
async function editorGuestSaveRefused(s) {
  const { page, context } = await s.open("gsref");
  await context.addInitScript(() => {
    indexedDB.constructor.prototype.open = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
  });
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  const box = await openSoloEditor(page);
  await drawBox(page, box, 0.2, 0.3);
  await state(page, "Not kept on this device");
  await page.keyboard.press("Control+s");
  const dialog = page.getByRole("dialog", { name: "Save on this device", exact: true });
  await dialog.getByLabel("Map name", { exact: true }).fill("Tower");
  await button(dialog, "Save").click();
  await toast(page, "This browser could not keep the map. Download it from the menu instead.");
  check((await page.locator(".toast").filter({ hasText: "Saved on this device" }).count()) === 0, "Save claimed to have kept the map");
  await button(dialog, "Cancel").click();
  await state(page, "Not kept on this device");
  return "a refused save says so and offers the download";
}

/** The room editor keeps updating the same library map, and its work survives Back. */
async function editorRoomSave(s) {
  const user = await signedIn(s, "roomed");
  const { page } = user;
  await createRoom(user, s.base, uniqueName("edr"), { isPublic: false });
  const editRoomMap = async () => {
    await button(page, "Change map").click();
    await button(page, "Editor").click();
  };
  const openEditor = async () => {
    await editRoomMap();
    return editorReady(page);
  };
  const useInRoom = async () => {
    await button(page, "Use in room").click();
    await page.locator("h1.room-title").waitFor();
  };
  for (let round = 1; round <= 3; round++) {
    const box = await openEditor();
    if (round > 1) await state(page, "Saved");
    await drawBox(page, box, 0.1 + round * 0.2, 0.15);
    if (round === 1) {
      await button(page, "Save").click();
      await saveNewMap(page, "Arena");
    } else {
      await page.keyboard.press("Control+s");
      await page.locator(".toast-info").filter({ hasText: /^Saved$/ }).last().waitFor();
    }
    await state(page, "Saved");
    await useInRoom();
  }
  check(JSON.stringify(await mine(user, s.base)) === '["Arena"]', `library after three rounds: ${await mine(user, s.base)}`);

  let box = await openEditor();
  await state(page, "Saved");
  const saved = await shapeCount(page);
  await drawBox(page, box, 0.3, 0.6);
  await draftWhere(page, (d) => d.unsent, "of the unsent room edit");
  // The browser's Back goes to the room, not out of it.
  await page.goBack();
  await page.locator("h1.room-title").waitFor();
  await toast(page, "The room does not have your edits yet.");
  await editRoomMap();
  const restore = page.getByRole("dialog", { name: "Restore your unsaved edits?", exact: true });
  await button(restore, "Restore my edits").click();
  await editorReady(page);
  await shapes(page, saved + 1);
  await state(page, "Unsaved changes");
  await useInRoom();

  // Sent but not saved: still the same library map, and Save updates it.
  await openEditor();
  await shapes(page, saved + 1);
  await state(page, "Unsaved changes");
  await page.keyboard.press("Control+s");
  await state(page, "Saved");
  check(JSON.stringify(await mine(user, s.base)) === '["Arena"]', `library after sending unsaved edits: ${await mine(user, s.base)}`);
  return "one library map after three room rounds; Back keeps the room and offers the edits back";
}

/** A kick and a server restart leave the editor open with the work. */
async function editorRoomLost(s) {
  const server = await startServer();
  s.env.base = server.base;
  const user = await signedIn(s, "lost");
  const { page } = user;
  const openRoomEditor = async () => {
    const code = await createRoom(user, server.base, uniqueName("edl"), { isPublic: false });
    await button(page, "Change map").click();
    await button(page, "Editor").click();
    const box = await editorReady(page);
    await drawBox(page, box, 0.4, 0.2);
    return { code, count: await shapeCount(page) };
  };
  const stillThere = async (count, what) => {
    await button(page, "Use in room").waitFor({ state: "hidden" });
    check((await shapeCount(page)) === count, `${what}: the drawn box is gone`);
  };

  const first = await openRoomEditor();
  const { players } = await adminRoom(server.base, first.code);
  const kicked = await adminPost(server.base, `/admin/api/rooms/${first.code}`, { action: "kick", player: players[0].id, ban: false });
  check(kicked.status < 300, `admin kick: ${kicked.status} ${kicked.text}`);
  await toast(page, "You were kicked from the room.");
  await stillThere(first.count, "after a kick");
  await button(page, "Back").click();
  await menuName(page).waitFor();

  const second = await openRoomEditor();
  await server.stop();
  await page.locator(".reconnect-banner").waitFor({ state: "visible" });
  await button(page, "Use in room").waitFor({ state: "visible" });
  await startServer({ port: server.port });
  await page.locator(".reconnect-banner").waitFor({ state: "hidden", timeout: 30_000 });
  await stillThere(second.count, "after a server restart");
  await toast(page, "The server restarted, so that room is gone");
  check((await page.locator(".toast").filter({ hasText: "Join a room first" }).count()) === 0, "the editor talked to the room that is gone");
  // The sockets the restart closed are expected, and so is a refused settings save: the new server has no accounts.
  user.problems = user.problems.filter((p) => !/WebSocket|wss?:\/\/|ERR_CONNECTION_REFUSED|status of 401/.test(p));
  return "kick and restart keep the editor and its work";
}

/** The room's map refused once is asked for again; one that never comes is not replaced by a blank map to edit. */
async function editorRoomMapRefused(s) {
  const host = await s.open("rmref", { name: uniqueName("rmr") });
  const { page } = host;
  let refusals = 0;
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (refusals > 0 && message === '{"t":"get_map"}') {
        refusals--;
        ws.send(JSON.stringify({ t: "error", code: "rate_limited", message: "You're doing that too much!" }));
      } else server.send(message);
    });
  });
  await createRoom(host, s.base, uniqueName("rmr"), { isPublic: false });
  await page.waitForLoadState("networkidle");
  refusals = 1;
  await button(page, "Change map").click();
  await button(page, "Editor").click();
  await editorReady(page);
  const count = await shapeCount(page);
  check(count > 0, "the room's map opened blank after one refusal");
  await button(page, "Back").click();
  await page.locator("h1.room-title").waitFor();

  refusals = Infinity;
  await button(page, "Change map").click();
  await button(page, "Editor").click();
  const failed = page.getByRole("dialog", { name: "The room's map did not load", exact: true });
  await failed.waitFor({ timeout: 30_000 });
  refusals = 0;
  await button(failed, "Try again").click();
  await editorReady(page);
  await shapes(page, count);
  return "a refused map is asked for again; without it the editor offers Try again, which loads it";
}

/**
 * The connection drops while the editor waits for the room's map: the map is asked for again on the next one, without a word.
 * An editor opened while the connection is down gets it the same way.
 */
async function editorRoomMapReconnect(s) {
  const host = await s.open("rmcon", { name: uniqueName("rmc") });
  const { page } = host;
  let drop = false;
  let dropped = 0;
  let cut = () => {};
  let reopen = Promise.resolve();
  await page.routeWebSocket(/\/ws/, async (ws) => {
    await reopen;
    const server = ws.connectToServer();
    let gone = false;
    cut = () => {
      gone = true;
      void server.close();
      void ws.close({ code: 1001 });
    };
    ws.onMessage((message) => {
      if (drop && message === '{"t":"get_map"}') {
        drop = false;
        dropped++;
        cut();
      } else if (!gone) server.send(message);
    });
  });
  await createRoom(host, s.base, uniqueName("rmc"), { isPublic: false });
  await page.waitForLoadState("networkidle");
  drop = true;
  await button(page, "Change map").click();
  await button(page, "Editor").click();
  await editorReady(page);
  check(dropped === 1, "the connection never dropped while the map was asked for");
  check((await shapeCount(page)) > 0, "the room's map opened blank after the reconnect");
  check((await page.getByRole("dialog").count()) === 0, "a dropped connection left a dialog");

  await button(page, "Back").click();
  await page.locator("h1.room-title").waitFor();
  let connect;
  reopen = new Promise((resolve) => (connect = resolve));
  cut();
  await page.locator(".reconnect-banner").waitFor({ state: "visible" });
  await button(page, "Change map").click();
  await button(page, "Editor").click();
  await page.getByText("Loading the room's map…", { exact: true }).waitFor();
  connect();
  await editorReady(page);
  check((await shapeCount(page)) > 0, "the room's map opened blank after opening the editor without a connection");
  check((await page.getByRole("dialog").count()) === 0, "opening the editor without a connection left a dialog");
  return "the room's map arrives over the next connection, asked for before the drop and during it";
}

/** Version history restores the code the last save replaced as an unsaved edit, which Undo takes back. */
async function editorVersions(s) {
  const user = await signedIn(s, "vers");
  const { page } = user;
  const box = await openSoloEditor(page);
  await drawBox(page, box, 0.3, 0.3);
  await button(page, "Save").click();
  await saveNewMap(page, "Versioned");
  await drawBox(page, box, 0.6, 0.3);
  await button(page, "Save").click();
  await page.locator(".toast-info").filter({ hasText: /^Saved$/ }).waitFor();
  const menu = await openMenu(page);
  await button(menu, "Version history").click();
  const history = page.getByRole("dialog", { name: "Version history", exact: true });
  await button(history, "Restore").click();
  await toast(page, "Restored the version");
  await state(page, "Unsaved changes");
  await shapes(page, 1);
  await button(page, "Undo").click();
  await shapes(page, 2);
  await state(page, "Saved");
  return "restored the one-box version and undid it";
}

/** A save of a published map leaves the approved version up and says so; the author's rooms get the save, from the lobby's
 *  library as from the editor. */
async function editorPendingUpdate(s) {
  const user = await signedIn(s, "publisher");
  const { page } = user;
  const [first] = await builtinMaps(s.base);
  const uploaded = await user.context.request.post(`${s.base}/api/library`, { data: { name: "Live", description: "", visibility: "public", code: first.code } });
  check(uploaded.ok(), `upload: ${uploaded.status()}`);
  const { id } = await uploaded.json();
  const approved = await adminPost(s.base, `/admin/api/maps/${id}/approve`, { rev: 0 });
  check(approved.status === 204, `approve: ${approved.status} ${approved.text}`);
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Mine", exact: true }).click();
  await page.locator("ul[aria-label=maps] li").filter({ hasText: "Live" }).locator(".map-card").click();
  await button(page.getByRole("dialog", { name: "Live", exact: true }), "Open in editor").click();
  const box = await editorReady(page);
  // Renamed too, so a room's map name tells which version it plays.
  await page.getByLabel("Editor map name").fill("Live two");
  await drawBox(page, box, 0.3, 0.2);
  await page.keyboard.press("Control+s");
  await toast(page, "Saved. Live version stays up until the update is approved.");
  const seen = await (await fetch(`${s.base}/api/library/${id}`)).json();
  check(seen.name === "Live" && seen.code === first.code && seen.update === undefined, `others see ${seen.name}, update ${seen.update}`);
  const menu = await openMenu(page);
  await menu.getByText("Update awaiting approval. Live version stays up", { exact: false }).waitFor();
  await button(menu, "Close").click();

  // In a room, a map with a save waiting goes as its code: by id the room would load the live version.
  const roomMap = (name) => page.locator(".room-map-name").filter({ hasText: new RegExp(`^${name}$`) }).waitFor();
  await createRoom(user, s.base, uniqueName("pend"), { isPublic: false });
  await button(page, "Change map").click();
  await button(page, "Library").click();
  const picker = page.getByRole("dialog", { name: "Pick a map" });
  await picker.getByRole("tab", { name: "Mine", exact: true }).click();
  await picker.locator(".map-card").filter({ hasText: "Live two" }).click();
  await roomMap("Live two");
  const refused = await adminPost(s.base, `/admin/api/maps/${id}/reject`, { rev: 2, reason: "Blocks the goal" });
  check(refused.status === 204, `reject: ${refused.status} ${refused.text}`);
  await button(page, "Change map").click();
  await button(page, "Library").click();
  await picker.getByRole("tab", { name: "Mine", exact: true }).click();
  await picker.locator(".map-card").filter({ hasText: "Live" }).filter({ hasText: "Update refused: Blocks the goal" }).click();
  await roomMap("Live");

  await button(page, "Change map").click();
  await button(page, "Editor").click();
  await editorReady(page);
  await openOwn(page, "Live");
  const replace = page.getByRole("alertdialog", { name: "Replace the current map?", exact: true });
  if (await replace.waitFor({ timeout: 1500 }).then(() => true, () => false)) await button(replace, "Replace map").click();
  await page.locator(".editor-menu").waitFor({ state: "hidden" });
  await button(page, "Use in room").click();
  await page.locator("h1.room-title").waitFor();
  await roomMap("Live");
  return "others keep the approved version; the author's room plays the save until it is refused";
}

/** Importing from Hitbox.io credits the author in the description, starts private, and accepts a multi-line edit of it. */
async function editorImport(s) {
  const user = await signedIn(s, "importer");
  const { page } = user;
  const [first] = await builtinMaps(s.base);
  const found = { id: 42, name: "Sky Fort", author: "Ana", description: "", upvotes: 3, downvotes: 0, published: "2020-01-01", code: first.code };
  await user.context.route("**/api/hitbox/maps?*", (route) => route.fulfill({ json: { maps: [found], more: false, next_offset: null } }));
  await openSoloEditor(page);
  const menu = await openMenu(page);
  await button(menu, "Import from Hitbox.io").click();
  const picker = page.getByRole("dialog", { name: "Pick a map", exact: true });
  await picker.locator(".map-card").first().click();
  await toast(page, "Opened Sky Fort");
  await button(page, "Save").click();
  const dialog = page.getByRole("dialog", { name: "Save to library", exact: true });
  await dialog.getByRole("radio", { name: "Private", exact: true, checked: true }).waitFor();
  const description = dialog.getByLabel("Description", { exact: true });
  check((await description.inputValue()) === 'Original map "Sky Fort" by Ana on Hitbox.io', `description: ${await description.inputValue()}`);
  await description.fill('Original map "Sky Fort" by Ana on Hitbox.io\nWider floor.');
  await button(dialog, "Save").click();
  await toast(page, "Saved to your library");
  const [saved] = await (await user.context.request.get(`${s.base}/api/library/mine`)).json();
  check(saved.visibility === "private" && saved.description === 'Original map "Sky Fort" by Ana on Hitbox.io Wider floor.', JSON.stringify(saved));
  return "import credits the author, private by default";
}

/** Your own maps: search, open in the editor, rename, replace the code, and delete several at once. */
async function libraryCleanUp(s) {
  const user = await signedIn(s, "tidy");
  const { page } = user;
  const [first, second] = await builtinMaps(s.base);
  for (const name of ["Floor one", "Floor two", "Tower"]) {
    const res = await user.context.request.post(`${s.base}/api/library`, { data: { name, description: "", visibility: "private", code: first.code } });
    check(res.ok(), `upload ${name}: ${res.status()}`);
  }
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Mine", exact: true }).click();
  const cards = page.locator("ul[aria-label=maps] li");
  await cards.nth(2).waitFor();
  const search = page.getByRole("searchbox", { name: "Search maps", exact: true });
  await search.fill("floor");
  await cards.filter({ hasText: "Tower" }).waitFor({ state: "detached" });
  check((await cards.count()) === 2, `searching "floor" shows ${await cards.count()} maps`);
  await button(page, "Select").click();
  await button(page, "Select all").click();
  await button(page, "Delete 2 maps").click();
  await button(page.getByRole("alertdialog"), "Delete").click();
  await toast(page, "2 maps deleted.");
  check(JSON.stringify(await mine(user, s.base)) === '["Tower"]', `after deleting: ${await mine(user, s.base)}`);
  await search.fill("");

  await cards.filter({ hasText: "Tower" }).locator(".map-card").click();
  const detail = page.getByRole("dialog", { name: "Tower", exact: true });
  await detail.locator("summary").click();
  await detail.getByLabel("Name", { exact: true }).fill("Keep");
  await detail.getByLabel("map code", { exact: true }).fill(second.code);
  await detail.locator(".map-preview").waitFor(); // it moves the button when it comes
  await button(detail, "Save changes").click();
  await toast(page, "Map saved.");
  const renamed = page.getByRole("dialog", { name: "Keep", exact: true });
  await renamed.waitFor();
  await button(renamed, "Open in editor").click();
  await editorReady(page);
  await state(page, "Saved");
  check((await page.getByLabel("Editor map name").inputValue()) === "Keep", "the editor title is not the map's name");
  return "search, delete two, rename and replace, open in editor linked";
}

/** On a phone the canvas keeps most of the screen, the edit controls fit one row and paint sits behind a button. */
async function editorPhoneLayout(s) {
  const user = await signedIn(s, "phone", uniqueName("ph"), { phone: true });
  const { page } = user;
  await gotoApp(page, s.base);
  await navTo(page, "Map editor");
  await editorReady(page);
  const results = [];
  for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    const canvas = await waitStable(page.locator("canvas.editor-canvas"));
    results.push(`${viewport.width}x${viewport.height} canvas ${Math.round((100 * canvas.height) / viewport.height)}%`);
    if (viewport.width > viewport.height) check(canvas.height >= viewport.height * 0.6, `landscape canvas is ${canvas.height}px of ${viewport.height}`);
    const edit = await waitStable(page.locator(".editor-edit"));
    check(edit.x >= 0 && edit.x + edit.width <= viewport.width && edit.height < 70, `edit row does not fit one row: ${JSON.stringify(edit)}`);
    for (const name of ["Zoom in", "Zoom out", "Delete"]) {
      const b = await button(page, name).boundingBox();
      check(b && b.x >= 0 && b.x + b.width <= viewport.width && b.y + b.height <= viewport.height, `${name} is off screen at ${viewport.width}x${viewport.height}`);
    }
    await button(page, "Paint").click();
    for (const label of ["Fill colour", "Outline colour", "Outline width"]) {
      const b = await page.getByLabel(label, { exact: true }).boundingBox();
      check(b && b.x >= 0 && b.x + b.width <= viewport.width && b.y >= 0, `${label} is off screen`);
    }
    await button(page, "Paint").click();
  }
  return results.join(", ");
}

/** A map code as the server writes one (neobox_sim::map::encode_code). */
const encodeCode = (json) =>
  deflateSync(JSON.stringify(json)).toString("base64").replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");

/** A checkpoint and the finish under the spawn: falling passes both, which sets a fastest time. */
const RACE = encodeCode({
  b: [
    { 1: 0, 2: 15, 3: 13, 31: 1, s: [{ p: [-3, -0.25, 3, -0.25, 3, 0.25, -3, 0.25] }] },
    { 1: 1, 2: 15, 3: 19, 31: 2, s: [{ p: [-3, -0.25, 3, -0.25, 3, 0.25, -3, 0.25] }] },
  ],
  j: [],
  s: [{ 1: 15, 2: 10 }],
  p: [],
  tu: [],
  tc: [],
  gp: [],
  c: [],
  set: { 3: 40, 15: 40, 16: 25 },
});

async function upload(h, base, name, visibility, code, description = "") {
  const res = await h.context.request.post(`${base}/api/library`, { data: { name, description, visibility, code } });
  check(res.ok(), `upload ${name}: ${res.status()} ${await res.text()}`);
  return res.json();
}

async function approve(base, id, rev = 0) {
  const approved = await adminPost(base, `/admin/api/maps/${id}/approve`, { rev });
  check(approved.status === 204, `approve: ${approved.status} ${approved.text}`);
}

async function getJson(request, url) {
  const res = await request.get(url);
  check(res.ok(), `GET ${url}: ${res.status()}`);
  return res.json();
}

const myMap = async (h, base, name) => (await getJson(h.context.request, `${base}/api/library/mine`)).find((m) => m.name === name);

/** The same account on a second device: its own browser context, storage and address. */
async function secondDevice(s, name) {
  const h = await s.open("second-device");
  const res = await h.context.request.post(`${s.base}/api/account/login`, {
    data: { name, password: PASSWORD },
    headers: { "X-Forwarded-For": h.ip },
  });
  check(res.ok(), `login: ${res.status()}`);
  await gotoApp(h.page, s.base);
  await menuName(h.page).waitFor();
  return h;
}

/** Opens one of the player's own maps from the library screen. */
async function openFromLibrary(page, name) {
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Mine", exact: true }).click();
  await page.locator("ul[aria-label=maps] li").filter({ hasText: name }).locator(".map-card").click();
  await button(page.getByRole("dialog", { name, exact: true }), "Open in editor").click();
  return editorReady(page);
}

async function saveOverOwn(page) {
  await page.keyboard.press("Control+s");
  await state(page, "Saved");
}

/** "Replace it" keeps the replaced map's description and visibility, so a public map stays public with its times. */
async function editorReplaceKeeps(s) {
  const user = await signedIn(s, "replacer");
  const { page } = user;
  const floor = await upload(user, s.base, "Floor", "public", RACE, "Nice floor");
  await approve(s.base, floor.id);
  await createRoom(user, s.base, uniqueName("rep"), { isPublic: false });
  await button(page, "Change map").click();
  await button(page, "Library").click();
  const picker = page.getByRole("dialog", { name: "Pick a map" });
  await picker.getByRole("tab", { name: "Mine", exact: true }).click();
  await picker.locator(".map-card").filter({ hasText: "Floor" }).click();
  await page.locator(".room-map-name").filter({ hasText: "Floor" }).waitFor();
  const chat = page.getByLabel("Chat message", { exact: true });
  await chat.fill("/set recordMode true");
  await chat.press("Enter");
  await startMatch(user);
  const records = () => getJson(user.context.request, `${s.base}/api/library/${floor.id}/records`);
  for (const deadline = Date.now() + 30_000; (await records()).length === 0; await sleep(200)) {
    check(Date.now() < deadline, "playing the race set no fastest time");
  }

  // Saved last and private: what the dialog used to put on the map it replaced.
  await upload(user, s.base, "Sketch", "private", RACE);
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  let box = await openSoloEditor(page);
  await drawBox(page, box, 0.3, 0.3);
  await page.keyboard.press("Control+s");
  const dialog = page.getByRole("dialog", { name: "Save to library", exact: true });
  await dialog.getByRole("radio", { name: "Private", exact: true, checked: true }).waitFor();
  await dialog.getByLabel("Map name", { exact: true }).fill("Floor");
  await dialog.getByRole("radio", { name: "Public", exact: true, checked: true }).waitFor();
  check((await dialog.getByLabel("Description", { exact: true }).inputValue()) === "Nice floor", "the dialog does not show Floor's description");
  await button(dialog, "Replace it").click();
  await toast(page, "Saved to your library");

  const own = await myMap(user, s.base, "Floor");
  check(
    own.visibility === "public" && own.status === "approved" && own.update === "pending" && own.description === "Nice floor",
    `Floor after replacing: ${JSON.stringify(own)}`,
  );
  const listed = await (await fetch(`${s.base}/api/library`)).json();
  check(listed.some((m) => m.id === floor.id), "Floor left the public library");
  check((await records()).length === 1, "Floor lost its fastest time");

  // The other way round: a private map replaced after a public one was saved stays private. A pasted tab is no error.
  let menu = await openMenu(page);
  await button(menu, "New map").click();
  box = await editorReady(page);
  await shapes(page, 0);
  await drawBox(page, box, 0.5, 0.4);
  await page.keyboard.press("Control+s");
  await dialog.getByLabel("Map name", { exact: true }).fill("Sketch");
  await dialog.getByRole("radio", { name: "Private", exact: true, checked: true }).waitFor();
  await dialog.getByLabel("Description", { exact: true }).fill("Two\tcolumns\n\tof text");
  await button(dialog, "Replace it").click();
  // the toast of the save before can still be up; the dialog closes once this one is done
  await dialog.waitFor({ state: "hidden" });
  const sketch = await myMap(user, s.base, "Sketch");
  check(sketch.visibility === "private" && sketch.description === "Two columns of text", `Sketch after replacing: ${JSON.stringify(sketch)}`);
  return "a public map replaced from a new draft stays public with its time; a private one stays private";
}

/** A map saved on another device is never overwritten unseen, and a clean draft catches up with it. */
async function editorTwoDevices(s) {
  const first = await signedIn(s, "twodev");
  const second = await secondDevice(s, first.userName);
  const a = first.page;
  const b = second.page;
  const aBox = await openSoloEditor(a);
  await drawBox(a, aBox, 0.15, 0.2);
  await a.keyboard.press("Control+s");
  await saveNewMap(a, "Arena");
  const { id } = await myMap(first, s.base, "Arena");
  const code = async () => (await getJson(first.context.request, `${s.base}/api/library/${id}`)).code;
  const bBox = await openFromLibrary(b, "Arena");
  await drawBox(b, bBox, 0.15, 0.6);
  await saveOverOwn(b);
  const fromB = await code();

  // A's draft is now stale and changed: Save asks, and writes nothing until told.
  await drawBox(a, aBox, 0.4, 0.2);
  await drawBox(a, aBox, 0.6, 0.2);
  await a.keyboard.press("Control+s");
  const conflict = (page) => page.getByRole("dialog", { name: "This map has a newer save", exact: true });
  await conflict(a).waitFor();
  check((await code()) === fromB, "the stale draft wrote over the newer save");
  await button(conflict(a), "Cancel").click();
  await state(a, "Unsaved changes");
  await a.keyboard.press("Control+s");
  await button(conflict(a), "Save over it").click();
  await state(a, "Saved");
  const fromA = await code();
  check(fromA !== fromB, "Save over it did not save");
  const versions = await getJson(first.context.request, `${s.base}/api/library/${id}/versions`);
  check(versions.length === 2, `the save that was written over is not in Version history: ${versions.length}`);

  // B's draft is stale but clean: opening the editor loads the newer save.
  await b.reload();
  await menuName(b).waitFor();
  await openSoloEditor(b);
  await toast(b, "Opened the newer save of Arena");
  await shapes(b, 3);
  await state(b, "Saved");

  // Saved elsewhere while B was editing: B opens the newer one and keeps its own work under Recent work.
  await drawBox(b, bBox, 0.3, 0.6);
  await drawBox(a, aBox, 0.6, 0.6);
  await drawBox(a, aBox, 0.75, 0.6);
  await saveOverOwn(a);
  await b.keyboard.press("Control+s");
  await button(conflict(b), "Open the newer one").click();
  await shapes(b, 5);
  await state(b, "Saved");
  const menu = await openMenu(b);
  await menu.locator(".editor-recent-item").filter({ hasText: "unsaved changes" }).first().waitFor();
  await button(menu, "Close").click();

  // Map details shows the library's description and visibility, and saves only what was changed there.
  const patched = await second.context.request.patch(`${s.base}/api/library/${id}`, { data: { visibility: "unlisted", description: "From afar" } });
  check(patched.ok(), `patch: ${patched.status()}`);
  await button(await openMenu(a), "Map details").click();
  const details = a.getByRole("dialog", { name: "Map details", exact: true });
  await details.getByRole("radio", { name: "Unlisted", exact: true, checked: true }).waitFor();
  check((await details.getByLabel("Description", { exact: true }).inputValue()) === "From afar", "Map details shows an old description");
  await details.getByLabel("Map name", { exact: true }).fill("Arena two");
  await button(details, "Save details").click();
  // the toast of the save before can still be up; the dialog closes once this one is done
  await details.waitFor({ state: "hidden" });
  const now = await myMap(first, s.base, "Arena two");
  check(now.visibility === "unlisted" && now.description === "From afar", `after Map details: ${JSON.stringify(now)}`);
  await state(a, "Saved");
  // Details moved the revision on: the next Save is no conflict.
  await drawBox(a, aBox, 0.45, 0.6);
  await saveOverOwn(a);
  // The server logs no error for a refused save; the browser does.
  for (const h of [first, second]) h.problems = h.problems.filter((p) => !/status of 409/.test(p));
  return "conflict offers the newer save or saving over it; a clean draft catches up; details keep what was set elsewhere";
}

/** The editor drafts on this device, as the number of bodies in each, smallest first. */
const draftSizes = (page) =>
  page.evaluate(async () => {
    const done = (request) =>
      new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const db = await done(indexedDB.open("neobox.editor.drafts"));
    const all = await done(db.transaction("drafts").objectStore("drafts").getAll());
    db.close();
    return all.map((d) => d.doc.b.length).sort();
  });

/** Two tabs of the editor keep two drafts, and each comes back to its own work with its Undo. */
async function editorTwoTabs(s) {
  const user = await signedIn(s, "tabs");
  const one = user.page;
  const oneBox = await openSoloEditor(one);
  await drawBox(one, oneBox, 0.2, 0.3);
  await draftWhere(one, (d) => d.doc.b.length === 1, "with the first box");

  const two = await user.context.newPage();
  two.on("pageerror", (err) => user.problems.push(`second tab: page error: ${err.message}`));
  await gotoApp(two, s.base);
  await menuName(two).waitFor();
  const twoBox = await openSoloEditor(two);
  await toast(two, "This map is open in another tab.");
  await shapes(two, 1);
  await drawBox(one, oneBox, 0.4, 0.3);
  await drawBox(two, twoBox, 0.4, 0.6);
  await drawBox(two, twoBox, 0.6, 0.6);
  for (const deadline = Date.now() + 10_000; String(await draftSizes(one)) !== "2,3"; await sleep(100)) {
    check(Date.now() < deadline, `the tabs did not keep a draft each: ${await draftSizes(one)}`);
  }

  // The other tab wrote last; each still comes back to its own map, and Undo goes on.
  await button(one, "Back").click();
  await openSoloEditor(one);
  await shapes(one, 2);
  await button(one, "Undo").click();
  await shapes(one, 1);
  await button(one, "Redo").click();
  await shapes(one, 2);
  await button(two, "Back").click();
  await openSoloEditor(two);
  await shapes(two, 3);
  await two.close();
  return "two drafts, one per tab; each tab returns to its own with its Undo";
}

/** Undo and Redo go on after leaving the editor, to the room or the menu, and undoing to the save reads as saved. */
async function editorKeepsUndo(s) {
  const user = await signedIn(s, "undo");
  const { page } = user;
  let box = await openSoloEditor(page);
  await drawBox(page, box, 0.2, 0.3);
  await page.keyboard.press("Control+s");
  await saveNewMap(page, "Kept");
  await drawBox(page, box, 0.5, 0.3);
  await button(page, "Back").click();
  await menuName(page).waitFor();
  await openSoloEditor(page);
  await state(page, "Unsaved changes");
  await button(page, "Undo").click();
  await shapes(page, 1);
  await state(page, "Saved");
  await button(page, "Back").click();

  await createRoom(user, s.base, uniqueName("und"), { isPublic: false });
  const editRoomMap = async () => {
    await button(page, "Change map").click();
    await button(page, "Editor").click();
    return editorReady(page);
  };
  const useInRoom = async () => {
    await button(page, "Use in room").click();
    await page.locator("h1.room-title").waitFor();
  };
  box = await editRoomMap();
  await drawBox(page, box, 0.2, 0.2);
  await drawBox(page, box, 0.5, 0.2);
  const drawn = await shapeCount(page);
  await useInRoom();
  await editRoomMap();
  await shapes(page, drawn);
  await button(page, "Undo").click();
  await shapes(page, drawn - 1);
  await useInRoom();
  await editRoomMap();
  await shapes(page, drawn - 1);
  await button(page, "Redo").click();
  await shapes(page, drawn);
  return "Undo and Redo work after a trip to the menu and to the room";
}

/** A Hitbox.io map that reaches the editor or Upload as a bare code keeps its author's credit and starts private. */
async function editorHitboxCredit(s) {
  const user = await signedIn(s, "credit", uniqueName("cr"), { clipboard: true });
  const { page } = user;
  const [first] = await builtinMaps(s.base);
  const found = { id: 42, name: "Sky Fort", author: "Ana", description: "", upvotes: 3, downvotes: 0, published: "2020-01-01", code: first.code };
  await user.context.route("**/api/hitbox/maps?*", (route) => route.fulfill({ json: { maps: [found], more: false, next_offset: null } }));
  // The newest of the player's own maps is public: its visibility must not carry over.
  await upload(user, s.base, "Shown", "public", RACE);
  const credit = 'Original map "Sky Fort" by Ana on Hitbox.io';

  await createRoom(user, s.base, uniqueName("crd"), { isPublic: false });
  await button(page, "Change map").click();
  await button(page, "Hitbox.io").click();
  await page.getByRole("dialog", { name: "Pick a map", exact: true }).locator(".map-card").first().click();
  await page.locator(".room-map-name").filter({ hasText: "Sky Fort" }).waitFor();
  await button(page, "Change map").click();
  await button(page, "Editor").click();
  await editorReady(page);
  await page.keyboard.press("Control+s");
  const dialog = page.getByRole("dialog", { name: "Save to library", exact: true });
  await dialog.getByRole("radio", { name: "Private", exact: true, checked: true }).waitFor();
  check((await dialog.getByLabel("Description", { exact: true }).inputValue()) === credit, "the room's map lost its credit");
  await button(dialog, "Save").click();
  await toast(page, "Saved to your library");

  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Hitbox.io", exact: true }).click();
  await page.locator("ul[aria-label=maps] li .map-card").first().click();
  const detail = page.getByRole("dialog", { name: "Sky Fort", exact: true });
  await button(detail, "Copy code").click();
  await toast(page, "Code copied.");
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "detached" });
  await page.getByRole("tab", { name: "Mine", exact: true }).click();
  await button(page, "Upload a map").click();
  const form = page.getByRole("dialog", { name: "Upload a map", exact: true });
  await form.getByPlaceholder("Map name", { exact: true }).fill("Copied fort");
  await form.getByLabel("map code", { exact: true }).fill(await page.evaluate(() => navigator.clipboard.readText()));
  await form.getByRole("radio", { name: "Private", exact: true, checked: true }).waitFor();
  await pressUpload(page);
  await toast(page, "Map uploaded.");
  const copied = await myMap(user, s.base, "Copied fort");
  check(copied.visibility === "private" && copied.description === credit, `copied code: ${JSON.stringify(copied)}`);

  // A visitor who has not been on a server screen yet gets a room from the Hitbox.io tab all the same.
  const guest = await s.open("guest");
  await guest.context.route("**/api/hitbox/maps?*", (route) => route.fulfill({ json: { maps: [found], more: false, next_offset: null } }));
  await gotoApp(guest.page, s.base);
  await menuName(guest.page).waitFor();
  await navTo(guest.page, "Library");
  await guest.page.getByRole("tab", { name: "Hitbox.io", exact: true }).click();
  await guest.page.locator("ul[aria-label=maps] li .map-card").first().click();
  await button(guest.page.getByRole("dialog", { name: "Sky Fort", exact: true }), "Play in a new room").click();
  await guest.page.locator(".room-map-name").filter({ hasText: "Sky Fort" }).waitFor();

  // A map deleted elsewhere: Map details unlinks it instead of opening over nothing.
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  await openFromLibrary(page, "Copied fort");
  const gone = await user.context.request.delete(`${s.base}/api/library/${copied.id}`);
  check(gone.ok(), `delete: ${gone.status()}`);
  await button(await openMenu(page), "Map details").click();
  await toast(page, "That map is not in your library any more.");
  await state(page, "Not in your library");
  // The 404 is logged by the browser.
  user.problems = user.problems.filter((p) => !/status of 404/.test(p));
  return "a room's Hitbox.io map and a copied code keep the author's credit and start private; a guest gets a room from the tab";
}

/** A map whose update was refused goes to a room by its id, so its votes and records go on there. */
async function libraryRefusedById(s) {
  const user = await signedIn(s, "refused");
  const { page } = user;
  const [first, second] = await builtinMaps(s.base);
  const { id } = await upload(user, s.base, "Live", "public", first.code);
  await approve(s.base, id);
  const patched = await user.context.request.patch(`${s.base}/api/library/${id}`, { data: { code: second.code } });
  check(patched.ok(), `patch: ${patched.status()}`);
  const refused = await adminPost(s.base, `/admin/api/maps/${id}/reject`, { rev: (await patched.json()).rev, reason: "Blocks the goal" });
  check(refused.status === 204, `reject: ${refused.status} ${refused.text}`);
  const sent = [];
  page.on("websocket", (ws) => ws.on("framesent", (frame) => sent.push(String(frame.payload))));
  await page.reload();
  await menuName(page).waitFor();
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Mine", exact: true }).click();
  await page.locator("ul[aria-label=maps] li").filter({ hasText: "Live" }).locator(".map-card").click();
  await button(page.getByRole("dialog", { name: "Live", exact: true }), "Play in a new room").click();
  await page.locator(".room-map-name").filter({ hasText: /^Live$/ }).waitFor();
  const maps = sent.filter((m) => /"set_(library_)?map"/.test(m));
  check(JSON.stringify(maps) === JSON.stringify([JSON.stringify({ t: "set_library_map", id })]), `sent to the room: ${maps}`);
  return "a refused update leaves the map playing by id";
}

/** On a separate game server a kick leaves the editor open: the home server's welcome does not move the player. */
async function editorGameServerKick(s) {
  const host = await s.open("nyhost", { name: uniqueName("nyh"), ip: ipIn("203.0.113") });
  const { page } = host;
  let welcomes = 0;
  page.on("websocket", (ws) => ws.on("framereceived", (frame) => void (String(frame.payload).includes('"t":"welcome"') && welcomes++)));
  const code = await createRoom(host, s.base, uniqueName("nyk"), { isPublic: false });
  await button(page, "Change map").click();
  await button(page, "Editor").click();
  const box = await editorReady(page);
  await drawBox(page, box, 0.4, 0.2);
  const count = await shapeCount(page);
  const before = welcomes;
  // The main server's admin lists the game node's rooms and passes commands on.
  const room = await adminRoom(s.base, code);
  check(room.region === "New York", `the room is not on the game server: ${room.region}`);
  const kicked = await adminPost(s.base, `/admin/api/rooms/${code}`, { action: "kick", player: room.players[0].id, ban: false });
  check(kicked.status < 300, `admin kick: ${kicked.status} ${kicked.text}`);
  await toast(page, "You were kicked from the room.");
  for (const deadline = Date.now() + 10_000; welcomes === before; await sleep(50)) check(Date.now() < deadline, "the home server did not welcome us back");
  await button(page, "Use in room").waitFor({ state: "hidden" });
  await sleep(500);
  check((await page.locator("canvas.editor-canvas").count()) === 1, "the kick on a game server closed the editor");
  check((await shapeCount(page)) === count, "the drawn box is gone");
  return "kicked from a room on a game server, still in the editor with the work";
}

/** The editor is a script of its own that comes after the start: opened sooner it says it is loading, and a failure offers Reload. */
async function editorBundleLate(s) {
  const h = await s.open("late", { name: uniqueName("late") });
  const { page } = h;
  // the page names its own scripts; any other one is the editor's
  const own = await (await fetch(s.base)).text();
  const editorScript = (url) => /^\/chunk-.*\.js$/.test(url.pathname) && !own.includes(url.pathname);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route(editorScript, async (route) => {
    await held;
    await route.abort();
  });
  // WebKit's load event waits for the held script
  await page.goto(s.base, { waitUntil: "commit" });
  await navTo(page, "Map editor");
  await page.getByText("Loading the map editor…", { exact: true }).waitFor();
  release();
  await page.getByRole("heading", { name: "The map editor did not load" }).waitFor();
  await page.unroute(editorScript);

  let deliver;
  const slow = new Promise((resolve) => (deliver = resolve));
  await page.route(editorScript, async (route) => {
    await slow;
    await route.continue();
  });
  await button(page, "Reload").click();
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  await page.getByText("Loading the map editor…", { exact: true }).waitFor();
  deliver();
  await editorReady(page);
  h.problems = h.problems.filter((p) => !/ERR_FAILED/.test(p));
  return "loading, then the editor; a script that fails offers Reload, which gets it";
}

export const editorScenarios = [
  { name: "editor bundle late", run: editorBundleLate },
  { name: "editor guest save", run: editorGuestSave },
  { name: "editor device to library", run: editorDeviceToLibrary },
  { name: "editor guest save refused", run: editorGuestSaveRefused },
  { name: "editor room map refused", run: editorRoomMapRefused },
  { name: "editor room map reconnect", run: editorRoomMapReconnect },
  { name: "editor replace keeps", run: editorReplaceKeeps },
  { name: "editor two devices", run: editorTwoDevices },
  { name: "editor two tabs", run: editorTwoTabs },
  { name: "editor keeps undo", run: editorKeepsUndo },
  { name: "editor hitbox credit", run: editorHitboxCredit },
  { name: "library refused update by id", run: libraryRefusedById },
  { name: "editor game server kick", run: editorGameServerKick, topology: regionServers },
  { name: "editor save flow", run: editorSaveFlow },
  { name: "editor save at once", run: editorSaveAtOnce },
  { name: "editor room save", run: editorRoomSave },
  { name: "editor room lost", run: editorRoomLost },
  { name: "editor versions", run: editorVersions },
  { name: "editor pending update", run: editorPendingUpdate },
  { name: "editor hitbox import", run: editorImport },
  { name: "library clean up", run: libraryCleanUp },
  { name: "editor phone layout", run: editorPhoneLayout },
];
