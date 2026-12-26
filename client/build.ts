// Production build: bundles index.html (and everything it imports from src/)
// into dist/ (or $NEOBOX_CLIENT_OUT) and copies public/ next to it. dev/ is never imported here.
import { cp, readdir, rename, rm } from "node:fs/promises";
import { basename } from "node:path";
import { brotliCompressSync } from "node:zlib";

const root = import.meta.dir;
const out = process.env.NEOBOX_CLIENT_OUT || `${root}/dist`;

await rm(out, { recursive: true, force: true });

// The engine ships under a name with its hash (src/engine-loader.ts), like the bundles: versions that run side by side
// each find their own.
const wasmFile = Bun.file(`${root}/public/neobox.wasm`);
const engineName = (await wasmFile.exists())
  ? `neobox-${new Bun.CryptoHasher("sha256").update(await wasmFile.bytes()).digest("hex").slice(0, 16)}.wasm`
  : "neobox.wasm";
const sourceUrl = runningSourceUrl();
// The build id names this build to the bundle (BUILD_ID), the service worker and the server (build-id.txt).
const id = await buildId();
// The worker that draws the snow (src/ui/snow-worker.ts), a script of its own under a bundle's name.
const snow = await Bun.build({
  entrypoints: [`${root}/src/ui/snow-worker.ts`],
  outdir: out,
  naming: "chunk-[hash].[ext]",
  format: "iife",
  minify: true,
  sourcemap: "linked",
  target: "browser",
});
// The arrow keys of the server's own pages, which name this file (crates/server/src: status.html, admin.html, not_found.html).
const serverPages = await Bun.build({ entrypoints: [`${root}/src/server-pages.ts`], outdir: out, naming: "page-keys.[ext]", format: "iife", minify: true, sourcemap: "linked", target: "browser" });
const snowUrl = `/${basename(snow.outputs.find((o) => o.kind === "entry-point")?.path ?? "")}`;
const result = await Bun.build({
  entrypoints: [`${root}/index.html`],
  outdir: out,
  minify: true,
  // The map editor (src/ui/screens/editor-entry.ts) is a file of its own.
  splitting: true,
  metafile: true,
  sourcemap: "linked",
  target: "browser",
  // Absolute asset URLs: a relative "./chunk-*.js" in index.html resolves under the page path, so a deep
  // unknown route would request a missing chunk and get the app shell back.
  publicPath: "/",
  // Fonts are served from public/fonts (also used by the server's admin page), not inlined; so is the Christmas artwork,
  // which nobody loads the rest of the year.
  external: ["/fonts/*", "/season/*"],
  define: { ENGINE_URL: JSON.stringify(`/${engineName}`), SNOW_URL: JSON.stringify(snowUrl), BUILD_ID: JSON.stringify(id), SOURCE_URL: JSON.stringify(sourceUrl) },
});

for (const { success, logs } of [snow, serverPages, result]) {
  if (success) continue;
  for (const log of logs) console.error(log);
  process.exit(1);
}

// Every style is in the page's own stylesheet. Bun writes the split-off script's once more, to a file that nothing links.
for (const [file, { entryPoint }] of Object.entries(result.metafile?.outputs ?? {})) {
  if (!file.endsWith(".css") || entryPoint === "index.html") continue;
  await rm(`${out}/${basename(file)}`);
  // Bun before 1.5 writes no map for it.
  await rm(`${out}/${basename(file)}.map`, { force: true });
}

// The boot screen shows as soon as the page is there: its styles are in index.html, and the stylesheet comes after it, so it
// holds up only what follows. The scripts still wait for it. The menu also waits for the font (src/main.ts), so that starts
// with the page, not after the stylesheet; added here, as Bun looks for every file index.html names among the sources.
const page = `${out}/index.html`;
const html = await Bun.file(page).text();
const stylesheet = /<link rel="stylesheet"[^>]*>/.exec(html)?.[0];
if (stylesheet === undefined || !html.includes("</body>")) throw new Error("the built index.html has no stylesheet link to move");
const font = '<link rel="preload" href="/fonts/hanken-grotesk-latin.woff2" as="font" type="font/woff2" crossorigin>';
await Bun.write(page, html.replace(stylesheet, () => font).replace("</body>", () => `${stylesheet}</body>`));

await cp(`${root}/public`, out, { recursive: true });
if (await wasmFile.exists()) await rename(`${out}/neobox.wasm`, `${out}/${engineName}`);
// The licence neobox ships under, next to the third-party notices (tools/licenses/generate.mjs).
await cp(`${root}/../LICENSE`, `${out}/licenses/AGPL-3.0.txt`);
await writeOfflineMaps(out);
await writeServiceWorker(out, id);
await Bun.write(`${out}/build-id.txt`, `${id}\n`);
await precompress(out);

if (!(await wasmFile.exists())) {
  console.warn("warning: neobox.wasm is missing; the integrator must build crates/wasm into client/public/");
}

