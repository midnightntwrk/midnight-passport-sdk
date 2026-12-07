import {
  GrantAnswerError,
  readSignInAnswer,
  type ConnectedGrant,
  type GrantRequestInput,
} from '@midnight-ntwrk/mn-passport-connect';
import { NIGHT_DECIMALS, parseAmount, sameBytes } from '@midnight-ntwrk/mn-passport-core';
import {
  openConnection,
  askForSignIn,
  checkPayment,
  checkSignIn,
  finishGrant,
  connection,
  lock,
  pay,
  platform,
} from './passport';
import { keep, load } from './store';

interface Account {
  readonly account: string;
  /** Set only by a checked sign-in. */
  readonly name?: string;
}

const NIGHT = 1_000_000n;
const KEYS = { account: 'dapp/account', grant: 'dapp/grant' };
// The return fragment is kept until it is checked, so a reload during the check does not lose it.
const ANSWER = 'dapp/grant-answer';

const element = (id: string): HTMLElement =>
  document.getElementById(id) ?? document.createElement('div');
const input = (id: string): string => {
  const found = element(id);
  return found instanceof HTMLInputElement ? found.value.trim() : '';
};
const log = (text: string): void => {
  element('log').textContent += `${new Date().toLocaleTimeString()}  ${text}\n`;
};
const failed = (error: unknown): void => {
  const reason = error instanceof Error && 'reason' in error ? ` (${String(error.reason)})` : '';
  log(error instanceof Error ? `${error.name}${reason}: ${error.message}` : String(error));
};

// The allowance this dApp asks for: pay from public NIGHT, 2 per payment, 5 in total, 1 hour.
function allowance(): GrantRequestInput['scope'] {
  const perCallCap = 2n * NIGHT;
  return {
    operations: ['withdraw_unshielded'],
    read: false,
    bounds: {
      color: '00'.repeat(32),
      perCallCap,
      cap: 5n * NIGHT,
      maxCoinValue: perCallCap,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      recipient: null,
      caller: null,
    },
  };
}

let displayed: ConnectedGrant | undefined;

async function render(): Promise<void> {
  const account = await load<Account>(platform.store, KEYS.account);
  element('account').textContent = account
    ? `${account.account}${account.name === undefined ? '' : ` (${account.name})`}`
    : 'none';
  const grant = await load<ConnectedGrant>(platform.store, KEYS.grant);
  displayed = undefined;
  element('disconnect').hidden = !account && !grant;
  element('replace').hidden = true;
  element('continue').hidden = !!grant?.withdrawal;
  element('pay').textContent = grant?.withdrawal ? 'Check previous payment' : 'Pay';
  const result = await connection(account?.account, grant);
  if (result.state === 'pending' && grant) {
    element('continue').hidden = true;
    element('replace').hidden = !!grant.withdrawal;
    element('grant').textContent = grant.withdrawal
      ? 'Check previous payment for ' + grant.address
      : 'Review the older payment in Passport before replacing this allowance.';
    return;
  }
  if (result.state === 'other-account' && grant) {
    element('grant').textContent = 'Connect this account or sign back into ' + grant.address;
    return;
  }
  if (!grant) {
    element('grant').textContent = 'none';
    return;
  }
  if (result.state === 'live') {
    displayed = result.grant;
    element('continue').hidden = true;
    element('replace').hidden = false;
  }
  const { cap } = grant.record.scope;
  const used = grant.opening.spent;
  element('grant').textContent = `${result.state}, used ${String(used)} of ${String(cap)}`;
}

async function onGrantAnswer(fragment: string): Promise<void> {
  const current = await load<ConnectedGrant>(platform.store, KEYS.grant);
  if (current?.withdrawal)
    throw new Error('Check the previous payment and reload to finish approval.');
  if (current?.pending?.length) {
    if (
      !window.confirm(
        'Reviewed the older payment in Passport? Keep its record and switch allowances?',
      )
    )
      throw new Error('Previous allowance retained.');
    await keep(platform.store, 'dapp/archive/' + crypto.randomUUID(), current);
  }
  const answer = await finishGrant(fragment).catch((error: unknown) => {
    // A failed read keeps the answer for the next load. A refusal is final.
    if (error instanceof GrantAnswerError && error.reason !== 'not-indexed') {
      sessionStorage.removeItem(ANSWER);
    }
    throw error;
  });
  sessionStorage.removeItem(ANSWER);
  if (answer.result !== 'granted') {
    log(`Passport answered ${answer.error}.`);
    return;
  }
  await keep(platform.store, KEYS.grant, answer.grant);
  const known = await load<Account>(platform.store, KEYS.account);
  if (known?.account !== answer.grant.address) {
    await keep(platform.store, KEYS.account, { account: answer.grant.address });
  }
  log('Passport approved the allowance.');
}

