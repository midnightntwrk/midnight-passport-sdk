import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountNotFoundError,
  IndexerUnreachableError,
  createCoinStore,
  readActivity,
  type ActivityInput,
  type ActivityPage,
  type ContractAction,
  type PaymentsRead,
} from '@midnight-ntwrk/mn-passport-core';

const address = 'ab'.repeat(32);
const NIGHT = '00'.repeat(32);

let height = 20;
let balances: ReadonlyMap<string, bigint> = new Map();
/** Each call is one block later. An action keeps the balances of the one before, as on chain. */
function action(
  kind: ContractAction['kind'],
  entryPoint?: string,
  extra: Partial<ContractAction> = {},
): ContractAction {
  height++;
  const tag = height.toString(16).padStart(2, '0');
  return {
    kind,
    entryPoint,
    hash: tag.repeat(32),
    ids: [`00${tag.repeat(32)}`],
    block: { height, hash: tag.repeat(32) },
    time: height * 1_000,
    result: 'succeeded',
    zswap: { start: 0n, end: 0n },
    ...extra,
    unshieldedBalances: (balances =
      extra.unshieldedBalances ?? (kind === 'deploy' ? new Map() : balances)),
  };
}
const night = (amount: bigint) => new Map([[NIGHT, amount]]);

/** Oldest first, as the chain wrote it. The fake gives it newest first, as the indexer does. */
function indexerOf(history: ContractAction[], asked: number[] = [], cap = 500) {
  return {
    contractActions: (_: string, limit: number) => {
      asked.push(limit);
      return Promise.resolve(history.slice().reverse().slice(0, Math.min(limit, cap)));
    },
  };
}

const birth = () => [
  action('deploy'),
  action('call', 'activate_initial_device_with_p256'),
  action('update'),
  action('update'),
];
// The coin at `next` is the output of a later transaction, the first position past the range.
const held = (mtIndex: bigint, value: bigint, next = mtIndex + 1n) => {
  const store = createCoinStore();
  const coin = (n: number, v: bigint) => ({
    nonce: new Uint8Array(32).fill(n),
    color: new Uint8Array(32),
    value: v,
  });
  store.hold(coin(2, 7n), next);
  store.hold(coin(1, value), mtIndex);
  return store;
};

const summary = (page: ActivityPage) =>
  page.records.map((r) => [
    r.kind,
    r.status,
    r.amount?.known === true ? `${r.amount.shielded ? 's' : 'u'}:${r.amount.value}` : r.amount,
  ]);

test('a birth and two deposits are three records, with both amounts', async () => {
  const history = [
    ...birth(),
    action('call', 'deposit_unshielded', { unshieldedBalances: night(1000n) }),
    action('call', 'deposit_shielded', {
      unshieldedBalances: night(1000n),
      zswap: { start: 35n, end: 36n },
    }),
  ];
  const page = await readActivity({
    address,
    indexer: indexerOf(history),
    store: held(35n, 500n),
  });
  assert.deepEqual(summary(page), [
    ['deposit', 'succeeded', 's:500'],
    ['deposit', 'succeeded', 'u:1000'],
    ['created', 'succeeded', undefined],
  ]);
  assert.deepEqual(page.records.at(-1)?.block, history[0]?.block, 'the birth is at its deploy');
  assert.equal(page.next, undefined);
});

test('a signed-bootstrap birth folds into one record, and a late activation is an owner-key change', async () => {
  const signed = [action('deploy'), action('call', 'activate_initial_passkey'), action('update')];
  const page = await readActivity({
    address,
    indexer: indexerOf(signed),
    store: createCoinStore(),
  });
  assert.deepEqual(summary(page), [['created', 'succeeded', undefined]]);
  const late = [
    action('deploy'),
    action('call', 'deposit_unshielded', { unshieldedBalances: night(5n) }),
    action('call', 'activate_initial_passkey'),
  ];
  const later = await readActivity({ address, indexer: indexerOf(late), store: createCoinStore() });
  assert.equal(later.records[0]?.kind, 'owner-key');
});

