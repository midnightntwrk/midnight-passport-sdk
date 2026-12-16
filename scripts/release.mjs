// Runs with Node built-ins only. The OIDC job never installs dependencies.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseJson } from './json.mjs';

const name = '@midnightntwrk/passport';
const beta = /^\d+\.\d+\.\d+-beta\.\d+$/;
const stable = /^\d+\.\d+\.\d+$/;

/** @param {string} file */
function manifest(file) {
  const pkg = /** @type {{name:string,version:string,private?:boolean}} */ (
    parseJson(readFileSync(file, 'utf8'))
  );
  if (pkg.name !== name || pkg.private) throw new Error('Expected the public Passport package');
  return pkg.version;
}

/** @param {string} key */
function env(key) {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

/** @param {string} key @param {string} value */
function output(key, value) {
  appendFileSync(env('GITHUB_OUTPUT'), key + '=' + value + '\n');
}

/** @typedef {{ 'dist-tags': Record<string,string>, versions: Record<string,{dist:{integrity:string}}> }} Registry */
async function registry() {
  const response = await fetch('https://registry.npmjs.org/@midnightntwrk%2fpassport');
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error('npm registry lookup failed: ' + String(response.status));
  return /** @type {Registry} */ (await response.json());
}

// npm already has a default version on this reserved package.
/** @param {string | undefined} latest */
function hasDefault(latest) {
  return latest === '0.0.0-reserved.0' || stable.test(latest ?? '');
}

/** @param {string} version @param {string | undefined} previous @param {string | undefined} latest @param {boolean} prerelease */
export function releaseMode(version, previous, latest, prerelease) {
  if (previous === undefined) return hasDefault(latest) ? 'canary' : 'none';
  if (version === previous) return 'none';
  if (prerelease) return beta.test(version) ? 'beta' : 'none';
  return version !== '0.0.0' && stable.test(version) ? 'stable' : 'none';
}

async function plan() {
  const file = 'passport/package.json';
  const version = manifest(file);
  const { releases, changesets, preState } =
    /** @type {{releases:{name:string,type:string}[],changesets:unknown[],preState?:{mode:string}}} */ (
      parseJson(readFileSync(join(env('RUNNER_TEMP'), 'plan.json'), 'utf8'))
    );
  const prerelease = preState !== undefined;
  output('pending', String(changesets.length > 0));
  if (releases.some((pkg) => pkg.name === name && pkg.type !== 'none')) {
    // Never give a first-published canary the registry's default latest tag.
    output(
      'mode',
      releaseMode(version, undefined, (await registry())?.['dist-tags'].latest, prerelease),
    );
    return;
  }
  const before = env('BEFORE');
  // Changesets moves notes into .changeset/pre on a beta bump.
  const removed = execFileSync(
    'git',
    [
      'diff',
      '--name-only',
      '--no-renames',
      '--diff-filter=D',
      before,
      'HEAD',
      '--',
      '.changeset/*.md',
    ],
    { encoding: 'utf8' },
  );
  if (changesets.length || !removed) return output('mode', 'none');
  const previous = /** @type {{version:string}} */ (
    parseJson(execFileSync('git', ['show', before + ':' + file], { encoding: 'utf8' }))
  );
  output('mode', releaseMode(version, previous.version, undefined, prerelease));
}

/** @param {string} mode @param {string} version @param {string} integrity @param {Registry|undefined} metadata */
export function publishTag(mode, version, integrity, metadata) {
  if (mode === 'canary' || mode === 'beta') {
    if (!hasDefault(metadata?.['dist-tags'].latest)) throw new Error('Missing npm default version');
    const pattern = mode === 'beta' ? beta : /^0\.0\.0-canary\.\d+\.[a-f0-9]{12}$/;
    if (!pattern.test(version)) throw new Error('Expected a ' + mode + ' version');
  } else if (mode !== 'stable' || !stable.test(version) || version === '0.0.0')
    throw new Error('Expected a stable version');
  const existing = metadata?.versions[version];
  if (existing) {
    if (existing.dist.integrity !== integrity)
      throw new Error('Published version has different bytes');
    return undefined;
  }
  return mode === 'stable' ? 'latest' : mode;
}

async function publish() {
  if (
    env('GITHUB_REF') !== 'refs/heads/main' ||
    env('GITHUB_REPOSITORY') !== 'midnightntwrk/midnight-passport-sdk'
  )
    throw new Error('Publish only from Passport main');
  const mode = env('MODE');
  const version =
    mode !== 'canary'
      ? manifest('passport/package.json')
      : `0.0.0-canary.${env('GITHUB_RUN_ID')}.${env('GITHUB_SHA').slice(0, 12)}`;
  const file = 'midnightntwrk-passport-' + version + '.tgz';
  const archive = join('release-out', 'primary', file);
  const bytes = readFileSync(archive);
  if (!bytes.equals(readFileSync(join('release-out', 'replica', file))))
    throw new Error('Clean builds differ');
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const tag = publishTag(mode, version, integrity, await registry());
  if (tag)
    execFileSync(
      'npm',
      ['publish', archive, '--ignore-scripts', '--provenance', '--access', 'public', '--tag', tag],
      { stdio: 'inherit' },
    );
  output('version', version);
  appendFileSync(env('GITHUB_STEP_SUMMARY'), `\n${name}@${version}  ${integrity}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'plan') await plan();
  else if (process.argv[2] === 'publish') await publish();
  else throw new Error('Expected plan or publish');
}
