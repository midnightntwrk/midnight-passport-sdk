import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ledger from '@midnightntwrk/ledger-v9';
import { CallFailedError, createSender, processLock } from '@midnight-ntwrk/mn-passport-core';
import {
  loadRecord,
  runBirth,
  saveRecord,
  type ActivationApproval,
  type BirthRecord,
  type DeployProgress,
  type RunOptions,
  type SignedBirthRecord,
} from '@midnight-ntwrk/mn-passport-owner';
import { updateTransaction } from '../dist/deploy/birth.js';
import { AuthorityKey } from '../dist/kernel/account-keys.js';
import {
  ACTIVATION,
  FakeChain,
  memoryDeviceKeys,
  memoryStore,
  testRecord,
  testSignedRecord,
  verifierKey,
} from './fake-chain.js';

const prf = (): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => i);

async function setup(otherSigner = false): Promise<{
  chain: FakeChain;
  record: BirthRecord;
  authority: AuthorityKey;
  options: (over?: Partial<RunOptions>) => RunOptions;
  progress: DeployProgress[];
}> {
  const chain = new FakeChain();
  const { key: authority } = await AuthorityKey.create(ledger, prf());
  const record = testRecord(authority.verifyingKey);
  const store = memoryStore();
  const progress: DeployProgress[] = [];
  const signer = otherSigner ? (await AuthorityKey.create(ledger, prf())).key : authority;
  return {
    chain,
    record,
    authority,
    progress,
    options: (over = {}) => ({
      ledger,
      store,
      sender: chain.sender,
      prover: chain.prover,
      indexer: chain.indexer,
      authority: signer,
      booted: () => chain.booted,
      activate: async () => ACTIVATION,
      verifierKey,
      timeoutMs: 5_000,
      sleep: async () => {},
      onProgress: (p) => progress.push(p),
      ...over,
    }),
  };
}

test('a birth sends wave 1, the activation, and each update once, in counter order', async () => {
  const { chain, record, options, progress } = await setup();
  const done = await runBirth(record, options());
  assert.deepEqual(chain.sent, ['deploy', 'activation', 'update@0', 'update@1']);
  assert.equal(chain.state?.maintenanceAuthority.counter, 2n);
  assert.equal(done.salt, undefined);
  assert.equal(done.inFlight, undefined);
  assert.deepEqual(
    progress.map((p) => p.kind),
    ['planned', 'wave', 'proving', 'proved', 'submitted', 'activated', 'wave', 'wave', 'done'],
  );
  assert.deepEqual(progress[2], { kind: 'proving', circuit: 'activate_initial_device_with_p256' });
});

test('a birth resolves only once the indexer shows every circuit', async () => {
  const { chain, record, options } = await setup();
  const opts = options({
    activate: async () => {
      chain.indexerBehind = true;
      return ACTIVATION;
    },
    sleep: async () => {
      chain.indexerBehind = false;
    },
  });
  await runBirth(record, opts);
  const shown = await chain.indexer.callInputs(record.address);
  assert.ok(shown);
  const onChain = ledger.ContractState.deserialize(shown.state.bytes).operations().map(String);
  assert.deepEqual(
    record.plan.updates.flat().filter((c) => !onChain.includes(c)),
    [],
  );
});

test('a run with no activation builder pays for nothing on an account that is not active', async () => {
  const { chain, record, options } = await setup();
  const { activate, ...rest } = options();
  assert.ok(activate);
  await assert.rejects(runBirth(record, rest), RangeError);
  assert.deepEqual(chain.submits, []);
});

test('a run stopped after wave 1 resumes without a second deploy', async () => {
  const { chain, record, options } = await setup();
  chain.stopAfter = 'deploy';
  const opts = options();
  await assert.rejects(runBirth(record, opts));
  chain.stopAfter = undefined;
  const stored = await loadRecord(opts.store, record.address);
  assert.ok(
    stored?.version === 1 && stored.inFlight,
    'the paid deploy is in the record before the stop',
  );
  chain.earlier = 'lands';
  await runBirth(stored, opts);
  assert.deepEqual(chain.sent, ['deploy', 'activation', 'update@0', 'update@1']);
});

