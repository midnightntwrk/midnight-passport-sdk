import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_TAGS } from '@midnight-ntwrk/mn-passport-protocol';

// Wire bytes: a changed tag breaks every signature made with it. A new tag needs a registry row.
test('the domain tags are the registry strings', () => {
  assert.deepEqual(DOMAIN_TAGS, {
    grantRequest: 'midnight:passport:grant:request:v1',
    grantPossession: 'midnight:passport:grant:possession:v1',
    grantOrigin: 'midnight:account:grant:origin:v1',
    grantObject: 'midnight:account:grant:obj:v1',
    grantSpent: 'midnight:account:grant:spent:v1',
    grantRp: 'midnight:account:grant:rp:v1',
    grantCaller: 'midnight:account:grant:caller:v1',
    grantScope: 'midnight:account:grant:scope:v2',
    signIn: 'midnight:passport:signin:message:v1',
    recoveryGuardian: 'midnight:account:recovery:guardian:v1',
    recoveryShare: 'midnight:account:recovery:share:v1',
    recoverySubmit: 'midnight:account:recovery:submit:v1',
    recoveryWrap: 'midnight:account:recovery:wrap:v1',
    prfAuthority: 'midnight:passport:prf:authority:v1',
    prfViewing: 'midnight:passport:prf:viewing:v1',
    authorityWrap: 'midnight:passport:authority:wrap:v1',
    viewingWrap: 'midnight:passport:viewing:wrap:v1',
    temporaryWrap: 'midnight:passport:temporary:wrap:v1',
    inboxEntry: 'midnight:custody:inbox:v1',
  });
});

test('no two purposes share a tag', () => {
  const tags = Object.values(DOMAIN_TAGS);
  assert.equal(new Set(tags).size, tags.length);
});
