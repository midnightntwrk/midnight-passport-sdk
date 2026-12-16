import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from '../scripts/bundle-packages.mjs';
import { parseJson } from '../scripts/json.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// Without a pin, corepack fetches the newest pnpm, and that release can be under the cooldown.
const { packageManager, devDependencies } =
  /** @type {{ packageManager: string, devDependencies: { '@midnightntwrk/midnight-js': string } }} */ (
    parseJson(readFileSync(join(root, 'package.json'), 'utf8'))
  );
const sdk = /** @type {{exports:Record<string,unknown>}} */ (
  parseJson(readFileSync(join(root, 'passport/package.json'), 'utf8'))
);
const PACKED = ['passport', 'tests/fixtures/consumer-probe'];
/** @param {string} file @param {RegExp} pattern @returns {string} */
const rootSetting = (file, pattern) => {
  const value = pattern.exec(readFileSync(join(root, file), 'utf8'))?.[1];
  if (value === undefined) throw new Error(`${file} has no ${String(pattern)}`);
  return value;
};
// The apps resolve fresh versions, so they take the root cooldown too.
const AGE_MINUTES = Number(rootSetting('pnpm-workspace.yaml', /^minimumReleaseAge:\s*(\d+)\s*$/m));
const NPM_AGE_DAYS = rootSetting('.npmrc', /^min-release-age\s*=\s*(\d+)\s*$/m);
const MIDNIGHT_JS = {
  '@midnightntwrk/midnight-js': devDependencies['@midnightntwrk/midnight-js'],
};
const INSTALL = {
  npm: ['install', '--ignore-scripts', '--no-audit', '--no-fund'],
  pnpm: ['install', '--ignore-scripts'],
  bun: ['install', '--ignore-scripts'],
};

// A sync call blocks the test timeout, so each command has its own.
/** @param {string} cmd @param {string[]} args @param {string} cwd */
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 5 * 60_000 });

/** @param {string} cmd */
const installed = (cmd) => {
  try {
    run(cmd, ['--version'], root);
    return true;
  } catch {
    return false;
  }
};

/** @param {string} dir @returns {string | undefined} */
const versionAt = (dir) =>
  existsSync(join(dir, 'package.json'))
    ? /** @type {{ version?: string }} */ (
        parseJson(readFileSync(join(dir, 'package.json'), 'utf8'))
      ).version
    : undefined;

// Counts real `effect` folders only: a symlink points at a folder counted elsewhere.
/** @param {string} modules @param {string[]} versions */
const effectCopies = (modules, versions = []) => {
  if (!existsSync(modules)) return versions;
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(modules, entry.name);
    if (entry.name === '.pnpm' || entry.name === '.bun') {
      for (const id of readdirSync(path)) effectCopies(join(path, id, 'node_modules'), versions);
    } else if (entry.name.startsWith('@')) {
      for (const pkg of readdirSync(path)) effectCopies(join(path, pkg, 'node_modules'), versions);
    } else {
      if (entry.name === 'effect') versions.push(versionAt(path) ?? '?');
      effectCopies(join(path, 'node_modules'), versions);
    }
  }
  return versions;
};

test(
  'the packed SDK installs next to midnight-js with one Effect 3 copy',
  {
    skip: process.env.PASSPORT_CONSUMER_SMOKE !== '1' && 'set PASSPORT_CONSUMER_SMOKE=1',
    timeout: 30 * 60_000,
  },
  async (t) => {
    // Each run installs three dependency trees. SMOKE_TMPDIR can move them off a RAM disk.
    const scratch = mkdtempSync(join(process.env.SMOKE_TMPDIR ?? tmpdir(), 'mn-passport-smoke-'));
    try {
      await bundle('tests/fixtures/consumer-probe');
      /** @type {Record<string, string>} */
      const tarballs = {};
      for (const dir of PACKED) {
        if (dir === 'passport' && process.env.PASSPORT_ARCHIVE) {
          tarballs['@midnightntwrk/passport'] = 'file:' + process.env.PASSPORT_ARCHIVE;
          continue;
        }
        const packed = /** @type {{ name: string, filename: string }} */ (
          parseJson(run('pnpm', ['pack', '--pack-destination', scratch, '--json'], join(root, dir)))
        );
        tarballs[packed.name] = `file:${packed.filename}`;
      }

      for (const [manager, args] of Object.entries(INSTALL)) {
        await t.test(
          manager,
          { skip: manager === 'bun' && !installed(manager) && 'bun is not installed' },
          () => {
            const app = join(scratch, manager);
            mkdirSync(app);
            const manifest = {
              name: 'app',
              private: true,
              type: 'module',
              packageManager,
              dependencies: { ...tarballs, ...MIDNIGHT_JS },
            };
            writeFileSync(join(app, 'package.json'), JSON.stringify(manifest, null, 2));
            writeFileSync(
              join(app, 'pnpm-workspace.yaml'),
              JSON.stringify({ minimumReleaseAge: AGE_MINUTES }),
            );
            writeFileSync(join(app, '.npmrc'), `min-release-age=${NPM_AGE_DAYS}\n`);
            // Bun reads the age in seconds.
            writeFileSync(
              join(app, 'bunfig.toml'),
              `[install]\nminimumReleaseAge = ${String(AGE_MINUTES * 60)}\n`,
            );
            run(manager, args, app);

            // Resolve from Passport itself, including nested and isolated installs.
            const script =
              "import {createRequire} from 'node:module'; import assert from 'node:assert/strict';" +
              "const resolve = createRequire(import.meta.resolve('@midnightntwrk/passport/adapters/names')).resolve;" +
              "assert.throws(() => resolve('@midnames/sdk'), {code:'MODULE_NOT_FOUND'});" +
              Object.keys(sdk.exports)
                .map((path) => `await import('@midnightntwrk/passport${path.slice(1)}');`)
                .join('') +
              "const { probe } = await import('mn-passport-consumer-probe');" +
              'console.log(await probe());';
            assert.equal(run('node', ['--input-type=module', '-e', script], app).trim(), 'promise');

            const copies = effectCopies(join(app, 'node_modules'));
            assert.deepEqual(
              copies.filter((v) => v.startsWith('3.')).length,
              1,
              `effect copies: ${copies.join(', ')}`,
            );
            assert.doesNotMatch(versionAt(join(app, 'node_modules/effect')) ?? 'none', /^4\./);
          },
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
