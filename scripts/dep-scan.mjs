#!/usr/bin/env node
// Dredge3D boundary gate (`npm run gate:dep-scan`).
//
// The engine core must stay project-agnostic and browser-safe, and plugins may only depend on
// the engine's public package entry. Violations fail the gate (exit code 1).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const engineSrc = join(root, "packages/engine/src");
const violations = [];
const stats = { files: 0, imports: 0 };

function walk(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "coverage") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function report(file, rule, detail) {
  violations.push(`${relative(root, file).replaceAll(sep, "/")} [${rule}] ${detail}`);
}

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;
const NODE_BUILTINS = new Set(["fs", "path", "os", "http", "https", "net", "tls", "child_process", "worker_threads", "module", "url", "zlib", "crypto", "stream", "events", "buffer", "process"]);

function specifiers(source) {
  const found = [];
  for (const match of source.matchAll(IMPORT_RE)) found.push(match[1]);
  return found;
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

// --- packages/engine/src: R1..R4 ---
for (const file of walk(engineSrc)) {
  stats.files += 1;
  const source = readFileSync(file, "utf8");
  const rel = relative(engineSrc, file).replaceAll(sep, "/");
  const isTest = /\.test\.ts$/.test(file) || rel.includes("__tests__/");
  const code = stripComments(source);
  for (const spec of specifiers(code)) {
    stats.imports += 1;
    if (/^@dredge3d\/plugin-/.test(spec) || /(^|\/)plugin-/.test(spec)) report(file, "R1-engine-no-plugin", `core must not import plugin module "${spec}"`);
    if (spec.startsWith(".")) {
      const target = resolve(dirname(file), spec);
      if (target !== engineSrc && !target.startsWith(engineSrc + sep)) report(file, "R2-engine-self-contained", `relative import escapes engine src: "${spec}"`);
    }
    if (!isTest) {
      if (spec.startsWith("node:") || NODE_BUILTINS.has(spec)) report(file, "R3-engine-browser-safe", `Node-only import "${spec}" in browser engine source`);
      if (/^@dredge3d\//.test(spec)) report(file, "R1-engine-no-plugin", `engine source must not depend on a Dredge3D package: "${spec}"`);
    }
  }
  if (!isTest) {
    if (/\bfetch\s*\(|XMLHttpRequest/.test(code)) report(file, "R4-engine-no-site-io", "engine must receive data through repositories/config, not fetch site content itself");
    for (const banned of ["/content/", "/data/", "/tiles/"]) {
      if (code.includes(`"${banned}`) || code.includes(`'${banned}`) || code.includes(`\`${banned}`)) report(file, "R4-engine-no-site-io", `hardcoded site content path "${banned}…"`);
    }
    // 引擎源码不得出现具体项目的标识符、文件名或项目专用的中英文名称（见 README 脱敏约定）。
  }
}

// --- packages/plugin-*: R5 plugins only touch the public engine entry ---
const packagesDir = join(root, "packages");
const pluginDirs = existsSync(packagesDir)
  ? readdirSync(packagesDir).filter((n) => n.startsWith("plugin-")).map((n) => join(packagesDir, n))
  : [];
let pluginFiles = 0;
for (const dir of pluginDirs) {
  for (const file of walk(join(dir, "src"))) {
    stats.files += 1;
    pluginFiles += 1;
    const code = stripComments(readFileSync(file, "utf8"));
    for (const spec of specifiers(code)) {
      stats.imports += 1;
      if (spec.startsWith("@dredge3d/engine/")) report(file, "R5-plugin-public-entry", `plugins may only import "@dredge3d/engine", not "${spec}"`);
      if (spec.includes("/packages/engine/src") || spec.includes("/engine/src/")) report(file, "R5-plugin-public-entry", `deep engine source import not allowed: "${spec}"`);
      if (spec.startsWith(".")) {
        const allowed = resolve(dir, "src");
        const target = resolve(dirname(file), spec);
        if (target !== allowed && !target.startsWith(allowed + sep)) report(file, "R6-plugin-self-contained", `relative import escapes plugin src: "${spec}"`);
      }
    }
    if (/\bfrom\s+["'](?:\.\.\/)+engine\//.test(code)) report(file, "R5-plugin-public-entry", "relative import into engine source tree");
  }
}

const appDirs = existsSync(join(root, "apps")) ? readdirSync(join(root, "apps")).map((n) => join(root, "apps", n)) : [];
let appFiles = 0;
for (const dir of appDirs) {
  for (const file of walk(join(dir, "src"))) {
    stats.files += 1;
    appFiles += 1;
    const code = stripComments(readFileSync(file, "utf8"));
    for (const spec of specifiers(code)) {
      stats.imports += 1;
      if (spec.startsWith("@dredge3d/engine/")) report(file, "R7-apps-public-entry", `apps may only import "@dredge3d/engine", not "${spec}"`);
    }
  }
}

if (violations.length) {
  console.error(`dep-scan: ${violations.length} violation(s) in ${stats.files} files`);
  for (const v of violations) console.error("  ✗ " + v);
  process.exit(1);
}
console.log(`dep-scan: OK — ${stats.files} files / ${stats.imports} imports; engine=${relative(root, engineSrc).replaceAll(sep, "/")}, plugins=${pluginDirs.length} (${pluginFiles} files), apps=${appDirs.length} (${appFiles} files); 0 violations`);
