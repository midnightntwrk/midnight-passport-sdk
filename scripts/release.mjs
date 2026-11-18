#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseJson } from './json.mjs';

const SCOPE = '@midnight-ntwrk/mn-passport-';
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

const USAGE = `Usage: node scripts/release.mjs <command>
  prepare <version>   Set <version> on every public package and add its changelog entry.
  tag                 On the merged release commit: make the signed tag v<version>.
  verify-tag          In CI, on a tag run: the tag is signed, on main, and matches the packages.
  pack <out>          Build twice from clean, pack, compare, and write <out>/SHA256SUMS.
  compare <a> <b>     Compare two SHA256SUMS files.
  publish <out>       In CI only: publish the tarballs in <out> with provenance.`;

/** @typedef {{ dir: string, name: string, version: string, deps: string[] }} Pkg */
/** @typedef {{ name: string, version: string, private?: boolean, dependencies?: Record<string, string> }} Manifest */

/** @param {string} file */
const readManifest = (file) => /** @type {Manifest} */ (parseJson(readFileSync(file, 'utf8')));

/**
 * @param {string} root
 * @returns {Pkg[]}
 */
export function publicPackages(root) {
  const base = join(root, 'packages');
  /** @type {Pkg[]} */
  const found = [];
  for (const dir of readdirSync(base).sort()) {
    const file = join(base, dir, 'package.json');
    if (!existsSync(file)) continue;
    const manifest = readManifest(file);
    if (manifest.private === true) continue;
    const deps = Object.keys(manifest.dependencies ?? {});
    found.push({ dir, name: manifest.name, version: manifest.version, deps });
  }
  return found;
}

/** @param {string} version */
export function checkVersion(version) {
  if (!SEMVER.test(version)) throw new Error(`"${version}" is not a semver version`);
  return version;
}

/** npm needs an explicit dist-tag for a pre-release, or it moves `latest`. */
export function distTag(/** @type {string} */ version) {
  return checkVersion(version).includes('-') ? 'next' : 'latest';
}

/**
 * Dependencies first, so a consumer never resolves a version that is not on npm yet.
 * @param {Pkg[]} packages
 */
export function publishOrder(packages) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  /** @type {Pkg[]} */
  const order = [];
  const done = new Set();
  const visiting = new Set();
  /** @param {Pkg} pkg */
  const visit = (pkg) => {
    if (done.has(pkg.name)) return;
    if (visiting.has(pkg.name)) throw new Error(`dependency cycle at ${pkg.name}`);
    visiting.add(pkg.name);
    for (const dep of pkg.deps.filter((d) => d.startsWith(SCOPE))) {
      const target = byName.get(dep);
      if (!target) throw new Error(`${pkg.name} depends on ${dep}, which is not published`);
      visit(target);
    }
    visiting.delete(pkg.name);
    done.add(pkg.name);
    order.push(pkg);
  };
  packages.forEach(visit);
  return order;
}

/**
 * @param {string} version
 * @param {string} date YYYY/MM/DD
 * @param {string[]} subjects
 */
export function renderEntry(version, date, subjects) {
  const body = subjects.length
    ? subjects.map((s) => `- ${s}`).join('\n')
    : 'No changes in this package.';
  return `## ${version} - ${date}\n\n${body}\n`;
}

/**
 * @param {string | undefined} current
 * @param {string} entry
 */
export function addEntry(current, entry) {
  if (!current) return `# Changelog\n\n${entry}`;
  const at = current.indexOf('\n## ');
  if (at === -1) return `${current.trimEnd()}\n\n${entry}`;
  return `${current.slice(0, at + 1)}${entry}\n${current.slice(at + 1)}`;
}

/**
 * @param {string} root
 * @param {string} version
 * @param {string} date
 * @param {(dir: string) => string[]} subjectsOf
 */
