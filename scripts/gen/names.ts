/**
 * Finds module names the generated code cannot carry: `gen:module page` would declare a type
 * `Page` next to the `Page<T>` the service imports, and `gen:module row` a table constant `rows`
 * next to the repository's own `rows`.
 *
 * The names the templates use are not listed here by hand, where the list would go stale. The
 * templates are rendered once more with stand-in names, and every other name in that code is
 * one the module's own names must not be.
 */
import ts from "typescript";
import { type ModuleNames, toForms } from "./model.ts";

export interface GeneratedFile {
  path: string;
  content: string;
}

/** Stand-ins no module is called. One word each, so every form of them is told apart from other names. */
const STAND_IN: ModuleNames = { singular: toForms(["qzxone"]), plural: toForms(["qzxmany"]) };
const isStandIn = (identifier: string) => /qzx(one|many)/i.test(identifier);

/** The same identifier or path, written with the module's names instead of the stand-ins. */
const withNames = (text: string, names: ModuleNames): string =>
  text
    .replaceAll(STAND_IN.singular.pascal, names.singular.pascal)
    .replaceAll(STAND_IN.singular.camel, names.singular.camel)
    .replaceAll(STAND_IN.plural.pascal, names.plural.pascal)
    .replaceAll(STAND_IN.plural.camel, names.plural.camel);

/**
 * JavaScript built-ins. Biome's noShadowRestrictedNames rejects an import of a type with one of
 * these names, so `gen:module date` (type `Date`) would fail `pnpm verify`.
 */
const BUILT_INS = new Set([
  "AggregateError",
  "Array",
  "ArrayBuffer",
  "Atomics",
  "BigInt",
  "BigInt64Array",
  "BigUint64Array",
  "Boolean",
  "DataView",
  "Date",
  "Error",
  "EvalError",
  "FinalizationRegistry",
  "Float32Array",
  "Float64Array",
  "Function",
  "Infinity",
  "Int16Array",
  "Int32Array",
  "Int8Array",
  "Intl",
  "Map",
  "Math",
  "Number",
  "Object",
  "Promise",
  "Proxy",
  "RangeError",
  "ReferenceError",
  "Reflect",
  "RegExp",
  "Set",
  "SharedArrayBuffer",
  "String",
  "Symbol",
  "SyntaxError",
  "TypeError",
  "Uint16Array",
  "Uint32Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "WeakMap",
  "WeakRef",
  "WeakSet",
]);

/** Prisma refuses a model with the name of one of its scalar types, or of its client. */
const PRISMA_RESERVED = new Set([
  "BigInt",
  "Boolean",
  "Bytes",
  "DateTime",
  "Decimal",
  "Float",
  "Int",
  "Json",
  "PrismaClient",
  "String",
]);

/** Words that cannot name a constant in a module. The Drizzle table constant is the plural as written. */
const RESERVED_WORDS = new Set(
  `await break case catch class const continue debugger default delete do else enum export extends false
finally for function if implements import in instanceof interface let new null package private protected
public return static super switch this throw true try typeof var void while with yield`.split(/\s+/),
);

/** A property name can be any word without clashing: `row.items`, `{ total: 3 }`. */
const isPropertyName = (node: ts.Identifier): boolean => {
  const parent = node.parent;
  return (
    ((ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isMethodDeclaration(parent)) &&
      parent.name === node) ||
    ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent)) && parent.propertyName === node) ||
    (ts.isQualifiedName(parent) && parent.right === node)
  );
};

/** Every name the code declares or refers to. */
const identifiersOf = (file: GeneratedFile): Set<string> => {
  const source = ts.createSourceFile(file.path, file.content, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && !isPropertyName(node)) found.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

/**
 * Why `names` cannot be generated, or `undefined` when they can. `render` is the module's own
 * rendering (same fields and options), called with the stand-in names.
 */
export const nameProblem = (
  names: ModuleNames,
  render: (names: ModuleNames) => GeneratedFile[],
  orm: "drizzle" | "prisma",
): string | undefined => {
  const type = names.singular.pascal;
  if (BUILT_INS.has(type)) {
    return `the module's type would be called ${type}, like the JavaScript built-in, and hide it`;
  }
  if (orm === "prisma" && PRISMA_RESERVED.has(type)) {
    return `Prisma does not allow a model called ${type}`;
  }

  for (const file of render(STAND_IN).filter((candidate) => candidate.path.endsWith(".ts"))) {
    const identifiers = identifiersOf(file);
    for (const identifier of identifiers) {
      if (!isStandIn(identifier)) continue;
      const name = withNames(identifier, names);
      const where = file.path.replaceAll(STAND_IN.plural.kebab, names.plural.kebab);
      if (RESERVED_WORDS.has(name)) return `"${name}" is a reserved word in JavaScript (${where})`;
      if (identifiers.has(name)) {
        return `the generated code needs the name ${name} for something else (${where})`;
      }
    }
  }
  return undefined;
};
