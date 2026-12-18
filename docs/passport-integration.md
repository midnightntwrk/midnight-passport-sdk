# Integrate Midnight Passport into an app

Give this file to your coding assistant alongside the feature you want. It can also
serve as a project instruction file in a consuming app. Keep any existing project
instructions. This guide targets `@midnightntwrk/passport@0.1.0-beta.0`.

## Choose the smallest integration

Read the app's package manifest, routing, storage and network configuration first.
Follow its conventions. Implement only the flows the product needs.

| User goal | Entry point | First step |
| --- | --- | --- |
| Connect a browser dApp and request an allowance | `/connect` | Call `connect` from one user action. |
| Authenticate a user without spending | `/connect` | Request a signed sign-in. Skip the grant. |
| Let a service or agent spend within limits | `/agent` | Get a separate grant for the agent's key. |
| Build the Passport wallet itself | `/owner` | Follow the wallet's account and passkey flow. |

A coding assistant integrating a normal dApp uses `/connect`. The `/agent`
entry point is for software that acts on a user's behalf at runtime. Leave
Passport creation, owner keys, backups and approval prompts in Passport.

## Install and configure

Use the project's package manager and commit its lockfile. For npm run

```sh
npm install --save-exact @midnightntwrk/passport@0.1.0-beta.0
```

Use ESM subpath imports. The package has no root entry point. If you use
`/adapters/names`, also install `@midnames/sdk@4.0.0-preview.1`. A grant-only
integration can omit that peer. Avoid old per-module packages and internal imports.