export function prepareFiles(root, version, date, subjectsOf) {
  checkVersion(version);
  for (const pkg of publicPackages(root)) {
    const dir = join(root, 'packages', pkg.dir);
    const manifestFile = join(dir, 'package.json');
    const manifest = readManifest(manifestFile);
    manifest.version = version;
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    const changelog = join(dir, 'CHANGELOG.md');
    const current = existsSync(changelog) ? readFileSync(changelog, 'utf8') : undefined;
    writeFileSync(changelog, addEntry(current, renderEntry(version, date, subjectsOf(pkg.dir))));
  }
}

/**
 * Replaces each `workspace:` range with the range that pnpm would publish.
 * @param {Record<string, string>} deps
 * @param {Map<string, string>} versions package name to version
 */
export function pinWorkspaceRanges(deps, versions) {
  return Object.fromEntries(
    Object.entries(deps).map(([name, range]) => {
      if (!range.startsWith('workspace:')) return [name, range];
      const version = versions.get(name);
      if (!version) throw new Error(`${name} is not a public workspace package`);
      const spec = range.slice('workspace:'.length);
      if (spec === '*') return [name, version];
      if (spec === '^' || spec === '~') return [name, `${spec}${version}`];
      return [name, spec];
    }),
  );
}

/**
 * Returns one line for each file whose hash differs or is missing.
 * @param {string} a
 * @param {string} b
 */
export function compareSums(a, b) {
  /** @param {string} text */
  const parse = (text) =>
    new Map(
      text
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => {
          const [hash = '', file = ''] = l.trim().split(/\s+/);
          return [file, hash];
        }),
    );
  const left = parse(a);
  const right = parse(b);
  const files = [...new Set([...left.keys(), ...right.keys()])].sort();
  return files
    .filter((f) => left.get(f) !== right.get(f))
    .map((f) => `${f}: ${left.get(f) ?? 'missing'} != ${right.get(f) ?? 'missing'}`);
}

/**
 * Returns why a publish must not run, or `undefined` when it may.
 * @param {Record<string, string | undefined>} env
 */
export function publishBlocker(env) {
  if (env.GITHUB_ACTIONS !== 'true') return 'publish runs only in the GitHub Actions release job';
  // Without a secret, setup-node sets this placeholder.
  if (!env.NODE_AUTH_TOKEN || /^X{5}(-X{5}){3}$/.test(env.NODE_AUTH_TOKEN)) {
    return 'NODE_AUTH_TOKEN is not set';
  }
  return undefined;
}

/**
 * @param {{ annotated: boolean, verified: boolean, sameCommit: boolean, onMain: boolean, tag: string, versions: string[] }} facts
 * @returns {string[]}
 */
export function tagProblems({ annotated, verified, sameCommit, onMain, tag, versions }) {
  const problems = [];
  if (!tag.startsWith('v') || !SEMVER.test(tag.slice(1))) problems.push(`${tag} is not v<semver>`);
  if (!annotated) problems.push(`${tag} is not an annotated tag`);
  if (!verified) problems.push(`GitHub does not show ${tag} as verified (signed)`);
  if (!sameCommit) problems.push(`${tag} does not point at the commit of this run`);
  if (!onMain) problems.push(`the commit of ${tag} is not on main`);
  const wrong = versions.filter((v) => `v${v}` !== tag);
  if (wrong.length)
    problems.push(`package versions ${[...new Set(wrong)].join(', ')} do not match ${tag}`);
  return problems;
}

/** pnpm and npm name a tarball this way. */
const tarball = (/** @type {Pkg} */ pkg) =>
  `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`;

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} [cwd]
 */
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Logs go to stderr, so stdout stays for results. */
const runLoud = (
  /** @type {string} */ cmd,
  /** @type {string[]} */ args,
  /** @type {string} */ cwd,
) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 2, 2] });

/** @param {string} root */
function requireCleanTree(root) {
  if (run('git', ['status', '--porcelain'], root)) throw new Error('the working tree is not clean');
}