function deployOf(record: Pick<BirthRecord, 'deploy'>): ledger.ContractDeploy {
  const tx = ledger.Transaction.deserialize(
    'signature',
    'pre-proof',
    'pre-binding',
    Buffer.from(record.deploy, 'hex'),
  );
  const deploy = [...(tx.intents?.values() ?? [])].flatMap((i) => i.actions)[0];
  assert.ok(deploy instanceof ledger.ContractDeploy);
  return deploy;
}

test('each paid wave is in the record before the node gets it', async () => {
  const { chain, record, options } = await setup();
  const base = memoryStore();
  const store = {
    ...base,
    set: async (key: string, value: Uint8Array) => {
      await new Promise((done) => setTimeout(done, 5));
      await base.set(key, value);
    },
  };
  const opts = options({ store });
  let held = true;
  const { submit } = chain.broadcast;
  const sender = createSender(
    {
      fees: chain.fees,
      indexer: chain.indexer,
      broadcast: {
        submit: async (tx, o) => {
          held &&= (await loadRecord(store, record.address))?.inFlight?.id === tx.id;
          return submit(tx, o);
        },
      },
    },
    { lostWaitMs: 0, contentionPauseMs: 0 },
  );
  await runBirth(record, { ...opts, sender });
  assert.equal(chain.sent.length, 4);
  assert.ok(held);
});

test('a wave in flight at a stop is paid again only after its TTL wait ends', async () => {
  const { chain, record, options } = await setup();
  const inFlight = { ...record, inFlight: { id: 'old', notAfter: Date.now() + 60_000 } };

  chain.earlier = 'lands';
  chain.pendingDeploy = deployOf(record);
  await runBirth(inFlight, options());
  assert.equal(chain.finals, 1);
  assert.equal(chain.sent[0], 'activation', 'the old payment landed, so no new deploy');

  const lost = await setup();
  lost.chain.earlier = 'lost';
  const soon = { id: 'old', notAfter: Date.now() + 20 };
  await runBirth({ ...lost.record, inFlight: soon }, lost.options());
  assert.equal(lost.chain.finals, 1);
  assert.equal(lost.chain.sent[0], 'deploy');
});

test('a retry with the record from before the submit waits for the stored wave in flight', async () => {
  const { chain, record, options } = await setup();
  const opts = options();
  await saveRecord(opts.store, {
    ...record,
    inFlight: { id: 'old', notAfter: Date.now() + 60_000 },
  });
  chain.earlier = 'lands';
  chain.pendingDeploy = deployOf(record);
  await runBirth(record, opts);
  assert.equal(chain.finals, 1);
  assert.deepEqual(chain.sent, ['activation', 'update@0', 'update@1']);
});

test('an activation that lands without success stops the run before any update', async () => {
  const { chain, record, options } = await setup();
  chain.activationResult = 'partly-failed';
  await assert.rejects(
    runBirth(record, options()),
    (e) => e instanceof CallFailedError && e.status.result === 'partly-failed',
  );
  assert.deepEqual(chain.sent, ['deploy', 'activation']);
});

test("another account's authority key is refused before anything is paid", async () => {
  const { chain, record, options } = await setup(true);
  await assert.rejects(runBirth(record, options()), { code: 'AUTHORITY_KEY_MISMATCH' });
  assert.deepEqual(chain.sent, []);
});

test('a resumed run skips the updates that the chain already has', async () => {
  const { chain, record, options } = await setup();
  chain.stopAfter = 'update@0';
  const opts = options();
  await assert.rejects(runBirth(record, opts));
  chain.stopAfter = undefined;
  chain.earlier = 'lands';
  const stored = await loadRecord(opts.store, record.address);
  assert.ok(stored?.version === 1);
  await runBirth(stored, opts);
  assert.deepEqual(chain.sent, ['deploy', 'activation', 'update@0', 'update@1']);
});