const payments = (finished = true): PaymentsRead => ({
  pending: () =>
    Promise.resolve([
      {
        kind: 'shielded',
        color: new Uint8Array(32).fill(7),
        amount: 3n,
        startedAt: 9,
        transactionIds: [],
      },
      // Its spend is on chain, so the chain record stands for it.
      {
        kind: 'shielded',
        color: new Uint8Array(32).fill(7),
        amount: 25n,
        startedAt: 8,
        transactionIds: [sentId],
      },
    ]),
  finished: () =>
    Promise.resolve(
      finished
        ? [
            {
              color: new Uint8Array(32).fill(7),
              amount: 25n,
              transactionId: sentId,
              transactionIds: [sentId],
            },
          ]
        : [],
    ),
});
const history = [
  ...birth(),
  action('call', 'deposit_unshielded', { unshieldedBalances: night(1000n) }),
  action('call', 'withdraw_unshielded_with_p256', { unshieldedBalances: night(940n) }),
  action('call', 'withdraw_shielded_with_p256'),
  action('call', 'append_inbox_with_p256'),
  action('call', 'add_device_with_p256'),
  action('call', 'remove_device_with_p256'),
  action('call', 'recover_finalise'),
  action('call', 'issue_grant_with_p256'),
  action('call', 'revoke_grant_with_p256'),
  action('call', 'revoke_all_grants_with_p256'),
  action('call', 'rotate_enc_key_with_p256'),
  action('call', 'publish_recovery_session_with_p256'),
  action('update'),
  action('update'),
  action('call', 'deposit_unshielded', { result: 'failed', unshieldedBalances: night(940n) }),
];
const sentId = history[6]?.ids[0] ?? '';

test('every kind of action is a record, with a send in progress at the top', async () => {
  const page = await readActivity({
    address,
    indexer: indexerOf(history),
    store: createCoinStore(),
    payments: payments(),
    limit: 100,
  });
  assert.deepEqual(summary(page), [
    ['send', 'in-progress', 's:3'],
    ['deposit', 'failed', { known: false, shielded: false }],
    ['updated', 'succeeded', undefined],
    ['other', 'succeeded', undefined],
    ['encryption-key', 'succeeded', undefined],
    ['grant-revoked', 'succeeded', undefined],
    ['grant-revoked', 'succeeded', undefined],
    ['grant-issued', 'succeeded', undefined],
    ['owner-key', 'succeeded', undefined],
    ['owner-key', 'succeeded', undefined],
    ['owner-key', 'succeeded', undefined],
    ['send', 'succeeded', 's:25'],
    ['send', 'succeeded', 'u:60'],
    ['deposit', 'succeeded', 'u:1000'],
    ['created', 'succeeded', undefined],
  ]);
  assert.equal(page.records[3]?.entryPoint, 'publish_recovery_session_with_p256');
});

test('a client with no journal lists the same records, and only the journal amount is unknown', async () => {
  const input = { address, indexer: indexerOf(history), store: createCoinStore(), limit: 100 };
  // The journal's page has the send in progress on top.
  const expected = summary(await readActivity({ ...input, payments: payments() })).slice(1);
  const send = expected.findIndex(([, , amount]) => amount === 's:25');
  expected[send] = ['send', 'succeeded', { known: false, shielded: true }];
  assert.deepEqual(summary(await readActivity(input)), expected);
});

async function pages(input: ActivityInput, onPage?: (n: number) => void) {
  const all: ActivityPage[] = [];
  let before: ActivityInput['before'];
  do {
    onPage?.(all.length);
    const page = await readActivity(before === undefined ? input : { ...input, before });
    all.push(page);
    before = page.next;
  } while (before !== undefined);
  return all;
}

