// Template-object detector: flags `${x}` in client/src where x's type can be an object, which renders as
// "[object Object]" (player report #4 sent `map=[object Object]` because room.map became a MapMeta). tsc accepts any
// value in a template, so this reads the types with the compiler's checker. Static analysis only.
// Allowed: string, number, bigint, boolean, enum and literal types, null and undefined, and objects whose type declares
// its own toString (URL, Date, ...). Arrays and plain objects are flagged.
// Run: node client/qa/template-objects.mjs   (exit 1 when anything is flagged)

import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(CLIENT, "tsconfig.json");
const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
if (!config) throw new Error(`cannot read ${configPath}`);
const program = ts.createProgram(config.fileNames, config.options);
const checker = program.getTypeChecker();

const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.EnumLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Never;
const UNCHECKED = ts.TypeFlags.Any | ts.TypeFlags.Unknown;

/** True when a value of type `t` can print as "[object Object]" (or as an array's comma join). */
function printsAsObject(t) {
  if (t.isUnion()) return t.types.some(printsAsObject);
  if (t.flags & (PRIMITIVE | UNCHECKED)) return false;
  if (t.isTypeParameter()) {
    const c = checker.getBaseConstraintOfType(t);
    return c !== undefined && c !== t && printsAsObject(c);
  }
  if (checker.isArrayType(t) || checker.isTupleType(t)) return true;
  // A declared toString other than Object.prototype's means the type chose its own text.
  const own = t.getProperty("toString");
  const decl = own?.declarations?.[0];
  if (decl) {
    const parent = decl.parent;
    const owner = parent && (ts.isInterfaceDeclaration(parent) || ts.isClassDeclaration(parent)) ? parent.name?.text : undefined;
    if (owner && owner !== "Object") return false;
  }
  return true;
}

const hits = [];
for (const sf of program.getSourceFiles()) {
  const file = path.relative(CLIENT, sf.fileName).replaceAll("\\", "/");
  if (sf.isDeclarationFile || !file.startsWith("src/") || /\.test\.tsx?$/.test(file)) continue;
  const visit = (node) => {
    if (ts.isTemplateSpan(node) && !ts.isTaggedTemplateExpression(node.parent.parent)) {
      const t = checker.getTypeAtLocation(node.expression);
      if (printsAsObject(t)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.expression.getStart(sf));
        hits.push(`${file}:${line + 1}: \${${node.expression.getText(sf)}} is ${checker.typeToString(t)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

for (const h of hits) console.log(h);
console.log(`template.objects ${hits.length}`);
process.exit(hits.length > 0 ? 1 : 0);
