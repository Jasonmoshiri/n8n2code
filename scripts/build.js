// Turn src/**/*.ts into dist/**/*.js with Node's own type stripper, so the package runs from
// node_modules (Node won't strip types there) with no compiler and no dependencies. The runtime
// keeps its .ts source too: compile copies it into every generated folder.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.removeAllListeners("warning"); // stripTypeScriptTypes is marked experimental; the notice is noise here
const src = new URL("../src/", import.meta.url);
// node scripts/build.js [folder]: dist/ by default (the tests build into a temporary folder).
const out = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + "/") : new URL("../dist/", import.meta.url);
rmSync(out, { recursive: true, force: true });

// Relative imports are rewritten from .ts to .js only in the import block at the top of a module.
// Further down, compile.ts holds the text of the files it generates, and their imports must stay .ts.
function rewriteImports(code) {
  const lines = code.split("\n");
  const end = lines.findIndex((l) => /^(?!import\b|export\s+(\*|\{|type\b)|\s|\}|\/\/|\/\*|\*|$)/.test(l));
  const head = end < 0 ? lines.length : end;
  for (let i = 0; i < head; i++) lines[i] = lines[i].replace(/(from\s+["']\.{1,2}\/[^"']+)\.ts(["'])/g, "$1.js$2");
  return lines.join("\n");
}

function build(dir) {
  mkdirSync(new URL(dir, out), { recursive: true });
  for (const name of readdirSync(new URL(dir, src))) {
    const rel = dir + name;
    if (statSync(new URL(rel, src)).isDirectory()) {
      build(rel + "/");
      continue;
    }
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(new URL(rel, src), "utf8");
    const code = rewriteImports(stripTypeScriptTypes(text, { mode: "strip" }));
    writeFileSync(new URL(rel.replace(/\.ts$/, ".js"), out), code);
    if (dir === "runtime/") writeFileSync(new URL(rel, out), text);
  }
}
build("");
