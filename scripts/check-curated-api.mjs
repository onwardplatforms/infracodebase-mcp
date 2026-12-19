import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import ts from "typescript";

const networkModules = new Set([
  "http",
  "https",
  "net",
  "tls",
  "http2",
  "dgram",
  "undici",
  "axios",
  "node-fetch",
  "got",
  "ws",
  "isomorphic-fetch",
  "cross-fetch",
]);

export function networkReferences(filename, contents) {
  const file = ts.createSourceFile(filename, contents, ts.ScriptTarget.Latest, true);
  const hits = [];
  function visit(node) {
    const module =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(node.expression) && node.expression.text === "require"))
          ? node.arguments[0]
          : undefined;
    if (
      module &&
      ts.isStringLiteral(module) &&
      networkModules.has(module.text.replace(/^node:/, "").split("/")[0])
    )
      hits.push(module);
    if (
      ts.isIdentifier(node) &&
      ["fetch", "WebSocket", "XMLHttpRequest", "EventSource"].includes(node.text)
    )
      hits.push(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return hits.map(
    (node) => filename + ":" + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = new URL("../src/tools/", import.meta.url);
  const paths = (await readdir(directory))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => new URL(name, directory));
  paths.push(new URL("../src/local-diagrams.ts", import.meta.url));
  for (const path of paths) {
    const hits = networkReferences(fileURLToPath(path), await readFile(path, "utf8"));
    for (const location of hits)
      console.error(
        location + "  Use the public v1 client for network access from a curated tool.",
      );
    if (hits.length) process.exitCode = 1;
  }
}
