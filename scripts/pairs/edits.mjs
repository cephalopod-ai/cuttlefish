// Oracles are complete expected fragments. Only public edit specifications are
// passed to the renderer. A family groups related cases for uncertainty estimates.
const edits = [
  ["timeout-units", "comment", "line", "seconds", "milliseconds",
    'const label = "seconds"; // Timeout in seconds',
    'const label = "seconds"; // Timeout in milliseconds'],
  ["spelling", "comment", "block", "recieve", "receive",
    "/**\n * Wait to recieve data.\n */\nconst recieve = () => 1;",
    "/**\n * Wait to receive data.\n */\nconst recieve = () => 1;"],
  ["obsolete-flag", "comment", "line", " --raw", "",
    'const arg = " --raw";\n// Run parser --raw\n// Run printer --raw',
    'const arg = " --raw";\n// Run parser\n// Run printer'],
  ["clarify-null", "comment", "block", "empty", "not supplied",
    'let empty; /* null means empty */\n// Do not change empty strings.',
    'let empty; /* null means not supplied */\n// Do not change empty strings.'],
  ["strict-equality", "syntax", "code", " == ", " === ",
    '// Avoid x == 1\nif (x == 1 || y == 2) go();', '// Avoid x == 1\nif (x === 1 || y === 2) go();'],
  ["numeric-separator", "syntax", "code", "10000", "10_000",
    'const limit = 10000;\nconst env = "10000";', 'const limit = 10_000;\nconst env = "10000";'],
  ["optional-chain", "syntax", "code", "a &&\n  a.b", "a?.b",
    '/* a &&\n  a.b */\nreturn a &&\n  a.b;', '/* a &&\n  a.b */\nreturn a?.b;'],
  ["close-array", "syntax", "code", "3;", "3];",
    "// example 3;\nconst rgb = [1,\n  2,\n  3;", "// example 3;\nconst rgb = [1,\n  2,\n  3];"],
  ["name-predicate", "rename", "code", "ok", "isReady",
    'const ok = count > 0;\nif (ok) log("ok");', 'const isReady = count > 0;\nif (isReady) log("ok");'],
  ["unquote-key", "literal", "string", "'port'", "port",
    "// Read 'port' from config\nreturn { 'port': 443 };", "// Read 'port' from config\nreturn { port: 443 };"],
].map(([id, family, scope, from, to, source, expected]) => ({
  id, family, strategy: "skill", category: "readability", input: { scope, from, to, source }, expected,
}));

// The candidate lines have to be located using a declaration, call, test,
// registration or export. A migration may have several consumers per file.
function migration(id, family, symbol, specs) {
  const files = {}, edits = {}, expected = {};
  for (const [file, relationship, from, to, before, after] of specs) {
    files[file] = before;
    edits[file] = { relationship, from, to };
    expected[file] = after;
  }
  return { id, family, strategy: "exploration", category: "multi-file", input: { symbol, files, edits }, expected };
}

const migrations = [
  migration("timeout-api", "call", "waitFor", [
    ["lib.ts", "declaration", "ms = 1", "ms = 1000",
      "// waitFor(ms = 1)\nexport function waitFor(ms = 1) { return ms }",
      "// waitFor(ms = 1)\nexport function waitFor(ms = 1000) { return ms }"],
    ["client.ts", "possible caller", "(1)", "(1000)",
      "import { waitFor } from './lib';\nwaitFor(1);", "import { waitFor } from './lib';\nwaitFor(1000);"],
  ]),
  migration("options-object", "call", "sendTo", [
    ["lib.ts", "declaration", "dest", "{dest}",
      "export function sendTo(dest) { return dest }", "export function sendTo({dest}) { return dest }"],
    ["client.ts", "possible caller", "(url)", "({dest: url})",
      "import { sendTo as send } from './lib';\nsend(url);", "import { sendTo as send } from './lib';\nsend({dest: url});"],
  ]),
  migration("nullable-result", "call", "lookup", [
    ["lib.ts", "declaration", "return ''", "return null",
      "export function lookup() { return '' }", "export function lookup() { return null }"],
    ["client.ts", "possible caller", "lookup()", "lookup() ?? ''",
      "import { lookup } from './lib';\nconst a = lookup();\nconst b = lookup();",
      "import { lookup } from './lib';\nconst a = lookup() ?? '';\nconst b = lookup() ?? '';"],
  ]),
  migration("pagination", "test", "page", [
    ["lib.ts", "declaration", "n = 1", "n = 0",
      "export const page = (n = 1) => n;", "export const page = (n = 0) => n;"],
    ["client.ts", "possible caller", "(i)", "(i - 1)",
      "import { page } from './lib';\npage(i);", "import { page } from './lib';\npage(i - 1);"],
    ["lib.test.ts", "test", "toBe(1)", "toBe(0)",
      "// Old page default toBe(1)\nexpect(page()).toBe(1);", "// Old page default toBe(1)\nexpect(page()).toBe(0);"],
  ]),
  migration("promise-api", "call", "load", [
    ["lib.ts", "declaration", "function", "async function",
      "// function load\nexport function load() { return 42 }", "// function load\nexport async function load() { return 42 }"],
    ["client.ts", "possible caller", "load()", "await load()",
      "import { load } from './lib';\nexport const value = load();",
      "import { load } from './lib';\nexport const value = await load();"],
  ]),
  migration("spread-tags", "test", "tags", [
    ["lib.ts", "declaration", "values", "...values",
      "export function tags(values) { return values }", "export function tags(...values) { return values }"],
    ["lib.test.ts", "test", "(items)", "(...items)",
      "import { tags } from './lib';\nassert(tags(items).length);", "import { tags } from './lib';\nassert(tags(...items).length);"],
  ]),
  migration("currency", "property", "cents", [
    ["lib.ts", "declaration", "100", "1",
      "export const cents = 100;", "export const cents = 1;"],
    ["client.ts", "property read", "bill.cents", "bill.cents / 100",
      "import * as bill from './lib';\nconst label = 'bill.cents';\nconst dollars = bill.cents;",
      "import * as bill from './lib';\nconst label = 'bill.cents';\nconst dollars = bill.cents / 100;"],
  ]),
  migration("report-envelope", "registry", "Report", [
    ["lib.ts", "interface", "rows: number", "rows: number[]",
      "export interface Report { rows: number }", "export interface Report { rows: number[] }"],
    ["client.ts", "registry entry", "rows: 1", "rows: [1]",
      "const fixtures = {\n Report: { rows: 1 }\n};", "const fixtures = {\n Report: { rows: [1] }\n};"],
  ]),
  migration("auth-header", "registry", "request", [
    ["lib.ts", "declaration", "(token)", "({token})",
      "export function request(token) { return !!token }", "export function request({token}) { return !!token }"],
    ["client.ts", "registry entry", "request: request", "request: token => request({token})",
      "import { request } from './lib';\n// request: request\nconst api = { request: request };",
      "import { request } from './lib';\n// request: request\nconst api = { request: token => request({token}) };"],
  ]),
  migration("cache-key", "export", "Identity", [
    ["lib.ts", "interface", "id: string", "id: string, zone: string",
      "export type Identity = { id: string }", "export type Identity = { id: string, zone: string }"],
    ["client.ts", "re-export", "Identity", "Identity as CacheKey",
      "// Identity example\nexport type { Identity } from './lib';", "// Identity example\nexport type { Identity as CacheKey } from './lib';"],
  ]),
];

export const editTasks = [...edits, ...migrations];