/** @param {string} root */
function sumsOf(root) {
  const out = join(root, 'release-out');
  return readdirSync(out)
    .filter((f) => f.endsWith('.tgz'))
    .sort()
    .map(
      (f) =>
        `${createHash('sha256')
          .update(readFileSync(join(out, f)))
          .digest('hex')}  ${f}`,
    )
    .join('\n')
    .concat('\n');
}

/**
 * A fresh tree from the commit, so no local file can reach a tarball.
 * @param {string} root
 */
function cleanBuild(root) {
  const tree = mkdtempSync(join(tmpdir(), 'mn-passport-release-'));
  const archive = `${tree}.tar`;
  run('git', ['archive', '--format=tar', '-o', archive, 'HEAD'], root);
  run('tar', ['-xf', archive, '-C', tree]);
  runLoud('pnpm', ['install', '--frozen-lockfile'], tree);
  runLoud('pnpm', ['run', 'build'], tree);
  const packages = publicPackages(tree);
  // pnpm pack writes resolved workspace ranges in a random key order. Ranges resolved before the pack keep it stable.
  const versions = new Map(packages.map((p) => [p.name, p.version]));
  for (const pkg of packages) {
    const file = join(tree, 'packages', pkg.dir, 'package.json');
    const manifest = readManifest(file);
    if (manifest.dependencies) {
      manifest.dependencies = pinWorkspaceRanges(manifest.dependencies, versions);
    }
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  for (const pkg of packages) {
    const out = join(tree, 'release-out');
    runLoud('pnpm', ['pack', '--pack-destination', out], join(tree, 'packages', pkg.dir));
  }
  const sums = sumsOf(tree);
  if (sums.trim().split('\n').length !== packages.length) {
    throw new Error(`expected ${packages.length} tarballs in ${tree}`);
  }
  return { tree, archive, sums };
}

/**
 * @param {string} root
 * @param {string} out
 */
function pack(root, out) {
  const a = cleanBuild(root);
  const b = cleanBuild(root);
  const diffs = compareSums(a.sums, b.sums);
  if (diffs.length) throw new Error(`two clean builds differ:\n${diffs.join('\n')}`);
  mkdirSync(out, { recursive: true });
  for (const line of a.sums.trim().split('\n')) {
    const file = line.split(/\s+/)[1] ?? '';
    copyFileSync(join(a.tree, 'release-out', file), join(out, file));
  }
  writeFileSync(join(out, 'SHA256SUMS'), a.sums);
  for (const path of [a.tree, a.archive, b.tree, b.archive])
    rmSync(path, { recursive: true, force: true });
  process.stdout.write(a.sums);
}

/**
 * Only the fields that the tag check reads, from the ref and the tag endpoints.
 * @typedef {{ object?: { type?: string, sha?: string }, verification?: { verified?: boolean } }} GitObject
 */

/**
 * @param {string} repo owner/name
 * @param {string} path
 * @returns {Promise<GitObject>}
 */
async function github(repo, path) {
  if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN is required to verify a tag');
  const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${process.env.GH_TOKEN}`,
    },
  });
  if (!response.ok) throw new Error(`GitHub API ${path}: ${response.status}`);
  return /** @type {Promise<GitObject>} */ (response.json());
}

/** @param {string} root */
async function verifyTag(root) {
  if (process.env.GITHUB_REF_TYPE !== 'tag') throw new Error('start the release run on a tag');
  const tag = process.env.GITHUB_REF_NAME ?? '';
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const ref = await github(repo, `git/ref/tags/${encodeURIComponent(tag)}`);
  const annotated = ref.object?.type === 'tag' && !!ref.object.sha;
  const object =
    annotated && ref.object?.sha ? await github(repo, `git/tags/${ref.object?.sha}`) : undefined;
  // The tag job checks out full history without saving credentials.
  let onMain = true;
  try {
    run('git', ['merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main'], root);
  } catch {
    onMain = false;
  }
  const versions = publicPackages(root).map((p) => p.version);
  const problems = tagProblems({
    annotated,
    verified: object?.verification?.verified === true,
    sameCommit: Boolean(object?.object?.sha) && object?.object?.sha === process.env.GITHUB_SHA,
    onMain,
    tag,
    versions,
  });
  if (problems.length) throw new Error(problems.join('\n'));
}

/** @param {string} root */
function tag(root) {
  requireCleanTree(root);
  const versions = [...new Set(publicPackages(root).map((p) => p.version))];
  if (versions.length !== 1)
    throw new Error(`public packages have versions ${versions.join(', ')}; run prepare`);
  const version = checkVersion(versions[0] ?? '');
  for (const pkg of publicPackages(root)) {
    const file = join(root, 'packages', pkg.dir, 'CHANGELOG.md');
    if (!existsSync(file) || !readFileSync(file, 'utf8').includes(`\n## ${version} - `)) {
      throw new Error(`${pkg.dir}/CHANGELOG.md has no entry for ${version}`);
    }
  }
  const name = `v${version}`;
  execFileSync('git', ['tag', '--sign', '--annotate', name, '--message', `Release ${version}`], {
    cwd: root,
    stdio: 'inherit',
  });
  process.stdout.write(`Made ${name}. Push it yourself: git push origin ${name}\n`);
}

