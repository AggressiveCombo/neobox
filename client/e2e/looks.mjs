// Player looks: what a player picks in the Look dialog, what others see of it (and what the server withholds), and the
// drawing pad.

import { Database } from "bun:sqlite";
import { player } from "./inv-server.mjs";
import {
  button,
  createRoom,
  expectNoOverflow,
  gotoApp,
  ipIn,
  joinByInvite,
  menuName,
  PASSWORD,
  signUp,
  sleep,
  startMatch,
  uniqueName,
} from "./lib.mjs";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/** 100 x (level - 1)^2 xp: level 10. */
const LEVEL_10_XP = 8100;
/** Colours no theme or map uses, so their pixels in the arena can only be a block's. */
const MAIN = "#00ff00";
const SECOND = "#ff00ff";

const lookDialog = (page) => page.getByRole("dialog", { name: "Your look" });
const lookTab = (page, name) => lookDialog(page).getByRole("tab", { name, exact: true });
const lookChoice = (page, name) => lookDialog(page).getByRole("radio", { name, exact: true });

/** A signed-in player at level 10, on the menu. The xp is set before the page connects. */
async function level10(s, label) {
  const h = await s.open(label);
  const name = uniqueName(label);
  await signUp(h, s.base, name);
  const db = new Database(s.env.db);
  db.run("PRAGMA busy_timeout = 5000");
  db.run("UPDATE accounts SET xp = ? WHERE name = ?", [LEVEL_10_XP, name]);
  db.close();
  await gotoApp(h.page, s.base);
  await menuName(h.page).waitFor();
  return { h, name };
}

/** Waits until the player's public profile has the look `ok` accepts (preferences are saved after a short delay). */
async function profileLook(base, name, ok) {
  for (const end = Date.now() + 8000; ; await sleep(100)) {
    const { look } = await (await fetch(`${base}/api/players/${name}`)).json();
    if (ok(look)) return;
    if (Date.now() > end) throw new Error(`profile of ${name} has ${JSON.stringify(look)}`);
  }
}

/** A roster row or profile head with the banner, the title and the second colour in the block. */
async function expectLook(page, scope, where) {
  await scope.and(page.locator('[data-banner="candy"]')).waitFor().catch(() => {
    throw new Error(`${where}: no Candy banner`);
  });
  await scope.locator(".player-title").filter({ hasText: "Grappler" }).waitFor();
  await scope.locator(`.avatar path[fill="${SECOND}"]`).waitFor({ state: "attached" });
}

/** Pixels of the second colour on the match canvas. */
async function secondColourPixels(page) {
  const png = await page.locator("#gl-host canvas").screenshot();
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    // Not an OffscreenCanvas: Playwright's WebKit on Windows has none.
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const data = ctx.getImageData(0, 0, image.width, image.height).data;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] > 220 && data[i + 1] < 40 && data[i + 2] > 220) n++;
    return n;
  }, png.toString("base64"));
}

/** A picks colours, pattern, title and banner; B sees them in the roster, the profile and the match. A level 1
 *  account that sends a title, banner and drawing over a raw socket shows none of them. */
