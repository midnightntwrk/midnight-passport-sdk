import { parseJson } from '../scripts/json.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addEntry,
  compareSums,
  distTag,
  pinWorkspaceRanges,
  checkVersion,
  prepareFiles,
  publicPackages,
  publishBlocker,
  publishOrder,
  renderEntry,
  tagProblems,
} from '../scripts/release.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const workflow = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');

test('the release workflow starts only from a manual dispatch', () => {
  const on = /^on:\n((?: {2}.*\n|\n)*)/m.exec(workflow)?.[1] ?? '';
  const triggers = [...on.matchAll(/^ {2}([\w-]+):/gm)].map((m) => m[1]);
  assert.deepEqual(triggers, ['workflow_dispatch']);
  assert.match(workflow, /dry_run:\n(?: {8}.*\n)*? {8}default: true\n/);
});

test('only the publish job can mint a provenance token', () => {
  assert.equal(workflow.match(/id-token: write/g)?.length, 1);
  const publishJob = workflow.slice(workflow.indexOf('\n  publish:'));
  assert.match(publishJob, /id-token: write/);
  assert.match(publishJob, /environment: npm-release/);
  assert.match(publishJob, /if: github\.ref_type == 'tag' && inputs\.dry_run == false/);
});

test('the publish job runs no dependency code next to the token', () => {
  const publishJob = workflow.slice(workflow.indexOf('\n  publish:'));
  assert.doesNotMatch(publishJob, /pnpm|corepack|release\.mjs pack/);
  assert.match(publishJob, /download-artifact@[0-9a-f]{40} /);
});

test('a branch run still packs and rebuilds after verify-tag is skipped', () => {
  for (const job of ['pack', 'rebuild']) {
    const body = workflow.slice(workflow.indexOf(`\n  ${job}:`) + 1).split(/\n {2}\S/)[0] ?? '';
    assert.match(body, /if: \$\{\{ !failure\(\) && !cancelled\(\) \}\}/, job);
  }
});

test('no job keeps the git token after checkout', () => {
  const checkouts = workflow.match(/uses: actions\/checkout@/g)?.length ?? 0;
  assert.equal(workflow.match(/persist-credentials: false/g)?.length, checkouts);
});