/**
 * @param {string} root
 * @param {string} out
 */
function publish(root, out) {
  const blocker = publishBlocker(process.env);
  if (blocker) throw new Error(blocker);
  for (const pkg of publishOrder(publicPackages(root))) {
    const file = join(out, tarball(pkg));
    if (!existsSync(file)) throw new Error(`missing ${file}`);
    let published = '';
    try {
      published = run('npm', ['view', `${pkg.name}@${pkg.version}`, 'version']);
    } catch {
      // npm view fails with E404 for a version that is not on npm yet.
    }
    if (published === pkg.version) {
      process.stderr.write(`${pkg.name}@${pkg.version} is on npm already; skipped\n`);
      continue;
    }
    const args = [
      file,
      '--provenance',
      '--access',
      'public',
      '--ignore-scripts',
      '--tag',
      distTag(pkg.version),
    ];
    execFileSync('npm', ['publish', ...args], { stdio: 'inherit' });
  }
}

/** Subjects of the commits that touch the package since the last release tag. */
function subjectsSinceLastTag(/** @type {string} */ root) {
  let range = 'HEAD';
  try {
    range = `${run('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], root)}..HEAD`;
  } catch {
    // No release tag yet: take the full history.
  }
  return (/** @type {string} */ dir) =>
    run('git', ['log', '--no-merges', '--format=%s', range, '--', `packages/${dir}`], root)
      .split('\n')
      .filter(Boolean);
}

/** @param {string[]} argv */
async function main([command, arg, arg2]) {
  const root = resolve('.');
  switch (command) {
    case 'prepare': {
      requireCleanTree(root);
      const now = new Date();
      const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
      const date = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())}`;
      prepareFiles(root, checkVersion(arg ?? ''), date, subjectsSinceLastTag(root));
      process.stdout.write('Review the changes, commit them, and merge by PR. Then run: tag\n');
      return;
    }
    case 'tag':
      return tag(root);
    case 'verify-tag':
      return verifyTag(root);
    case 'pack':
      return pack(root, resolve(arg ?? 'release-out'));
    case 'compare': {
      const diffs = compareSums(readFileSync(arg ?? '', 'utf8'), readFileSync(arg2 ?? '', 'utf8'));
      if (diffs.length) throw new Error(`hashes differ:\n${diffs.join('\n')}`);
      return;
    }
    case 'publish':
      return publish(root, resolve(arg ?? 'release-out'));
    default:
      throw new Error(USAGE);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((/** @type {unknown} */ error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