/**
 * The source of the running build: NEOBOX_SOURCE_URL (a modified copy names its own), or this commit in the public
 * repository. NEOBOX_COMMIT names the commit when the build runs outside a git checkout.
 */
function runningSourceUrl(): string {
  if (process.env.NEOBOX_SOURCE_URL) return process.env.NEOBOX_SOURCE_URL;
  const repo = "https://github.com/AggressiveCombo/neobox";
  const commit = process.env.NEOBOX_COMMIT || Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim();
  return commit ? `${repo}/tree/${commit}` : repo;
}

/**
 * `.br` and `.gz` copies of the text files and the engine. The server sends them as they are (crates/server main.rs),
 * so its one core does not compress the same files for every visitor. Runs last: the copies are not precached.
 */
async function precompress(dir: string): Promise<void> {
  for await (const f of new Bun.Glob("**/*.{js,css,wasm,json,svg,webmanifest}").scan({ cwd: dir })) {
    const bytes = await Bun.file(`${dir}/${f}`).bytes();
    // below about a packet there is nothing to gain
    if (bytes.byteLength < 1024) continue;
    await Bun.write(`${dir}/${f}.br`, brotliCompressSync(bytes));
    await Bun.write(`${dir}/${f}.gz`, Bun.gzipSync(bytes, { level: 9 }));
  }
}

/** The built-in maps the offline client needs, in the server's order: maps/*.json as {name, map} (the engine encodes them) and maps/*.txt as {name, code} (a map code). */
async function writeOfflineMaps(dir: string): Promise<void> {
  const mapsDir = `${root}/../maps`;
  const files = (await readdir(mapsDir)).filter((f) => f.endsWith(".json") || f.endsWith(".txt")).sort();
  const entries: ({ name: string; map: unknown } | { name: string; code: string })[] = [];
  for (const f of files) {
    const stem = f.replace(/\.(json|txt)$/, "");
    if (f.endsWith(".txt")) {
      entries.push({ name: stem, code: (await Bun.file(`${mapsDir}/${f}`).text()).trim() });
      continue;
    }
    const doc = (await Bun.file(`${mapsDir}/${f}`).json()) as { name?: unknown; map: unknown };
    entries.push({ name: typeof doc.name === "string" ? doc.name : stem, map: doc.map });
  }
  await Bun.write(`${dir}/offline-maps.json`, JSON.stringify(entries));
}

/**
 * The build id: a hash of every input the build reads, so it changes exactly when the shipped files or the server
 * they ship with would. The bundle carries it (BUILD_ID, src/version.ts), sw.js names its cache with it, and the
 * server reads build-id.txt to know which client it serves.
 */
async function buildId(): Promise<string> {
  const inputs: [label: string, dir: string, glob: string][] = [
    ["client/src", `${root}/src`, "**/*"],
    ["client/public", `${root}/public`, "**/*"],
    ["maps", `${root}/../maps`, "**/*"],
    ["crates", `${root}/../crates`, "**/*.{rs,toml}"],
  ];
  const files: [name: string, path: string][] = [];
  for (const [label, dir, glob] of inputs) {
    for await (const f of new Bun.Glob(glob).scan({ cwd: dir, onlyFiles: true })) {
      files.push([`${label}/${f.replaceAll("\\", "/")}`, `${dir}/${f}`]);
    }
  }
  for (const f of ["index.html", "service-worker.js", "build.ts"]) files.push([`client/${f}`, `${root}/${f}`]);
  files.push(["Cargo.lock", `${root}/../Cargo.lock`]);
  files.push(["LICENSE", `${root}/../LICENSE`]);
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(sourceUrl);
  for (const [name, path] of files) {
    hash.update(name);
    hash.update(await Bun.file(path).bytes());
  }
  return hash.digest("hex").slice(0, 16);
}

/** sw.js: the service worker with this build's id and the files it precaches: every shipped file but source maps, sw.js itself, the share images, music, flags and licence texts. */
async function writeServiceWorker(dir: string, build: string): Promise<void> {
  const files: string[] = [];
  for await (const raw of new Bun.Glob("**/*").scan({ cwd: dir })) {
    const f = raw.replaceAll("\\", "/");
    if (f.endsWith(".map") || f === "sw.js" || /^og(-christmas)?\.png$/.test(f) || /^(music|flags|licenses)\//.test(f)) continue;
    files.push(f);
  }
  files.sort();
  const template = await Bun.file(`${root}/service-worker.js`).text();
  const sw = template.replaceAll("__BUILD__", build).replace("__PRECACHE__", () => JSON.stringify(files.map((f) => `/${f}`)));
  await Bun.write(`${dir}/sw.js`, sw);
}

let total = 0;
for (const o of [...snow.outputs, ...serverPages.outputs, ...result.outputs]) {
  if (!(await Bun.file(o.path).exists())) continue;
  const gz = Bun.gzipSync(new Uint8Array(await o.arrayBuffer())).byteLength;
  total += gz;
  console.log(`${o.path.replace(root, "")}  ${o.size} B  (gzip ${gz} B)`);
}
console.log(`total JS/CSS gzip: ${total} B`);