test('a wave that the node refuses is built and paid again, and its old bytes are not resent', async () => {
  const { chain, record, options } = await setup();
  chain.refuseOnce = 'update@0';
  const done = await runBirth(record, options());
  assert.deepEqual(chain.sent, ['deploy', 'activation', 'update@0', 'update@1']);
  const [refused, landed, ...more] = chain.submits.filter((s) => s.kind === 'update@0');
  assert.ok(refused && landed && more.length === 0);
  assert.notEqual(landed.id, refused.id);
  assert.notDeepEqual(landed.bytes, refused.bytes);
  assert.equal(done.inFlight, undefined);
});

test('a failed record write for a rebuilt wave fails the run', async () => {
  const { chain, record, options } = await setup();
  chain.refuseOnce = 'deploy';
  const opts = options();
  let writes = 0;
  const store: RunOptions['store'] = {
    ...opts.store,
    set: async (key, value) => {
      if (key.includes(record.address) && ++writes === 1) throw new Error('the disk is full');
      await opts.store.set(key, value);
    },
  };
  await assert.rejects(runBirth(record, { ...opts, store }), /the disk is full/);
});

test('an update outside the plan does not make the run skip a planned update', async () => {
  const { chain, record, authority, options } = await setup();
  chain.stopAfter = 'activation';
  const opts = options();
  await assert.rejects(runBirth(record, opts));
  chain.stopAfter = undefined;
  chain.earlier = 'lands';
  const outside = { ...record, plan: { ...record.plan, updates: [['outside_circuit']] } };
  chain.landOutside(
    await updateTransaction(ledger, outside, authority, 0, 0n, verifierKey, 60_000),
  );
  const stored = await loadRecord(opts.store, record.address);
  assert.ok(stored?.version === 1);
  await runBirth(stored, opts);
  const ops = chain.state?.operations().map(String) ?? [];
  for (const circuit of record.plan.updates.flat()) assert.ok(ops.includes(circuit), circuit);
});

/** A mode 1 run whose registration saves its record as `registerPasskey` does. */
async function signedSetup() {
  const base = await setup();
  const record = testSignedRecord(base.record);
  const registered = { count: 0, stop: false, dismiss: false };
  const opts = base.options();
  const register = async (r: SignedBirthRecord): Promise<SignedBirthRecord> => {
    assert.ok(base.chain.state, 'the account is on chain before the passkey exists');
    // As `registerPasskey`: a stored mark means a passkey exists already, so it is found.
    const stored = await loadRecord(opts.store, r.address);
    if (stored?.version !== 2 || stored.registering !== true) {
      await saveRecord(opts.store, { ...r, registering: true });
      registered.count++;
      if (registered.dismiss) throw new Error('the PRF prompt was dismissed');
    }
    const next: SignedBirthRecord = {
      ...r,
      deviceKey: undefined,
      authority: { ...r.authority, wrap: 'ff' },
      passkey: { credentialId: '07', publicKey: '00'.repeat(64) },
      registering: undefined,
    };
    await saveRecord(opts.store, next);
    if (registered.stop) throw new Error('the page closed');
    return next;
  };
  return { ...base, record, registered, opts: { ...opts, register } };
}

test('a mode 1 birth registers the passkey on the deployed address, then activates with the passkey circuit', async () => {
  const { chain, record, registered, opts } = await signedSetup();
  chain.stopAfter = 'activation';
  await assert.rejects(runBirth(record, opts));
  const stored = await loadRecord(opts.store, record.address);
  assert.ok(stored?.version === 2 && stored.passkey, 'the paid activation keeps the passkey');
  assert.equal(stored.authority.wrap, 'ff');
  chain.stopAfter = undefined;
  chain.earlier = 'lands';
  await runBirth(stored, opts);
  assert.deepEqual(chain.sent, ['deploy', 'activation', 'update@0', 'update@1']);
  assert.deepEqual(chain.proved, [['activate_initial_passkey']]);
  assert.equal(registered.count, 1);
  const done = await loadRecord(opts.store, record.address);
  assert.ok(done?.version === 2);
  assert.deepEqual(
    done.temporary,
    { publicKey: stored.temporary.publicKey },
    'a resume drops the wrap',
  );
});