Start with the [version-matched dApp template](https://github.com/midnightntwrk/midnight-passport-sdk/tree/a1c17a8002f734dbb6eadc13e80a138c733d616f/examples/dapp-template).
For a standalone copy, keep the template dependencies and replace `workspace:*` before installing. Run these commands in the copy instead of the single-package install above.

```sh
npm pkg set 'dependencies.@midnightntwrk/passport=0.1.0-beta.0'
pnpm install
pnpm run build
```

For an existing app,
adapt the relevant functions in `src/passport.ts` and the callback handling in
`src/main.ts`. These are example files. Helpers such as `openConnection` and
`pay` belong to the example.

### Download the ACC client files

Use the [ACC client ZIP for 0.1.0-beta.0](https://github.com/midnightntwrk/midnight-passport-sdk/releases/download/v0.1.0-beta.0/passport-acc-client-0.1.0-beta.0.zip) with this exact SDK version.
It contains the compiled Account Custody Contract (ACC), types, the pinned
manifest and 53 verifier keys. With a compatible remote prover you can skip
Compact compilation and key generation. The operator supplies the proving keys
and ZKIR. The ZIP contains neither service endpoints nor credentials.

Run from the app root in a POSIX shell with `curl`, `shasum` and `unzip`.
Keep the extracted directory outside the public web root. Stop on a checksum
mismatch. For a different SDK release, check its own pin and release assets.

```sh
set -e
acc=passport-acc-client-0.1.0-beta.0
mkdir -p .passport
curl -fLsS "https://github.com/midnightntwrk/midnight-passport-sdk/releases/download/v0.1.0-beta.0/$acc.zip" -o ".passport/$acc.zip"
printf '%s  %s\n' 7155a2171ebd44dd800828aa70d7a7f6dd38edaa3d97a788aed225e629559962 ".passport/$acc.zip" | shasum -a 256 -c -
unzip -nq ".passport/$acc.zip" -d .passport
export PASSPORT_ACC_DIR="$PWD/.passport/$acc"
export PASSPORT_MANIFEST="$PASSPORT_ACC_DIR/passport-manifest.json"
node --input-type=module <<'JS'
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openAccArtifact } from '@midnightntwrk/passport/contract';

const acc = await openAccArtifact(async path =>
  new Uint8Array(await readFile(join(process.env.PASSPORT_ACC_DIR, path)))
);
await acc.read('contract/index.js');
for (const path of acc.manifest.files.keys()) {
  if (path.endsWith('.verifier')) await acc.read(path);
}
console.log('Verified ACC', acc.binding);
JS
```

Keep `.passport/` out of version control. Run the app in the same shell or
restore both absolute paths when starting a new session. The template reads
exported environment variables directly.

### Configure services for the selected network

Get the following values from the deployment operator. Do not infer endpoints
from the Passport hostname. The unmodified template checks all five service
variables at startup, even if you only intend to test connecting.

| Flow | Configuration |
| --- | --- |
| Passport | `DAPP_PASSPORT_APP` defaults to `https://preview.midnightpassport.com`. Confirm the network. The template uses `undeployed` for `DAPP_NETWORK_ID` and `midnight:undeployed` for the chain. |
| Chain reads and grant checks | `DAPP_NODE_URL` and `DAPP_INDEXER_URL` on that network. Supply the indexer base URL without `/api/v4/graphql`. |
| Sponsored payments with remote proving | `DAPP_PROVER_URL` for a prover supporting this ACC, `DAPP_PROVER_OPERATOR` for the consent disclosure and `DAPP_SPONSOR_URL` for the exact fee payment endpoint. |
| Signed name verification | `DAPP_NAMES_ROOT` for the matching registry or a compatible names adapter. The template refuses sign-in without a registry. |

If any required values are unavailable, report which ones are missing. You can
still verify the ZIP and type-check the standalone template. Once configured,
run `pnpm exec vite build` to check bundling, then `pnpm dev` and open
`http://localhost:5180`. A successful build alone
does not establish that grants or payments work on the network.

### Load the matching contract

This beta pins [the 36-byte ACC manifest](https://github.com/midnightntwrk/midnight-passport-sdk/blob/a1c17a8002f734dbb6eadc13e80a138c733d616f/packages/contract/generated/passport-manifest.json).
The length applies to the **Passport WebAuthn origin**, including the scheme and
any non-default port. An ordinary browser dApp using a device key can have a
different origin length. A P-256 grantee must also meet the profile.

1. In Vite, add `passportWasm()` from `@midnightntwrk/passport/adapters/browser/vite`.
   Map `passport-acc-contract` to the trusted local `contract/index.js`. This is a
   bundler alias. Copy the runtime resolution rules from `vite.config.ts`.
2. In the browser, create one `browserPlatform` per app namespace. Await
   `platform.loadRuntimes()` before loading the compiled module. Open the build
   once with `openAccBuild(readAcc, () => import('passport-acc-contract'))`
   from `/contract`. Keep the byte reader inside this setup function.
3. Have `readAcc(path)` fetch bytes from `/acc/` and reject failed responses.
   Serve only `passport-manifest.json` and allowlisted `keys/*.verifier` files.
   Keep proving keys and credentials off the client. Replace Vite's development
   proxies with backend routes for `/svc/` and `/acc/` in production.

If the pin fails, check the artifact set before investigating the user's account.
The old 21-byte build requires its matching SDK. Never bypass the hash check.

## Browser grant flow

Offer one **Connect with Passport** button. Omit `account` on first use so
Passport can onboard the user or let them select an account. Preserve the
origin referrer on the trip to Passport. Serve the callback routes directly,
including after a refresh.

For example, this scope allows up to one NIGHT per payment and three NIGHT
in total to a single merchant for one hour. Replace these example limits with
the agreed product limits. Supply the merchant wallet from trusted app configuration.

```ts
import { parsePaymentAddress, toHex } from '@midnightntwrk/passport/core';
import type { GrantRequestInput } from '@midnightntwrk/passport/connect';

export function merchantAllowance(
  wallet: string,
  networkId: string,
): GrantRequestInput['scope'] {
  const { address } = parsePaymentAddress(wallet, networkId, 'unshielded');
  const oneNight = 1_000_000n;
  return {
    operations: ['withdraw_unshielded'],
    read: false,
    bounds: {
      color: '00'.repeat(32),
      perCallCap: oneNight,
      maxCoinValue: oneNight,
      cap: 3n * oneNight,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      recipient: { kind: 'user', value: toHex(address) },
      caller: null,
    },
  };
}
```

1. On load, call `resumeConnection` for the stored grant. On a user gesture,
   call `connect` with `platform`, `origin: location.origin`, a same-origin
   `redirectUri` ending in `/granted`, `authorizer`, `chain`, `scope` and `now`
   in Unix seconds. Include `saved: { grant, module: build.module, indexer }`
   only for the same app and network.
2. For `live`, display the returned grant's **original** limits. For `redirect`,
   navigate to the returned URL. For `pending`, check the previous payment.
   For `unknown`, retry the chain read. Neither condition warrants a new grant.
3. On `/granted`, capture `location.hash` before clearing it with
   `history.replaceState`. Keep the answer in session storage during verification
   so a reload can resume. Exclude it from logs and analytics.
4. Call `receiveGrant({ store: platform.store, lock, module: build.module, indexer }, fragment)`.
   Persist the grant and its address only on `result === 'granted'`. Preserve
   typed bytes and big integers as in `src/store.ts`. Retry temporary indexer
   failures with the same answer. Clear the answer after a definitive result.
5. Provide **Disconnect** to forget local access after resolving pending payments.
   Tell users they can revoke the on-chain grant in Passport under **Apps and agents**.

## Pay safely

- Show the account, recipient, amount and remaining allowance before paying.
  Use integer base units. For this flow use an unshielded wallet address on
  the selected network. A Passport name or account address needs a deposit flow.
- Before remote proving, show the operator and disclosure from `proverDisclosure`.
  Wire consent into `remoteProver` and honor refusal. Keep credentials server-side.
- Acquire a per-grant lock, reload the latest grant and compare it with what
  the user reviewed. Stop if the account, grant ID, opening salt or spent total
  changed. The browser example requires Web Locks for payments.
- Call `withdrawWithGrant` with `grantKey(platform, grant)` in the dApp.
  Persist the updated grant in `onSending` before broadcast and save the
  returned grant on success. Preserve pending state across errors and restarts.
- If a withdrawal is recorded, call `reconcileGrantWithdrawal(indexer, grant)`
  before any further spend. If still pending, wait. Otherwise persist the
  reconciled grant and show the outcome. Never automatically resend on timeout.

## Optional signed sign-in

Use `signInUrl` with a fresh nonce and a short expiry. On `/signed-in`, capture
and clear the fragment, then parse it with `readSignInAnswer`. For a server
session, issue and atomically consume the nonce on the server. Run `verifySignIn`
there against the expected dApp origin, chain, Passport origin and RP ID,
account state and name registry. Its `now` and `toleranceMs` are milliseconds.
Create the session only when verification succeeds. A stored grant alone
does not authenticate a fresh web session.

## Optional spending agent

1. Use a dedicated Jubjub grant key. Call `requestAgentGrant` with the key,
   a label such as `self:coffee`, the approved scope, authorizer, chain,
   Unix seconds and a secure `randomBytes` function. Save `request` and
   present `link` to the owner. The request expires in ten minutes.
2. Call `receiveAgentGrant({ module: build.module, indexer }, request, answer)`.
   On approval, atomically replace the grant for the returned chain, account
   and service. Protect state encoded by `encodeAgentState` as a secret.
   Restore with `decodeAgentState`. Encoding provides no encryption.
3. Use `checkHeldGrant` for the proposed spend. Enforce merchant and amount
   limits in application code outside the language model. Apply the same
   locking, persistence and reconciliation rules as browser payments.
4. For OWS, `owsGrantSigner(wallet, signTypedData)` authorizes **withdrawals only**.
   Confirm how the wallet issues a grant for that same key before implementing
   enrollment. Never substitute a software key for an OWS key or put wallet
   secrets into prompts.

## Verify before handoff

Run the project's build, type checks and tests. Exercise the applicable rows on
a test network with an approved test amount. Report what was actually run,
what remains untested and any missing configuration. Keep secrets out of the report.

| Scenario | Expected result |
| --- | --- |
| First connection, then reload | One approval connects the account. Reload reuses the live grant. |
| Refusal, expiry or revocation | No payment. A fresh request requires user action. |
| Stale tab or interrupted payment | No duplicate spend. Reload recovers the pending state. |
| Wrong network, recipient or ACC | Stop before signing or sending. |
| Replayed sign-in nonce | Reject the second attempt. |
| Agent restart | Restore the same key and grant, including the last spend. |