test('no run step expands an expression in the shell', () => {
  const lines = workflow.split('\n');
  let runIndent = -1;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    if (runIndent >= 0 && line.trim() && indent <= runIndent) runIndent = -1;
    const start = /^(\s*)(?:- )?run:/.exec(line);
    if (start) runIndent = (start[1] ?? '').length;
    if (runIndent >= 0) assert.doesNotMatch(line, /\$\{\{/, line);
  }
});

test('the release workflow takes Node from .nvmrc, and the rebuild reuses the exact pack Node', () => {
  const pins = [...workflow.matchAll(/node-version(?:-file)?:\s*(.+)/g)].map((m) => m[1]);
  assert.deepEqual(pins, ['.nvmrc', '.nvmrc', '${{ needs.pack.outputs.node }}', '.nvmrc']);
});

test('the release set is every public package, never a private one', () => {
  const packages = publicPackages(root);
  assert.ok(packages.length > 0);
  assert.ok(!packages.some((p) => p.dir === 'dev'));
  for (const { dir } of packages) {
    const manifest = /** @type {{ repository: unknown, files: string[] }} */ (
      parseJson(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'))
    );
    assert.deepEqual(
      manifest.repository,
      {
        type: 'git',
        url: 'git+https://github.com/midnightntwrk/midnight-passport-sdk.git',
        directory: `packages/${dir}`,
      },
      `${dir}: npm provenance needs the repository field`,
    );
    assert.ok(manifest.files.includes('CHANGELOG.md'), `${dir}: files must list CHANGELOG.md`);
  }
});

test('publish order puts each dependency first', () => {
  const order = publishOrder(publicPackages(root)).map((p) => p.dir);
  for (const pkg of publicPackages(root)) {
    for (const dep of pkg.deps) {
      const depDir = dep.replace('@midnight-ntwrk/mn-passport-', '');
      assert.ok(order.indexOf(depDir) < order.indexOf(pkg.dir), `${depDir} before ${pkg.dir}`);
    }
  }
});

test('publish order rejects a cycle and a dependency that is not published', () => {
  const pkg = (/** @type {string} */ name, /** @type {string[]} */ deps) => ({
    dir: name,
    name: `@midnight-ntwrk/mn-passport-${name}`,
    version: '1.0.0',
    deps: deps.map((d) => `@midnight-ntwrk/mn-passport-${d}`),
  });
  assert.throws(() => publishOrder([pkg('a', ['b']), pkg('b', ['a'])]), /cycle/);
  assert.throws(() => publishOrder([pkg('a', ['dev'])]), /not published/);
});

test('versions are strict semver, and a pre-release goes to the next dist-tag', () => {
  assert.equal(checkVersion('0.1.0-beta.0'), '0.1.0-beta.0');
  for (const bad of ['v1.0.0', '1.0', '01.0.0', '1.0.0-01', '1.0.0+build']) {
    assert.throws(() => checkVersion(bad), /semver/, bad);
  }
  assert.equal(distTag('0.1.0-beta.0'), 'next');
  assert.equal(distTag('1.0.0'), 'latest');
});

test('a changelog entry goes on top, under the title', () => {
  const first = addEntry(undefined, renderEntry('0.1.0', '2026/11/18', []));
  assert.equal(first, '# Changelog\n\n## 0.1.0 - 2026/11/18\n\nNo changes in this package.\n');
  const second = addEntry(first, renderEntry('0.2.0', '2026/12/01', ['feat: a', 'fix: b']));
  assert.equal(
    second,
    '# Changelog\n\n## 0.2.0 - 2026/12/01\n\n- feat: a\n- fix: b\n\n## 0.1.0 - 2026/11/18\n\nNo changes in this package.\n',
  );
});

test('prepare sets one version and writes one entry per public package', () => {
  const copy = mkdtempSync(join(tmpdir(), 'release-prepare-'));
  cpSync(join(root, 'packages'), join(copy, 'packages'), {
    recursive: true,
    filter: (src) => !/\/(node_modules|dist|dist-test)(\/|$)/.test(src),
  });
  prepareFiles(copy, '0.1.0-beta.0', '2026/11/18', (dir) => [`feat: ${dir}`]);
  for (const { dir, version } of publicPackages(copy)) {
    assert.equal(version, '0.1.0-beta.0');
    const changelog = readFileSync(join(copy, 'packages', dir, 'CHANGELOG.md'), 'utf8');
    assert.match(changelog, new RegExp(`## 0.1.0-beta.0 - 2026/11/18\n\n- feat: ${dir}\n`));
  }
  const dev = /** @type {{ version: string }} */ (
    parseJson(readFileSync(join(copy, 'packages/dev/package.json'), 'utf8'))
  );
  assert.equal(dev.version, '0.0.0');
  assert.throws(() => prepareFiles(copy, 'next', '2026/11/18', () => []), /semver/);
});

test('hash comparison names each file that differs or is missing', () => {
  const a = 'aaa  x.tgz\nbbb  y.tgz\n';
  assert.deepEqual(compareSums(a, a), []);
  assert.deepEqual(compareSums(a, 'aaa  x.tgz\nccc  y.tgz\n'), ['y.tgz: bbb != ccc']);
  assert.deepEqual(compareSums(a, 'aaa  x.tgz\n'), ['y.tgz: bbb != missing']);
});

test('publish refuses to run outside the release job or without a token', () => {
  assert.match(publishBlocker({}) ?? '', /GitHub Actions/);
  assert.match(publishBlocker({ GITHUB_ACTIONS: 'true' }) ?? '', /NODE_AUTH_TOKEN/);
  const placeholder = { GITHUB_ACTIONS: 'true', NODE_AUTH_TOKEN: 'XXXXX-XXXXX-XXXXX-XXXXX' };
  assert.match(publishBlocker(placeholder) ?? '', /NODE_AUTH_TOKEN/);
  assert.equal(publishBlocker({ GITHUB_ACTIONS: 'true', NODE_AUTH_TOKEN: 't' }), undefined);
});

test('a release tag must be v<semver>, signed, on this commit, on main, and match every package', () => {
  const good = { annotated: true, verified: true, sameCommit: true, onMain: true, tag: 'v1.0.0' };
  assert.deepEqual(tagProblems({ ...good, versions: ['1.0.0', '1.0.0'] }), []);
  const bad = tagProblems({
    annotated: false,
    verified: false,
    sameCommit: false,
    onMain: false,
    tag: 'v1.0.0',
    versions: ['1.0.0', '0.9.0'],
  });
  assert.equal(bad.length, 5);
  assert.match(bad.join('\n'), /0\.9\.0/);
  assert.match(tagProblems({ ...good, tag: 'release-1', versions: [] }).join(), /v<semver>/);
});

test('workspace ranges become the ranges pnpm publishes, in the same key order', () => {
  const versions = new Map([
    ['@midnight-ntwrk/mn-passport-core', '0.1.0'],
    ['@midnight-ntwrk/mn-passport-contract', '0.1.0'],
  ]);
  const deps = {
    '@midnight-ntwrk/mn-passport-core': 'workspace:*',
    effect: '4.1.3',
    '@midnight-ntwrk/mn-passport-contract': 'workspace:^',
  };
  const pinned = pinWorkspaceRanges(deps, versions);
  assert.deepEqual(Object.entries(pinned), [
    ['@midnight-ntwrk/mn-passport-core', '0.1.0'],
    ['effect', '4.1.3'],
    ['@midnight-ntwrk/mn-passport-contract', '^0.1.0'],
  ]);
  assert.throws(
    () => pinWorkspaceRanges({ '@midnight-ntwrk/mn-passport-dev': 'workspace:*' }, versions),
    /not a public workspace package/,
  );
});
