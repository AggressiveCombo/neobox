// Template-object detector: flags `${x}` in client/src where x's type can be an object, which renders as
// "[object Object]" (player report #4 sent `map=[object Object]` because room.map became a MapMeta). tsc accepts any
// value in a template, so this reads the types with the compiler's checker. Static analysis only.
// Allowed: string, number, bigint, boolean, enum and literal types, null and undefined, and objects whose type declares
// its own toString (URL, Date, ...). Arrays and plain objects are flagged.
// Run: node client/qa/template-objects.mjs   (exit 1 when anything is flagged)

import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { API, TypeFlags } from "typescript/async";

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(CLIENT, "tsconfig.json");
await using api = new API();
const project = (await api.createSnapshot({ openProjects: [configPath] })).getConfiguredProject(configPath);
if (!project) throw new Error(`cannot read ${configPath}`);
const { program, checker } = project;

const PRIMITIVE = TypeFlags.StringLike | TypeFlags.NumberLike | TypeFlags.BigIntLike | TypeFlags.BooleanLike | TypeFlags.EnumLike | TypeFlags.Null | TypeFlags.Undefined | TypeFlags.Never;
const UNCHECKED = TypeFlags.Any | TypeFlags.Unknown;

/** True when a value of type `t` can print as "[object Object]" (or as an array's comma join). */
async function printsAsObject(t) {
  if (t.isUnionType()) {
    for (const part of await t.getTypes()) if (await printsAsObject(part)) return true;
    return false;
  }
  if (t.flags & (PRIMITIVE | UNCHECKED)) return false;
  if (t.isTypeParameter()) {
    const c = await checker.getBaseConstraintOfType(t);
    return c !== undefined && c !== t && (await printsAsObject(c));
  }
  if ((await checker.isArrayType(t)) || (await checker.isTupleType(t))) return true;
  // A declared toString other than Object.prototype's means the type chose its own text.
  const own = await t.getProperty("toString");
  const decl = await own?.declarations[0]?.resolve();
  if (decl) {
    const parent = decl.parent;
    const owner = parent && (ts.isInterfaceDeclaration(parent) || ts.isClassDeclaration(parent)) ? parent.name?.text : undefined;
    if (owner && owner !== "Object") return false;
  }
  return true;
}

const hits = [];
for (const name of await program.getSourceFileNames()) {
  const file = path.relative(CLIENT, name).replaceAll("\\", "/");
  if (!file.startsWith("src/") || /\.d\.ts$|\.test\.tsx?$/.test(file)) continue;
  const sf = await program.getSourceFile(name);
  const printed = [];
  const visit = (node) => {
    if (ts.isTemplateSpan(node) && !ts.isTaggedTemplateExpression(node.parent.parent)) printed.push(node.expression);
    node.forEachChild(visit);
  };
  visit(sf);
  for (const [i, t] of (await checker.getTypeAtLocation(printed)).entries()) {
    if (!(await printsAsObject(t))) continue;
    const { line } = sf.getLineAndCharacterOfPosition(printed[i].getStart(sf));
    hits.push(`${file}:${line + 1}: \${${printed[i].getText(sf)}} is ${await checker.typeToString(t)}`);
  }
}

for (const h of hits) console.log(h);
console.log(`template.objects ${hits.length}`);
process.exit(hits.length > 0 ? 1 : 0);
