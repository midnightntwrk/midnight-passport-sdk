#!/usr/bin/env node
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED, PLATFORM_NEUTRAL, SCOPE } from './dependency-graph.mjs';
import { parseJson } from './json.mjs';

// Matches static imports, re-exports, side-effect imports, require(), and
// dynamic import() — with ', ", or ` around the specifier.
const IMPORT_RE =
  /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`](@midnight-ntwrk\/mn-passport-[^'"`/]+)/g;
const SPECIFIER_RE = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`]([^'"`]+)['"`]/g;
// Ambient global declarations bypass import scanning, so they are gated by
// an explicit allowlist: only cross-platform standards may be assumed.
const GLOBAL_DECLARATION_RE = /declare\s+(?:const|var|let|function)\s+(\w+)/g;
const ALLOWED_GLOBALS = new Set(['crypto']);

/** @param {string} dir @returns {string[]} */
function sourceFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(entry)) out.push(path);
  }
  return out;
}

/** @param {string} root @returns {{ violations: string[], linted: string[] }} */
export function lintWorkspace(root) {
  const packagesDir = join(root, 'packages');
  /** @type {string[]} */
  const violations = [];
  /** @type {string[]} */
  const linted = [];

  /** @type {string[]} */
  let dirs;
  try {
    dirs = readdirSync(packagesDir)
      .filter((dir) => statSync(join(packagesDir, dir)).isDirectory())
      .sort();
  } catch {
    return { violations, linted }; // A workspace with no packages/ has nothing to lint.
  }

  for (const pkg of dirs) {
    const allowed = ALLOWED[pkg];
    if (!allowed) {
      violations.push(
        `packages/${pkg}: "${pkg}" is not in the graph — add it to scripts/dependency-graph.mjs deliberately (architecture, Dependency rules).`,
      );
      continue;
    }
    const srcDir = join(packagesDir, pkg, 'src');
    /** @type {string[]} */
    let files;
    try {
      files = sourceFiles(srcDir);
    } catch {
      violations.push(
        `packages/${pkg}: "${pkg}" has no src/ to lint (architecture, Dependency rules).`,
      );
      continue;
    }
    linted.push(pkg);

    const allowedNames = new Set(allowed.map((dep) => SCOPE + dep));
    for (const file of files) {
      const where = relative(root, file);
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(IMPORT_RE)) {
        const target = match[1] ?? '';
        if (!allowedNames.has(target)) {
          violations.push(
            `${where}: "${pkg}" must not import "${target}" (architecture, Dependency rules).`,
          );
        }
      }
      if (PLATFORM_NEUTRAL.has(pkg)) {
        for (const match of text.matchAll(SPECIFIER_RE)) {
          if (!isBuiltin(match[1] ?? '')) continue;
          violations.push(
            `${where}: "${pkg}" must not import "${match[1] ?? ''}" — it ships to browser/PWA bundles (architecture, Dependency rules).`,
          );
        }
        for (const match of text.matchAll(GLOBAL_DECLARATION_RE)) {
          const name = match[1] ?? '';
          if (!ALLOWED_GLOBALS.has(name)) {
            violations.push(
              `${where}: "${pkg}" declares ambient global "${name}" — only allowlisted cross-platform globals are permitted (architecture, Dependency rules).`,
            );
          }
        }
      }
    }
  }
  return { violations, linted };
}

/**
 * An example may import a Passport package only through an entry of its `exports`, and no
 * relative path may leave the example.
 * @param {string} root @returns {string[]}
 */
export function lintExamples(root) {
  /** @type {string[]} */
  const violations = [];
  /** @type {string[]} */
  let examples;
  try {
    examples = readdirSync(join(root, 'examples')).filter((dir) =>
      statSync(join(root, 'examples', dir)).isDirectory(),
    );
  } catch {
    return violations; // A workspace with no examples/ has nothing to lint.
  }
  for (const example of examples) {
    const base = join(root, 'examples', example);
    for (const file of sourceFiles(join(base, 'src'))) {
      const where = relative(root, file);
      for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER_RE)) {
        const specifier = match[1] ?? '';
        if (specifier.startsWith('.')) {
          // `resolve` does not follow links, and pnpm links each package into `node_modules`.
          const linked = specifier.split('/').includes('node_modules');
          if (linked || !resolve(dirname(file), specifier).startsWith(base + sep)) {
            violations.push(`${where}: "${specifier}" leaves the example.`);
          }
          continue;
        }
        if (!specifier.startsWith(SCOPE)) continue;
        const [name = '', ...rest] = specifier.slice(SCOPE.length).split('/');
        const subpath = rest.length === 0 ? '.' : `./${rest.join('/')}`;
        /** @type {{ exports?: Record<string, unknown> }} */
        let manifest = {};
        try {
          manifest = /** @type {typeof manifest} */ (
            parseJson(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'))
          );
        } catch {
          // An unknown package has no entry points.
        }
        if (!Object.hasOwn(manifest.exports ?? {}, subpath)) {
          violations.push(`${where}: "${specifier}" is not a published entry point.`);
        }
      }
    }
  }
  return violations;
}

// import.meta.main may be absent on Node 22, so compare the entry path.
const entry = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (entry && entry === realpathSync(fileURLToPath(import.meta.url))) {
  const { violations: own, linted } = lintWorkspace(process.cwd());
  const violations = [...own, ...lintExamples(process.cwd())];
  if (violations.length > 0) {
    for (const v of violations) console.error(`Boundary violation — ${v}`);
    process.exit(1);
  }
  console.log(
    `Dependency boundaries respected across ${linted.length} package(s) (architecture, Dependency rules).`,
  );
}
