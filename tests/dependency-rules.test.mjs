// Guards the dependency rules (docs/architecture.md, "Dependency rules") at
// the manifest and project-reference level. The workspace is empty after the
// reset, so the fixtures prove that the check still rejects forbidden edges
// once packages are added.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED, NEVER_REACHES, SCOPE } from '../scripts/dependency-graph.mjs';
import { checkWorkspace, reachable } from '../scripts/dependency-rules.mjs';

/** @type {string[]} */
const fixtures = [];
after(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/**
 * Writes a fixture workspace: each package lists its SDK dependencies and dev
 * dependencies, and its project references (by default the dependencies).
 * @param {Record<string, { deps?: string[], devDeps?: string[], refs?: string[], name?: string }>} packages
 * @returns {string}
 */
function workspace(packages) {
  const root = mkdtempSync(join(tmpdir(), 'mn-passport-deps-'));
  fixtures.push(root);
  for (const [dir, { deps = [], devDeps = [], refs = deps, name = SCOPE + dir }] of Object.entries(
    packages,
  )) {
    mkdirSync(join(root, 'packages', dir), { recursive: true });
    const scoped = (/** @type {string[]} */ list) =>
      Object.fromEntries(list.map((dep) => [SCOPE + dep, 'workspace:*']));
    writeFileSync(
      join(root, 'packages', dir, 'package.json'),
      JSON.stringify({ name, dependencies: scoped(deps), devDependencies: scoped(devDeps) }),
    );
    const references = refs.map((ref) => ({ path: `../${ref}` }));
    writeFileSync(join(root, 'packages', dir, 'tsconfig.json'), JSON.stringify({ references }));
  }
  return root;
}

test('the repository workspace respects the dependency rules', () => {
  assert.deepEqual(checkWorkspace(fileURLToPath(new URL('..', import.meta.url))), []);
});

test('the graph itself keeps connect, agent, ecosystems, and dev away from forbidden packages', () => {
  const edges = new Map(Object.entries(ALLOWED).map(([pkg, deps]) => [pkg, new Set(deps)]));
  for (const [pkg, forbidden] of Object.entries(NEVER_REACHES)) {
    const reached = [...reachable(edges, pkg)].filter((target) => forbidden.includes(target));
    assert.deepEqual(reached, [], `"${pkg}" reaches ${reached.join(', ')} in the graph`);
  }
});

test('a workspace with permitted edges passes', () => {
  const root = workspace({
    protocol: {},
    contract: {},
    core: { deps: ['contract', 'protocol'] },
    owner: { deps: ['core', 'contract', 'protocol'] },
    connect: { deps: ['core', 'protocol'] },
    'adapter-recovery': { deps: ['owner'] },
  });
  assert.deepEqual(checkWorkspace(root), []);
});

test('connect depending on owner is rejected, in the manifest and the reference', () => {
  const root = workspace({ owner: {}, connect: { deps: ['owner'] } });
  const violations = checkWorkspace(root);
  assert.ok(violations.some((v) => v.startsWith('"connect" must not depend on "owner"')));
  assert.ok(violations.some((v) => v.startsWith('"connect" must not reference "owner"')));
  assert.ok(violations.some((v) => v.startsWith('"connect" reaches "owner"')));
});

test('a transitive path from agent to owner is rejected', () => {
  const root = workspace({ owner: {}, core: { deps: ['owner'] }, agent: { deps: ['core'] } });
  const violations = checkWorkspace(root);
  assert.ok(violations.some((v) => v.startsWith('"core" must not depend on "owner"')));
  assert.ok(violations.some((v) => v.startsWith('"agent" reaches "owner"')));
});

test('a project reference must mirror a dependency', () => {
  const root = workspace({
    protocol: {},
    contract: {},
    core: { deps: ['contract'], refs: ['contract', 'protocol'] },
  });
  assert.deepEqual(checkWorkspace(root), [
    '"core" references "protocol" without depending on it (architecture, Dependency rules).',
  ]);
});

test('an unknown or misnamed package is rejected', () => {
  const root = workspace({ onboard: {}, protocol: { name: '@other/protocol' } });
  const violations = checkWorkspace(root);
  assert.ok(violations.some((v) => v.startsWith('"onboard" is not in the graph')));
  assert.ok(violations.some((v) => v.startsWith('"protocol" must be named')));
});

test('an adapter, connect or agent may take dev for its tests, but no package may ship it', () => {
  const root = workspace({
    dev: {},
    'adapter-indexer': { devDeps: ['dev'] },
    'adapter-broadcast': { deps: ['dev'] },
    connect: { devDeps: ['dev'], refs: [] },
    agent: { deps: ['dev'], refs: [] },
    owner: { devDeps: ['dev'], refs: [] },
  });
  const violations = checkWorkspace(root);
  assert.ok(!violations.some((v) => v.startsWith('"adapter-indexer"')));
  assert.ok(!violations.some((v) => v.startsWith('"connect"')));
  assert.ok(violations.some((v) => v.startsWith('"adapter-broadcast" must not depend on "dev"')));
  assert.ok(violations.some((v) => v.startsWith('"agent" must not depend on "dev"')));
  assert.ok(violations.some((v) => v.startsWith('"owner" must not depend on "dev"')));
});
