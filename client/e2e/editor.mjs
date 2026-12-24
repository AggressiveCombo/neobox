// Scenarios for keeping maps: Save and the library link, the room editor, drafts, version history, Hitbox.io imports,
// cleaning up the library and the editor on phones.

import {
  adminPost,
  adminRoom,
  builtinMaps,
  button,
  createRoom,
  draftWhere,
  gotoApp,
  menuName,
  navTo,
  signedIn,
  startServer,
  uniqueName,
  waitStable,
} from "./lib.mjs";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

const toast = (page, text) => page.locator(".toast").filter({ hasText: text }).first().waitFor();

/** The editor with its map loaded; returns the canvas box. */
async function editorReady(page) {
  const canvas = page.locator("canvas.editor-canvas");
  await canvas.waitFor({ state: "visible" });
  await page.locator(".editor-loading").waitFor({ state: "hidden" });
  return waitStable(canvas);
}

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
  await button(dialog, "Upload").click();
  await toast(page, "Saved to your library");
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
  await button(copy, "Upload").click();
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
  // The sockets the restart closed are expected.
  user.problems = user.problems.filter((p) => !/WebSocket|wss?:\/\/|ERR_CONNECTION_REFUSED/.test(p));
  return "kick and restart keep the editor and its work";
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
  await button(dialog, "Upload").click();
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

export const editorScenarios = [
  { name: "editor save flow", run: editorSaveFlow },
  { name: "editor room save", run: editorRoomSave },
  { name: "editor room lost", run: editorRoomLost },
  { name: "editor versions", run: editorVersions },
  { name: "editor pending update", run: editorPendingUpdate },
  { name: "editor hitbox import", run: editorImport },
  { name: "library clean up", run: libraryCleanUp },
  { name: "editor phone layout", run: editorPhoneLayout },
];