test('a resume keeps the temporary key while the indexer shows no final activation', async () => {
  const { chain, record, opts } = await signedSetup();
  chain.stopAfter = 'activation';
  await assert.rejects(runBirth(record, opts));
  chain.stopAfter = undefined;
  chain.earlier = 'lands';
  const stored = await loadRecord(opts.store, record.address);
  assert.ok(stored?.version === 2);
  // The node shows the activation. The final state of the indexer is from before it.
  const fromIndexer = new WeakSet<Uint8Array>();
  const indexer = {
    ...chain.indexer,
    callInputs: async (address: string) => {
      const inputs = await chain.indexer.callInputs(address);
      if (inputs) fromIndexer.add(inputs.state.bytes);
      return inputs;
    },
  };
  const booted = (bytes: Uint8Array) => chain.booted && !fromIndexer.has(bytes);
  await runBirth(stored, { ...opts, indexer, booted });
  const kept = await loadRecord(opts.store, record.address);
  assert.ok(kept?.version === 2);
  assert.deepEqual(kept.temporary, stored.temporary);
});

test('a mode 1 run with no passkey and no register is refused before the deploy', async () => {
  const { chain, record, options } = await signedSetup();
  await assert.rejects(runBirth(record, options()), RangeError);
  assert.deepEqual(chain.sent, []);
});

test('a mode 1 run stopped after the deploy or the registration resumes with no second deploy or passkey', async () => {
  for (const stop of ['deploy', 'register'] as const) {
    const { chain, record, registered, opts } = await signedSetup();
    if (stop === 'deploy') chain.stopAfter = 'deploy';
    registered.stop = stop === 'register';
    await assert.rejects(runBirth(record, opts));
    chain.stopAfter = undefined;
    chain.earlier = 'lands';
    registered.stop = false;
    const stored = await loadRecord(opts.store, record.address);
    assert.ok(stored);
    await runBirth(stored, opts);
    assert.deepEqual(chain.sent, ['deploy', 'activation', 'update@0', 'update@1'], stop);
    assert.equal(registered.count, 1, stop);
  }
});

test('a retry with the record from before the registration keeps the stored passkey', async () => {
  const { chain, record, registered, opts } = await signedSetup();
  let dismissed = false;
  const activate: RunOptions['activate'] = async () => {
    if (dismissed) return ACTIVATION;
    dismissed = true;
    throw new Error('the prompt was dismissed');
  };
  await assert.rejects(runBirth(record, { ...opts, activate }), /dismissed/);
  await runBirth(record, { ...opts, activate });
  assert.equal(registered.count, 1);
  const stored = await loadRecord(opts.store, record.address);
  assert.ok(stored?.version === 2 && stored.passkey, 'the PRF wraps stay stored');
  assert.deepEqual(
    stored.temporary,
    { publicKey: record.temporary.publicKey },
    'the wrap is dropped',
  );
  assert.deepEqual(chain.sent, ['deploy', 'activation', 'update@0', 'update@1']);
});

