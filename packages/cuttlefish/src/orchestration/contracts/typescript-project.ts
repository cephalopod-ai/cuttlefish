/**
 * A trusted child program over a virtual filesystem. Only hash-pinned
 * TypeScript is loaded. Candidate code and compiler output are never loaded
 * as JavaScript. Unsupported semantics have no fallback to host execution.
 */
export const projectChecker = String.raw`
const ts = require("./compiler.cjs");
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk)).on("end", () => {
  try {
    const result = validate(JSON.parse(Buffer.concat(chunks)));
    console.log(JSON.stringify(result));
    if (result.disposition === "failed") process.exitCode = 1;
  } catch {
    console.log(JSON.stringify({disposition:"incomplete", diagnostic:"Compiler or input unavailable"}));
    process.exitCode = 2;
  }
});

const pass = { disposition: "passed", diagnostic: "ok" };
const fail = (diagnostic, file, line) => ({ disposition: "failed", diagnostic, file, line });
const unsupported = () => ({ disposition: "unsupported", diagnostic: "Outside the pure TypeScript test subset" });

function validate({ profile, library, files }) {
  const sources = new Map([["/lib.es5.d.ts", library]]);
  const lint = profile.category === "lint";
  for (const { path, text } of files) {
    sources.set("/" + path, text);
    if (profile.category === "format") {
      const lines = text.split("\n");
      const bad = lines.findIndex(line => /[ \t\r]$/.test(line));
      if (bad !== -1 || !text.endsWith("\n")) return fail("Expected LF, final newline and no trailing space", path, bad < 0 ? lines.length : bad+1);
    }
    if (/@ts-(ignore|nocheck|expect-error)|\/\/\/\s*<reference/i.test(text)) {
      return { disposition:"blocked", diagnostic:"Suppression or external reference directive", file:path };
    }
  }
  if (profile.category === "format") return pass;
  const options = {
    noLib:true, types:[], strict:true, noEmitOnError:true, skipLibCheck:true,
    module:ts.ModuleKind.ESNext, moduleResolution:ts.ModuleResolutionKind.Bundler,
    target:ts.ScriptTarget.ES2022, noUnusedLocals:lint, noUnusedParameters:lint,
    noImplicitReturns:lint, noFallthroughCasesInSwitch:lint,
  };
  let emitted = 0;
  const host = {
    fileExists: name => sources.has(name), readFile: name => sources.get(name),
    getSourceFile: (name, target) => sources.has(name) ? ts.createSourceFile(name, sources.get(name), target, true) : undefined,
    getCurrentDirectory: () => "/", getDefaultLibFileName: () => "/lib.es5.d.ts",
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    writeFile: () => emitted++,
  };
  const program = ts.createProgram([...sources.keys()], options, host);
  // Source text or diagnostic arguments could contain credentials. Only
  // report compiler codes and positions inside explicitly listed files.
  const problem = ts.getPreEmitDiagnostics(program).find(d => d.category === ts.DiagnosticCategory.Error);
  if (problem) {
    const file = problem.file;
    const line = file && file.getLineAndCharacterOfPosition(problem.start || 0).line+1;
    return fail("TypeScript TS" + problem.code, file && file.fileName.slice(1), line);
  }
  if (profile.category === "compile") {
    const output = program.emit();
    return output.emitSkipped || !emitted ? fail("Compilation emitted no files") : pass;
  }
  if (!profile.tests) return pass;
  const counts = { discovered:profile.tests.length, executed:0, passed:0, failed:0, skipped:0, incomplete:profile.tests.length };
  if (!counts.discovered) return { disposition:"blocked", diagnostic:"No tests discovered", tests:counts };
  const entry = program.getSourceFile("/" + files[0].path);
  const checker = program.getTypeChecker();
  // A top-level side effect or dynamic binding invalidates the pure model
  // even if the requested export looks simple in isolation.
  for (const file of files) {
    const mod = program.getSourceFile("/" + file.path);
    if (!mod.symbol || !mod.statements.every(node =>
      ts.isFunctionDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)
      || (ts.isImportDeclaration(node) && node.moduleSpecifier.text.startsWith(".") && node.importClause
        && !node.importClause.isTypeOnly && !node.importClause.name && node.importClause.namedBindings
        && ts.isNamedImports(node.importClause.namedBindings)
        && node.importClause.namedBindings.elements.every(element => !element.isTypeOnly)))) {
      return { ...unsupported(), file:file.path, tests:counts };
    }
  }
  const exports = checker.getExportsOfModule(entry.symbol);
  let first;
  const failedTests = [];
  for (const test of profile.tests) {
    const fn = exports.find(symbol => symbol.name === test.symbol)?.valueDeclaration;
    if (!fn) return { ...fail("Missing tested export", files[0].path), tests:counts, testId:test.id };
    const point = { file:files[0].path, line:entry.getLineAndCharacterOfPosition(fn.getStart()).line+1, testId:test.id };
    let answer;
    try { answer = evaluate(checker, fn, test.args); }
    catch { return { ...unsupported(), ...point, tests:counts }; }
    counts.executed++;
    counts.incomplete--;
    if (answer === test.expected) counts.passed++;
    else {
      counts.failed++;
      failedTests.push(test.id);
      first ??= { ...fail("Expected value mismatch"), ...point };
    }
  }
  return { ...(first ?? pass), tests:counts, failedTests };
}

// This is a fixed primitive expression evaluator, not a JS sandbox.
// No member access, assignment, globals, loops, callbacks or dynamic code.
// The compiler resolves local and imported function declarations by identity.
function evaluate(checker, target, inputs) {
  let remaining = 2048;
  const reject = () => { throw Error(); };
  function call(fn, args) {
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body || fn.body.statements.length !== 1
        || !ts.isReturnStatement(fn.body.statements[0]) || fn.asteriskToken
        || fn.modifiers?.some(m => m.kind !== ts.SyntaxKind.ExportKeyword)
        || fn.parameters.length !== args.length) reject();
    const locals = new Map();
    fn.parameters.forEach((p,i) => {
      if (!ts.isIdentifier(p.name) || p.name.text === "this" || p.initializer || p.dotDotDotToken || p.modifiers) reject();
      locals.set(p.name.text, args[i]);
    });
    function value(n) {
      if (--remaining < 0 || !n) reject();
      const val = expression(n);
      if ((typeof val === "string" && val.length > 4096) || (typeof val === "number" && !Number.isFinite(val))) reject();
      return val;
    }
    function expression(n) {
      if (ts.isNumericLiteral(n)) return Number(n.text);
      if (ts.isStringLiteral(n)) return n.text;
      if (n.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (n.kind === ts.SyntaxKind.FalseKeyword) return false;
      if (n.kind === ts.SyntaxKind.NullKeyword) return null;
      if (ts.isIdentifier(n) && locals.has(n.text)) return locals.get(n.text);
      if (ts.isParenthesizedExpression(n)) return value(n.expression);
      if (ts.isConditionalExpression(n)) return value(n.condition) ? value(n.whenTrue) : value(n.whenFalse);
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && !locals.has(n.expression.text)) {
        const symbol = checker.getSymbolAtLocation(n.expression);
        const decl = (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration;
        return call(decl, n.arguments.map(value));
      }
      if (ts.isPrefixUnaryExpression(n)) {
        if (n.operator === ts.SyntaxKind.MinusToken) return -value(n.operand);
        if (n.operator === ts.SyntaxKind.ExclamationToken) return !value(n.operand);
      }
      if (!ts.isBinaryExpression(n)) reject();
      const a = value(n.left);
      switch (n.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken: return a + value(n.right);
        case ts.SyntaxKind.MinusToken: return a - value(n.right);
        case ts.SyntaxKind.AsteriskToken: return a * value(n.right);
        case ts.SyntaxKind.SlashToken: return a / value(n.right);
        case ts.SyntaxKind.PercentToken: return a % value(n.right);
        case ts.SyntaxKind.EqualsEqualsEqualsToken: return a === value(n.right);
        case ts.SyntaxKind.ExclamationEqualsEqualsToken: return a !== value(n.right);
        case ts.SyntaxKind.LessThanToken: return a < value(n.right);
        case ts.SyntaxKind.GreaterThanToken: return a > value(n.right);
        case ts.SyntaxKind.LessThanEqualsToken: return a <= value(n.right);
        case ts.SyntaxKind.GreaterThanEqualsToken: return a >= value(n.right);
        case ts.SyntaxKind.AmpersandAmpersandToken: return a && value(n.right);
        case ts.SyntaxKind.BarBarToken: return a || value(n.right);
        default: reject();
      }
    }
    return value(fn.body.statements[0].expression);
  }
  return call(target, inputs);
}
`;
