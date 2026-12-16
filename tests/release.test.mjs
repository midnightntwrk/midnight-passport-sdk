import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { releaseMode, publishTag } from '../scripts/release.mjs';

const canary = '0.0.0-canary.123.aabbccddeeff';
const registry = {
  'dist-tags': { latest: '0.1.0' },
  versions: { '0.1.0': { dist: { integrity: 'sha512-example' } } },
};

test('a pending changeset cannot give the first canary the latest tag', () => {
  assert.equal(releaseMode('0.0.0', undefined, undefined, false), 'none');
  assert.equal(releaseMode('0.1.0', undefined, '0.1.0', false), 'canary');
  assert.throws(() => publishTag('canary', canary, 'hash', undefined), /default version/);
  assert.equal(publishTag('canary', canary, 'hash', registry), 'canary');
  assert.throws(() => publishTag('stable', canary, 'hash', registry), /stable version/);
});

test('the reserved package accepts canaries and approved betas without moving latest', () => {
  const latest = '0.0.0-reserved.0';
  const reserved = { 'dist-tags': { latest }, versions: {} };
  const beta = '0.1.0-beta.0';
  assert.equal(releaseMode('0.0.0', undefined, latest, true), 'canary');
  assert.equal(publishTag('canary', canary, 'hash', reserved), 'canary');
  assert.equal(releaseMode(beta, '0.0.0', undefined, true), 'beta');
  assert.equal(releaseMode(beta, beta, undefined, true), 'none');
  assert.equal(releaseMode('0.1.0', beta, undefined, true), 'none');
  assert.equal(releaseMode('0.1.0', beta, undefined, false), 'stable');
  assert.equal(publishTag('beta', beta, 'hash', reserved), 'beta');
  assert.throws(() => publishTag('stable', beta, 'hash', reserved), /stable version/);
  assert.throws(() => publishTag('beta', '0.1.0', 'hash', reserved), /beta version/);
  assert.throws(() => publishTag('beta', beta, 'hash', undefined), /default version/);
});

test('only a stable version bump can release to latest', () => {
  assert.equal(releaseMode('0.1.0', '0.1.0', undefined, false), 'none');
  assert.equal(releaseMode('0.2.0-rc.0', '0.1.0', undefined, false), 'none');
  assert.equal(releaseMode('0.1.0', '0.0.0', undefined, false), 'stable');
  assert.equal(publishTag('stable', '0.1.0', 'hash', undefined), 'latest');
  assert.throws(() => publishTag('stable', '0.0.0', 'hash', undefined), /stable version/);
});

test('a retry skips an existing version only for identical bytes', () => {
  assert.equal(publishTag('stable', '0.1.0', 'sha512-example', registry), undefined);
  assert.throws(() => publishTag('stable', '0.1.0', 'other', registry), /different bytes/);
});

test('only the isolated publish job may request an npm identity', () => {
  const workflow = readFileSync(new URL('../.github/workflows/cd.yml', import.meta.url), 'utf8');
  const publish = workflow.split('\n  publish:')[1]?.split('\n  release:')[0] ?? '';
  assert.equal(workflow.match(/id-token: write/g)?.length, 1);
  assert.match(publish, /id-token: write/);
  assert.match(publish, /needs: \[version, build\]/);
  assert.match(publish, /environment: npm-publish-.*mode == 'canary' && 'canary' \|\| 'stable'/);
  assert.doesNotMatch(publish, /pnpm|npm install|secrets\./);
  assert.doesNotMatch(workflow, /NODE_AUTH_TOKEN|NPM_TOKEN/);
});