test('a run stores a new approval before the proof, and a resume sends it again until it is final', async () => {
  const { chain, record, opts } = await signedSetup();
  const approval: ActivationApproval = {
    intent: '03'.repeat(32),
    assertion: { authenticatorData: '', clientDataJSON: '', signature: '' },
    temporary: { sigR: { x: '1', y: '2' }, sigS: '3', grindNonce: '0' },
  };
  let approvals = 0;
  const given: unknown[] = [];
  const activate: RunOptions['activate'] = async (r, _inputs, _ttl, keep) => {
    assert.ok(r.version === 2);
    given.push(r.approval);
    if (r.approval === undefined) {
      approvals++;
      await keep({ ...r, approval });
    }
    return ACTIVATION;
  };
  let stopAtProof = true;
  const prover: RunOptions['prover'] = {
    prove: async (tx, circuits, callOptions) => {
      if (circuits.length > 0 && stopAtProof) throw new Error('the page closed');
      return chain.prover.prove(tx, circuits, callOptions);
    },
  };
  const stored = async () => {
    const r = await loadRecord(opts.store, record.address);
    assert.ok(r?.version === 2);
    return r;
  };
  await assert.rejects(runBirth(record, { ...opts, activate, prover }), /closed/);
  assert.deepEqual((await stored()).approval, approval, 'stored before the proof');
  stopAtProof = false;
  chain.stopAfter = 'activation';
  await assert.rejects(runBirth(await stored(), { ...opts, activate, prover }));
  assert.deepEqual(given, [undefined, approval]);
  assert.deepEqual((await stored()).approval, approval, 'the save of the submit keeps it');
  chain.stopAfter = undefined;
  chain.earlier = 'lands';
  await runBirth(await stored(), { ...opts, activate, prover });
  assert.equal((await stored()).approval, undefined);
  assert.equal(approvals, 1);
});

test('two runs on one record, as from two tabs, register one passkey and activate once', async () => {
  const { chain, record: planned, registered, opts } = await signedSetup();
  // The updates of two runs race on the counter, which a retry settles.
  const record = { ...planned, plan: { ...planned.plan, updates: [] } };
  const lock = processLock();
  await Promise.all([runBirth(record, { ...opts, lock }), runBirth(record, { ...opts, lock })]);
  assert.equal(registered.count, 1);
  assert.deepEqual(chain.sent, ['deploy', 'activation']);
});

test('two tabs do not pay for the same birth update twice', async () => {
  const { chain, record: planned, options } = await setup();
  const record = { ...planned, plan: { ...planned.plan, updates: [['new_circuit']] } };
  const lock = processLock();
  await Promise.allSettled([
    runBirth(record, options({ lock })),
    runBirth(record, options({ lock })),
  ]);
  const updates = chain.submits.filter((submit) => submit.kind.startsWith('update@'));
  assert.equal(updates.length, 1);
});

test('a run that waits on the lock while another tab submits the activation and closes sends no second one', async () => {
  const { chain, record: planned, options } = await setup();
  const record = { ...planned, plan: { ...planned.plan, updates: [] } };
  const lock = processLock();
  let atActivation = (): void => undefined;
  const reached = new Promise<void>((resolve) => (atActivation = resolve));
  let otherWaits = (): void => undefined;
  const waiting = new Promise<void>((resolve) => (otherWaits = resolve));
  const closing: RunOptions['sender'] = {
    ...chain.sender,
    send: async (build, sendOptions) => {
      if (sendOptions.until === 'in-block') return chain.sender.send(build, sendOptions);
      atActivation();
      await waiting;
      await sendOptions.onSubmitted?.('closed', undefined);
      throw new Error('the page closed');
    },
  };
  const first = runBirth(record, options({ lock, sender: closing }));
  await reached;
  chain.earlier = 'lands';
  const sender: RunOptions['sender'] = {
    ...chain.sender,
    // The activation of the closed tab lands during this wait.
    final: (id, finalOptions) => {
      chain.landOutside(ACTIVATION);
      return chain.sender.final(id, finalOptions);
    },
  };
  const queued = <A>(name: string, fn: () => Promise<A>): Promise<A> => {
    otherWaits();
    return lock(name, fn);
  };
  const second = runBirth(record, options({ lock: queued, sender }));
  await assert.rejects(first, /closed/);
  await second;
  assert.deepEqual(chain.sent, ['deploy']);
});