async function shownToOthers(s) {
  const { h: a, name } = await level10(s, "alice");
  const roomName = uniqueName("room");
  const code = await createRoom(a, s.base, roomName, { isPublic: true });
  await button(a.page, "Your look").click();
  await lookDialog(a.page).getByLabel("Custom main colour", { exact: true }).fill(MAIN);
  await lookDialog(a.page).getByLabel("Custom second colour", { exact: true }).fill(SECOND);
  for (const [tab, choice] of [["Pattern", "Checker"], ["Title", "Grappler"], ["Banner", "Candy"]]) {
    await lookTab(a.page, tab).click();
    await lookChoice(a.page, choice).click();
  }
  await button(lookDialog(a.page), "Save look").click();
  await profileLook(s.base, name, (look) => look.title === "grappler" && look.banner === "candy");

  const b = await s.open("bob", { name: uniqueName("bob") });
  await joinByInvite(b, s.base, code, roomName);
  const row = b.page.locator("li.room-player").filter({ hasText: name });
  await expectLook(b.page, row, "roster");
  await row.locator(".room-profile-link").click();
  await expectLook(b.page, b.page.locator(".profile-head"), "profile");
  await b.page.keyboard.press("Escape");
  await b.page.locator(".profile-head").waitFor({ state: "detached" });

  const rawName = uniqueName("raw");
  const ip = ipIn("198.51.100");
  const registered = await fetch(`${s.base}/api/account/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Forwarded-For": ip },
    body: JSON.stringify({ name: rawName, password: PASSWORD }),
  });
  check(registered.ok, `register ${rawName}: HTTP ${registered.status}`);
  const raw = await player(s.base, rawName, { ip, cookie: registered.headers.get("set-cookie").split(";")[0] });
  raw.send({
    t: "set_look",
    look: { color2: 0xff00ff, pattern: "custom", cells: "0123456789abcdef".repeat(2), title: "legend", banner: "galaxy" },
  });
  await raw.joinRoom(code);
  const rawRow = b.page.locator("li.room-player").filter({ hasText: rawName });
  await rawRow.waitFor();
  check((await rawRow.getAttribute("data-banner")) === null, "a level 1 player shows a level 50 banner");
  check((await rawRow.locator(".player-title").count()) === 0, "a level 1 player shows a level 40 title");
  check((await rawRow.locator(".avatar.is-patterned").count()) === 0, "a level 1 player shows a drawing");
  raw.send({ t: "leave_room" });
  await rawRow.waitFor({ state: "detached" });
  raw.shut();

  await startMatch(a, [b]);
  let pixels = 0;
  for (const end = Date.now() + 10_000; pixels < 80; await sleep(200)) {
    pixels = await secondColourPixels(b.page);
    if (Date.now() > end) throw new Error(`the match shows ${pixels} pixels of the second colour`);
  }
  return `roster, profile and match show the look (${pixels} px); level 1 raw socket shows none`;
}

/** Every part of the dialog fits a phone, upright and on its side; a guest sees what needs an account. */
async function dialogOnPhone(s) {
  const h = await s.open("phone", { phone: true });
  const { page } = h;
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  const open = () => page.getByRole("button", { name: "Your look", exact: true }).tap();
  const fits = async (where) => {
    await expectNoOverflow(page, where);
    const outside = await lookDialog(page).evaluate((d) =>
      [...d.querySelectorAll("button, input")]
        .filter((el) => el.checkVisibility())
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.left < 0 || r.right > innerWidth + 0.5;
        })
        .map((el) => el.getAttribute("aria-label") ?? el.textContent),
    );
    check(outside.length === 0, `${where}: off screen sideways: ${outside.join(", ")}`);
    const save = await button(lookDialog(page), "Save look").boundingBox();
    check(save.y >= 0 && save.y + save.height <= page.viewportSize().height, `${where}: Save look is off screen`);
  };

  await open();
  for (const tab of ["Colours", "Pattern", "Draw", "Title", "Banner"]) {
    await lookTab(page, tab).tap();
    await fits(`portrait ${tab}`);
  }
  await lookTab(page, "Title").tap();
  await lookChoice(page, "Newcomer, locked: Account").waitFor();
  await lookTab(page, "Pattern").tap();
  await lookChoice(page, "Halves").tap();
  await button(lookDialog(page), "Save look").tap();
  await lookDialog(page).waitFor({ state: "detached" });

  await page.setViewportSize({ width: 844, height: 390 });
  await open();
  await lookTab(page, "Pattern").tap();
  check((await lookChoice(page, "Halves").getAttribute("aria-checked")) === "true", "the saved pattern is not selected");
  for (const tab of ["Colours", "Pattern", "Draw", "Title", "Banner"]) {
    await lookTab(page, tab).tap();
    await fits(`landscape ${tab}`);
  }
  return "all five parts fit 390x844 and 844x390; guest locks named; pattern saved";
}

/** The drawing pad with keys alone: arrows move, 1 to 4 pick the ink, Enter paints, Undo takes a stroke back. */
async function drawingByKeyboard(s) {
  const { h, name } = await level10(s, "carol");
  const { page } = h;
  await page.getByRole("button", { name: "Your look", exact: true }).focus();
  await page.keyboard.press("Enter");
  await lookTab(page, "Colours").focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Tab");

  const press = async (keys, want) => {
    for (const key of keys) await page.keyboard.press(key);
    const label = await page.evaluate(() => document.activeElement.getAttribute("aria-label"));
    check(label === want, `after ${keys.join(" ") || "Tab"}: focus is on "${label}", not "${want}"`);
  };
  await press([], "Row 1, column 1: Main colour");
  await press(["4", "Enter"], "Row 1, column 1: White");
  await press(["ArrowRight", "3", "Enter"], "Row 1, column 2: Black");
  await press(["ArrowDown", "Enter"], "Row 2, column 2: Black");
  await button(lookDialog(page), "Undo").focus();
  await page.keyboard.press("Enter");
  await lookDialog(page).getByRole("gridcell", { name: "Row 2, column 2: Main colour", exact: true }).waitFor();
  await button(lookDialog(page), "Save look").focus();
  await page.keyboard.press("Enter");
  await lookDialog(page).waitFor({ state: "detached" });

  // white, black, then 62 cells of the main colour: two cells a hex digit
  const cells = `e${"0".repeat(31)}`;
  await profileLook(s.base, name, (look) => look.pattern === "custom" && look.cells === cells);
  return "drawn, undone and saved by keyboard; the profile has the drawing";
}

export const looksScenarios = [
  { name: "looks shown to others", run: shownToOthers },
  { name: "looks dialog phone", run: dialogOnPhone },
  { name: "looks drawing keyboard", run: drawingByKeyboard },
];
