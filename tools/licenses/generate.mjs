// Writes client/public/licenses/THIRD-PARTY-NOTICES.txt, the notices browsers can download: every third-party crate
// compiled into neobox.wasm or the server, with its licence texts from the local cargo registry, and the third-party
// code of the web client. Run it after changing dependencies and commit the result:
//   bun tools/licenses/generate.mjs
// It fails on a licence that is not on the list below and on a crate without a licence text.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const texts = join(repo, "tools", "licenses", "texts");
const out = join(repo, "client", "public", "licenses", "THIRD-PARTY-NOTICES.txt");

/** Licences neobox can ship: all compatible with AGPL-3.0-or-later. */
const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC0-1.0",
  "CDLA-Permissive-2.0",
  "ISC",
  "MIT",
  "MIT-0",
  "Unicode-3.0",
  "Unlicense",
  "Zlib",
]);
/** Exceptions that only widen a licence. */
const EXCEPTIONS = new Set(["LLVM-exception"]);

/** Crates that publish no licence file: the text from their repository, saved under texts/. */
const UNPUBLISHED = {
  "alloc-stdlib": "alloc-stdlib.txt",
  "asn1-rs-impl": "asn1-rs.txt",
  is: "str0m.txt",
  "r-efi": "r-efi.txt",
  "rsqlite-vfs": "rsqlite-vfs.txt",
  "str0m-proto": "str0m.txt",
  "str0m-rust-crypto": "str0m.txt",
  valuable: "valuable.txt",
};

/** Third-party code that is not a crate. */
const OTHER = [
  ["Rust standard library (MIT OR Apache-2.0), part of the game module and the server", "rust-std.txt"],
  ["Lucide icons (ISC, with portions from Feather under MIT), part of the web client's code", "lucide.txt"],
  ["gemoji emoji names (MIT), part of the server", "gemoji.txt"],
];

/** Whether the SPDX expression can be met with allowed licences: every AND part, at least one OR option. */
function allowed(expression) {
  const tokens = expression.replaceAll("/", " OR ").match(/\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const either = () => {
    let ok = both();
    while (tokens[i] === "OR") {
      i++;
      const next = both();
      ok ||= next;
    }
    return ok;
  };
  const both = () => {
    let ok = one();
    while (tokens[i] === "AND") {
      i++;
      const next = one();
      ok &&= next;
    }
    return ok;
  };
  const one = () => {
    const token = tokens[i++];
    if (token === "(") {
      const ok = either();
      i++;
      return ok;
    }
    if (tokens[i] !== "WITH") return ALLOWED.has(token);
    i += 2;
    return ALLOWED.has(token) && EXCEPTIONS.has(tokens[i - 1]);
  };
  return either() && i === tokens.length;
}

/** The crate's licence and notice files, including a LICENSES folder. */
function licenceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return /^licen[cs]es$/i.test(entry.name) ? readdirSync(path).map((file) => join(path, file)) : [];
      return /^(licen[cs]e|copying|copyright|notice|unlicense)/i.test(entry.name) ? [path] : [];
    })
    .sort();
}

const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n").trimEnd();

/** Every package compiled into the two builds: normal and build dependencies of the wasm module and the server. */
function shippedPackages() {
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], { cwd: repo, maxBuffer: 256 * 1024 * 1024 }));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const stack = meta.packages.filter((p) => p.name === "neobox-wasm" || p.name === "neobox-server").map((p) => p.id);
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of nodes.get(id).deps) {
      if (dep.dep_kinds.some((k) => k.kind !== "dev")) stack.push(dep.pkg);
    }
  }
  return [...seen]
    .map((id) => packages.get(id))
    // neobox's own crates are covered by its licence; the vendored Box2D port is not ours to relicense.
    .filter((p) => p.license !== "AGPL-3.0-or-later")
    .sort((a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en", { numeric: true }));
}

const crates = [];
/** Licence text, ignoring its line wrapping → the text and the crates that ship it, so each text is printed once. */
const byText = new Map();
const problems = [];
for (const p of shippedPackages()) {
  const id = `${p.name} ${p.version}`;
  if (p.license === null) {
    problems.push(`${id}: no licence expression`);
    continue;
  }
  if (!allowed(p.license)) {
    problems.push(`${id}: unknown licence "${p.license}"`);
    continue;
  }
  let files = licenceFiles(dirname(p.manifest_path));
  if (files.length === 0 && p.name in UNPUBLISHED) files = [join(texts, UNPUBLISHED[p.name])];
  if (files.length === 0) {
    problems.push(`${id}: ships no licence file; save its repository's text under tools/licenses/texts/ and list it in UNPUBLISHED`);
    continue;
  }
  crates.push(`${id}: ${p.license}${p.repository ? ` (${p.repository})` : ""}`);
  for (const text of files.map(read)) {
    const key = text.replace(/\s+/g, " ").trim();
    const entry = byText.get(key) ?? { text, users: new Set() };
    entry.users.add(id);
    byText.set(key, entry);
  }
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}

const rule = "=".repeat(80);
const block = (heading, text) => `${rule}\n${heading}\n${rule}\n\n${text}\n`;
const notices = [
  `Third-party notices for neobox

neobox is free software under the GNU Affero General Public License, version 3 or later (AGPL-3.0.txt, next to this
file). It includes the third-party work below under the licences shown. The server also includes SQLite, which is in
the public domain. The country flags and the fonts have their licences next to them, in flags/ and fonts/.

Crates compiled into the game module (neobox.wasm) and the server:

${crates.join("\n")}
`,
  ...[...byText.values()].map(({ text, users }) => block(`Licence text of: ${[...users].join(", ")}`, text)),
  ...OTHER.map(([heading, file]) => block(heading, read(join(texts, file)))),
].join("\n");

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, notices);
console.log(`${crates.length} crates, ${byText.size} licence texts -> ${out}`);