test('a run that loaded the record before another tab registered keeps that registration', async () => {
  const { chain, record: planned, registered, opts } = await signedSetup();
  const record = { ...planned, plan: { ...planned.plan, updates: [] } };
  const lock = processLock();
  let loading = (): void => undefined;
  const atLoad = new Promise<void>((resolve) => (loading = resolve));
  let unblock = (): void => undefined;
  const released = new Promise<void>((resolve) => (unblock = resolve));
  let first = true;
  const store: RunOptions['store'] = {
    ...opts.store,
    get: async (key) => {
      const value = await opts.store.get(key);
      if (first && key === `deploy:${record.address}`) {
        first = false;
        loading();
        await released;
      }
      return value;
    },
  };
  const waiting = runBirth(record, { ...opts, lock, store });
  await atLoad;
  const register = opts.register ?? assert.fail();
  await assert.rejects(
    runBirth(record, {
      ...opts,
      lock,
      register: async (r) => {
        await register(r);
        throw new Error('closed after registration');
      },
    }),
    /closed after registration/,
  );
  unblock();
  await waiting;
  assert.equal(registered.count, 1);
  assert.deepEqual(chain.sent, ['deploy', 'activation']);
});

test('a run that waits on an old payment before the lock keeps the registration of another tab', async () => {
  const { chain, record: planned, registered, opts } = await signedSetup();
  const record = { ...planned, plan: { ...planned.plan, updates: [] } };
  await saveRecord(opts.store, {
    ...record,
    inFlight: { id: 'old', notAfter: Date.now() + 60_000 },
  });
  chain.earlier = 'lands';
  chain.pendingDeploy = deployOf(record);
  const lock = processLock();
  let waiting = (): void => undefined;
  const atFinal = new Promise<void>((resolve) => (waiting = resolve));
  let unblock = (): void => undefined;
  const released = new Promise<void>((resolve) => (unblock = resolve));
  const sender: RunOptions['sender'] = {
    ...chain.sender,
    final: async (id, finalOptions) => {
      waiting();
      await released;
      return chain.sender.final(id, finalOptions);
    },
  };
  // When the other tab must wait on this run's lock, it lets the old payment finish.
  let lateHolds = false;
  const lateLock = <A>(name: string, fn: () => Promise<A>): Promise<A> =>
    lock(name, async () => {
      lateHolds = true;
      try {
        return await fn();
      } finally {
        lateHolds = false;
      }
    });
  const otherLock = <A>(name: string, fn: () => Promise<A>): Promise<A> => {
    if (lateHolds) unblock();
    return lock(name, fn);
  };
  const late = runBirth(record, { ...opts, lock: lateLock, sender });
  await atFinal;
  const register = opts.register ?? assert.fail();
  const other = runBirth(record, {
    ...opts,
    lock: otherLock,
    register: async (r) => {
      await register(r);
      unblock();
      throw new Error('closed after registration');
    },
  });
  await late;
  await other.catch(() => undefined);
  assert.equal(registered.count, 1);
});

test('a run deletes the device key that a stopped registration left, then clears its name', async () => {
  const { record, opts } = await signedSetup();
  const deviceKeys = memoryDeviceKeys();
  await deviceKeys.create('birth:old');
  const left: SignedBirthRecord = {
    ...record,
    deviceKey: undefined,
    passkey: { credentialId: '07', publicKey: '00'.repeat(64) },
    staleDeviceKey: 'birth:old',
  };
  await saveRecord(opts.store, left);
  await runBirth(left, { ...opts, deviceKeys });
  assert.equal(deviceKeys.keys.has('birth:old'), false);
  const stored = await loadRecord(opts.store, record.address);
  assert.ok(stored?.version === 2);
  assert.equal(stored.staleDeviceKey, undefined);
});

test('a retry with the prepared record after a stop inside the registration creates no second passkey', async () => {
  const { chain, record, registered, opts } = await signedSetup();
  registered.dismiss = true;
  await assert.rejects(runBirth(record, opts), /dismissed/);
  registered.dismiss = false;
  chain.earlier = 'lands';
  await runBirth(record, opts);
  assert.equal(registered.count, 1);
  assert.deepEqual(chain.sent, ['deploy', 'activation', 'update@0', 'update@1']);
});