test('pages give each record once, also when new actions land between pages', async () => {
  const one = await readActivity({
    address,
    indexer: indexerOf(history),
    store: createCoinStore(),
    limit: 100,
  });
  const growing = [...history];
  const paged = await pages(
    { address, indexer: indexerOf(growing), store: createCoinStore(), limit: 3 },
    (n) => {
      // More new actions than one page, so the cursor moves past the window of the last read.
      for (let i = 0; n === 2 && i < 6; i++) {
        growing.push(action('call', 'deposit_unshielded', { unshieldedBalances: night(950n) }));
      }
    },
  );
  assert.deepEqual(
    paged.flatMap((p) => summary(p)),
    summary(one),
    'the oldest record of each page has its amount and its birth fold',
  );
});

test('the change entry of a finished send is part of its send record', async () => {
  const sends = [
    ...birth(),
    action('call', 'withdraw_shielded_with_p256'),
    action('call', 'append_inbox_with_p256'),
  ];
  const [spend, append] = sends.slice(-2).map((a) => a.ids);
  const page = await readActivity({
    address,
    indexer: indexerOf(sends),
    store: createCoinStore(),
    payments: {
      pending: () => Promise.resolve([]),
      finished: () =>
        Promise.resolve([
          {
            color: new Uint8Array(32).fill(7),
            amount: 25n,
            transactionId: spend?.[0],
            transactionIds: [...(spend ?? []), ...(append ?? [])],
          },
        ]),
    },
  });
  assert.deepEqual(summary(page), [
    ['send', 'succeeded', 's:25'],
    ['created', 'succeeded', undefined],
  ]);
  assert.deepEqual(page.records[0]?.ids, [...(spend ?? []), ...(append ?? [])]);
});

test('a landed send whose change entry is still open takes its amount from the journal', async () => {
  const page = await readActivity({
    address,
    indexer: indexerOf(history),
    store: createCoinStore(),
    payments: { pending: payments().pending, finished: () => Promise.resolve([]) },
    limit: 100,
  });
  const send = page.records.find((r) => r.ids.includes(sentId));
  assert.deepEqual(summary({ ...page, records: send ? [send] : [] }), [
    ['send', 'succeeded', 's:25'],
  ]);
});

test('an indexer that gives fewer actions than asked ends the pages as truncated', async () => {
  const long = [action('deploy')];
  for (let i = 1n; i <= 30n; i++) {
    long.push(action('call', 'deposit_unshielded', { unshieldedBalances: night(i) }));
  }
  const all = await pages({
    address,
    indexer: indexerOf(long, [], 10),
    store: createCoinStore(),
    limit: 4,
  });
  assert.equal(all.at(-1)?.truncated, true);
  const amounts = all.flatMap((p) => p.records.map((r) => r.amount));
  assert.ok(
    amounts.every((a) => a?.known !== true || a.value === 1n),
    'no record takes the whole balance as its amount',
  );
});

test('past the newest 500 actions the read stops and says so', async () => {
  const long = [action('deploy')];
  for (let i = 1n; i <= 600n; i++) {
    long.push(action('call', 'deposit_unshielded', { unshieldedBalances: night(i) }));
  }
  const asked: number[] = [];
  const all = await pages({
    address,
    indexer: indexerOf(long, asked),
    store: createCoinStore(),
    limit: 100,
  });
  const last = all.at(-1);
  assert.equal(last?.truncated, true);
  assert.ok(Math.max(...asked) <= 500);
  const records = all.flatMap((p) => p.records);
  assert.equal(new Set(records.map((r) => r.hash)).size, records.length);
  assert.ok(records.length >= 499);
});

test('no account and an unreachable indexer are typed errors, never an empty page', async () => {
  const store = createCoinStore();
  await assert.rejects(
    readActivity({
      address,
      store,
      indexer: { contractActions: () => Promise.resolve(undefined) },
    }),
    AccountNotFoundError,
  );
  const down = new IndexerUnreachableError('network');
  await assert.rejects(
    readActivity({ address, store, indexer: { contractActions: () => Promise.reject(down) } }),
    (error) => error === down,
  );
});
