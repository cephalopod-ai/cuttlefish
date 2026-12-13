import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type ts from "typescript";

type Compiler = typeof ts;
type Relation = "declaration" | "possible caller" | "interface" | "property read" | "registry entry" | "test" | "re-export";
type Emit = (symbol: string, line: number, relationship: Relation, method: "typescript" | "lexical") => void;

let compiler: Compiler | null | undefined;
function localCompiler() {
  if (compiler !== undefined) return compiler;
  // Only the host's own development installation is eligible. No resolution
  // from the worktree, plugins, tsconfig, imports or project build hooks.
  const base = import.meta.url.includes("/dist/src/") ? "../../../" : "../../";
  const file = fileURLToPath(new URL(base + "node_modules/typescript/lib/typescript.js", import.meta.url));
  try { compiler = createRequire(import.meta.url)(file) as Compiler; }
  catch { compiler = null; }
  return compiler;
}

function structural(api: Compiler, file: string, text: string, terms: Set<string>, emit: Emit) {
  const tree = api.createSourceFile(file, text, api.ScriptTarget.Latest);
  // Recovered syntax trees can contain declarations synthesized by the parser.
  if ("parseDiagnostics" in tree && Array.isArray(tree.parseDiagnostics) && tree.parseDiagnostics.length) {
    throw Error("Source contains syntax errors");
  }
  const aliases = new Map<string, string>();
  for (const stmt of tree.statements) {
    if (!api.isImportDeclaration(stmt)) continue;
    const names = stmt.importClause?.namedBindings;
    if (!names || !api.isNamedImports(names)) continue;
    for (const name of names.elements) {
      if (name.propertyName && terms.has(name.propertyName.text)) aliases.set(name.name.text, name.propertyName.text);
    }
  }
  const record = (node: ts.Node, raw: string, relation: Relation) => {
    const symbol = relation === "possible caller" ? aliases.get(raw) ?? raw : raw;
    if (terms.has(symbol)) emit(symbol, tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, relation, "typescript");
  };
  function visit(node: ts.Node) {
    if (api.isExportSpecifier(node)) {
      const symbol = node.propertyName && terms.has(node.propertyName.text) ? node.propertyName.text : node.name.text;
      record(node, symbol, "re-export");
    } else if (api.isCallExpression(node) || api.isNewExpression(node)) {
      const target = api.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      if (api.isIdentifier(target)) record(target, target.text, "possible caller");
    } else if (api.isPropertyAccessExpression(node)) {
      record(node.name, node.name.text, "property read");
    } else if (api.isPropertyAssignment(node) || api.isShorthandPropertyAssignment(node)) {
      if (api.isIdentifier(node.name) || api.isStringLiteral(node.name)) record(node.name, node.name.text, "registry entry");
      if (api.isPropertyAssignment(node) && api.isIdentifier(node.initializer)) record(node.initializer, node.initializer.text, "registry entry");
    } else if (api.isInterfaceDeclaration(node) || api.isTypeAliasDeclaration(node)) {
      record(node.name, node.name.text, "interface");
    } else if (api.isFunctionDeclaration(node) || api.isClassDeclaration(node) || api.isVariableDeclaration(node)
      || api.isMethodDeclaration(node) || api.isEnumDeclaration(node)) {
      if (node.name && api.isIdentifier(node.name)) record(node.name, node.name.text, "declaration");
    }
    api.forEachChild(node, visit);
  }
  visit(tree);
}

// Conservative fallback for packaged hosts and other languages. Comments and
// quoted strings are excluded from the simple line matcher. This is never a
// binding resolution and can miss language-specific syntax.
function lexical(file: string, text: string, terms: Set<string>, emit: Emit) {
  let closing = "";
  const python = file.endsWith(".py");
  const aliases = new Map<string, string>();
  for (const [index, input] of text.split(/\r?\n/).entries()) {
    let line = "";
    for (let i = 0; i < input.length; i++) {
      if (closing) {
        if (input.startsWith(closing, i)) { i += closing.length - 1; closing = ""; line += " "; }
        else if (closing !== "*/" && input[i] === "\\") i++;
      } else if (python ? input[i] === "#" : input.startsWith("//", i)) break;
      else if (!python && input.startsWith("/*", i)) { closing = "*/"; i++; }
      else if (python && (input.startsWith('"""', i) || input.startsWith("'''", i))) {
        closing = input.slice(i, i + 3);
        i += 2;
      } else if (input[i] === "'" || input[i] === '"' || input[i] === "`") closing = input[i];
      else line += input[i];
    }
    const name = /^\s*(?:(?:export|default|async|pub|declare)\s+)*(function|class|interface|type|const|def|func|fn|struct|enum)\s+(\w+)/.exec(line);
    if (name && terms.has(name[2])) emit(name[2], index + 1, ["interface", "type"].includes(name[1]) ? "interface" : "declaration", "lexical");
    if (/^\s*(?:import|export|from)\b/.test(line)) {
      for (const [, original, alias] of line.matchAll(/\b(\w+)\s+as\s+(\w+)/g)) {
        if (terms.has(original)) aliases.set(alias, original);
      }
      if (/^\s*export\s*\{/.test(line)) {
        for (const [word] of line.matchAll(/\w+/g)) if (terms.has(word)) emit(word, index + 1, "re-export", "lexical");
      }
    }
    for (const [, raw] of line.matchAll(/\b(\w+)\s*\(/g)) {
      const symbol = aliases.get(raw) ?? raw;
      if (terms.has(symbol) && name?.[2] !== raw) emit(symbol, index + 1, "possible caller", "lexical");
    }
    for (const [, key] of line.matchAll(/\.(\w+)\b(?!\s*\()/g)) {
      if (terms.has(key)) emit(key, index + 1, "property read", "lexical");
    }
    for (const [, key] of line.matchAll(/[{,]\s*(\w+)\s*[:,}]/g)) {
      if (terms.has(key)) emit(key, index + 1, "registry entry", "lexical");
    }
  }
}

export function scanSymbols(file: string, text: string, terms: Set<string>, emit: Emit) {
  const compiler = /\.[cm]?[jt]sx?$/.test(file) && localCompiler();
  if (compiler) {
    try {
      structural(compiler, file, text, terms, emit);
      return "typescript";
    } catch { /* Pathological nesting can exceed the parser's recursion budget. */ }
  }
  lexical(file, text, terms, emit);
  return "lexical";
}