async function onSignInAnswer(fragment: string): Promise<void> {
  const answer = readSignInAnswer(fragment);
  if (answer?.result !== 'signed') {
    log(`Sign-in: ${answer?.error ?? 'no answer'}.`);
    return;
  }
  const checked = await checkSignIn(answer);
  if (!checked.ok) {
    log(`Sign-in refused: ${checked.reason}.`);
    return;
  }
  await lock(KEYS.grant, () =>
    keep(platform.store, KEYS.account, { account: checked.account, name: checked.name }),
  );
  log(`Signed in as ${checked.name}.`);
}

async function onPay(): Promise<void> {
  if (!platform.lock) throw new Error('Payments need a browser with Web Locks.');
  const button = element('pay');
  if (!(button instanceof HTMLButtonElement) || button.disabled) return;
  const shown = displayed;
  const recipient = input('recipient');
  const text = input('amount');
  button.disabled = true;
  try {
    await lock(KEYS.grant, async () => {
      const grant = await load<ConnectedGrant>(platform.store, KEYS.grant);
      if (grant === undefined) throw new Error('Ask for an allowance first.');
      const save = (held: ConnectedGrant) => keep(platform.store, KEYS.grant, held);
      if (grant.withdrawal) {
        const result = await checkPayment(grant);
        if (result.outcome !== 'pending') await save(result.grant);
        log(`Previous payment ${grant.withdrawal.id}: ${result.outcome}.`);
        return;
      }
      const account = await load<Account>(platform.store, KEYS.account);
      // The same grant ID can be reissued with a new opening.
      if (
        grant.pending?.length ||
        !shown ||
        account?.account !== grant.address ||
        shown.address !== grant.address ||
        !sameBytes(shown.grantId, grant.grantId) ||
        !sameBytes(shown.opening.salt, grant.opening.salt) ||
        shown.opening.spent !== grant.opening.spent
      ) {
        throw new Error('Review the current account and allowance before paying.');
      }
      const amount = parseAmount(text, NIGHT_DECIMALS);
      if (amount === 0n) throw new RangeError('Enter a positive amount.');
      log(`Paying ${text} NIGHT.`);
      await save(await pay(grant, amount, recipient, save));
      log('Paid.');
    });
  } finally {
    button.disabled = false;
  }
}

const on = (id: string, work: () => Promise<unknown>): void => {
  element(id).addEventListener('click', () => {
    work().catch(failed).then(render).catch(failed);
  });
};
async function startConnection(replace = false): Promise<void> {
  const account = await load<Account>(platform.store, KEYS.account);
  const grant = await load<ConnectedGrant>(platform.store, KEYS.grant);
  if (grant?.withdrawal) throw new Error('Check the previous payment first.');
  return openConnection(allowance(), account?.account, replace ? undefined : grant);
}
on('disconnect', () =>
  lock(KEYS.grant, async () => {
    const grant = await load<ConnectedGrant>(platform.store, KEYS.grant);
    if (grant?.withdrawal || grant?.pending?.length)
      throw new Error('Review the previous payment before disconnecting.');
    if (
      !window.confirm(
        'Disconnect this browser? To revoke access, remove the app in Passport under Apps and agents.',
      )
    )
      return;
    await platform.store.delete(KEYS.grant);
    await platform.store.delete(KEYS.account);
    sessionStorage.removeItem(ANSWER);
    log('Disconnected.');
  }),
);
on('continue', () => startConnection());
on('replace', () => startConnection(true));
on('sign-in', askForSignIn);
on('pay', onPay);

async function start(): Promise<void> {
  const { pathname, hash } = location;
  // Strip the answer first, so that a reload or a shared link does not carry it.
  if (pathname === '/granted' || pathname === '/signed-in') history.replaceState(null, '', '/');
  if (pathname === '/granted' && hash !== '') sessionStorage.setItem(ANSWER, hash);
  const pending = sessionStorage.getItem(ANSWER);
  if (pending !== null) await lock(KEYS.grant, () => onGrantAnswer(pending));
  if (pathname === '/signed-in') await onSignInAnswer(hash);
}
start()
  .catch(failed)
  .finally(() => {
    render().catch(failed);
  });
