# dApp template

A dApp to copy. It signs in with Passport, asks for an allowance (a grant), and pays under it with no Passport prompt.

The template installs `@midnames/sdk` explicitly because it uses the names adapter to verify sign-in.

## Run it

For the published beta, [copy the template](#copy-it-out-of-the-sdk-repo).
For development inside the SDK workspace, first [install and build the SDK](../../README.md#try-the-sdk-from-source).
From the SDK root, export the variables below in your shell and run
`pnpm --filter passport-dapp-template dev`. The Vite config reads
`process.env` directly. Use absolute paths to the build and manifest.
The dev server uses `http://localhost:5180`. The pinned ACC requires a 36-byte Passport origin, including the scheme and any non-default port. The default uses the hosted preview. For a local Passport, use a trusted HTTPS origin of the same length, for example `https://passport.localhost.test:5193`, and map its host to loopback.

| Variable | Default | What it is |
|---|---|---|
| `PASSPORT_ACC_DIR` | required | The extracted ACC client directory containing `contract/` and `keys/`. |
| `PASSPORT_MANIFEST` | in-repo manifest only | `passport-manifest.json`. Its hash must match the pin. |
| `DAPP_NODE_URL` | required | The node. |
| `DAPP_INDEXER_URL` | required | The indexer, without `/api/v4/graphql`. |
| `DAPP_SPONSOR_URL` | required | The sponsor's pay endpoint, exact. |
| `DAPP_PROVER_URL` | required | The proving service. |
| `DAPP_PROVER_OPERATOR` | required | Who runs the proving service. It goes into the prover consent record. |
| `DAPP_PASSPORT_APP` | `https://preview.midnightpassport.com` | The Passport app origin, on the same network. |
| `DAPP_NETWORK_ID` | `undeployed` | The network. The chain is `midnight:<id>`. |
| `DAPP_NAMES_ROOT` | none | The name registry root, hex. |
| `DAPP_PORT` | `5180` | |

## The flow

1. **Connect with Passport** opens Passport to approve an allowance. A new user can create a Passport in the same visit. The verified grant connects the account on return to `/granted`.
2. **Pay** spends under that grant. Enter an unshielded wallet address (`mn_addr…`) on the same network. Passport accounts and names need a deposit.
3. On reload, `resumeConnection` checks the stored grant against the account and chain. A live allowance is ready to spend. `connect` reuses it under the original limits or returns a redirect URL when a new grant is needed. Resolve unfinished payments or retry an unknown status first.
4. **More options** lets you replace a live allowance or request a separate signed sign-in. Use the latter when you need a fresh identity assertion. The dApp checks the signature and name against the account and registry.
5. **Disconnect** forgets the account and allowance in this browser. The next connection can use another Passport. Revoke the old allowance in **Apps and agents** in Passport.

The dApp asks before sending private inputs to a remote prover. It remembers acceptance for that operator and disclosure version. Declining stops the payment before proving.

## Files

- `src/passport.ts`: all SDK wiring.
- `src/names.ts`: the name registry for the sign-in check.
- `src/env.d.ts`: the type of the compiled contract module.
- `.claude/skills/dapp-template/SKILL.md`: a skill for an agent that works on this project.
- `vite.config.ts`: the dev server is also the dApp's backend. It proxies the services under `/svc/` (a prover or sponsor may send no CORS headers) and serves the manifest and verifier keys under `/acc/`.

## Before production

- Check the sign-in on your server, and keep the used nonces there. `verifySignIn` runs in Node too.
- With no name registry, every sign-in is refused as `name`. Do not trust the name that comes with a sign-in.
- Serve `/svc/` and `/acc/` from your own backend. Never serve a proving key.
- Store the grant that `pay` gives to `save`, before and after each payment. If a payment stops, choose **Check previous payment**. This checks the saved transaction IDs without sending again. Wait for a final result before paying again.
- Passport takes the dApp origin from the referrer. A page with a `no-referrer` or `same-origin` policy fails the grant.

## Copy it out of the SDK repo

Copy this folder including `.claude/` outside the workspace, excluding
`node_modules/`, `dist/` and `dist-test/`. In the copy, use Node 22 and pnpm
10.34.4. Keep the names peer for the template's sign-in flow.

```sh
npm pkg set 'dependencies.@midnightntwrk/passport=0.1.0-beta.0'
pnpm install
pnpm run build
```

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

Export the five required service variables from [Run it](#run-it) using values
from your deployment operator. Set `DAPP_NAMES_ROOT` for signed name verification.
The `build` script runs TypeScript only. With the environment exported, use
`pnpm exec vite build` to verify bundling. Run `pnpm dev` in the copy and open
`http://localhost:5180`.

### Alternative for an unreleased SDK checkout

For a `0.0.0` checkout, run `pnpm run check:packed` after building the SDK.
Copy the template outside the workspace, excluding `node_modules/`, `dist/`
and `dist-test/`. Copy `node_modules/.pack/` from the SDK root to `packs/`
in the new project. Also copy `packages/contract/generated/passport-manifest.json`
to the new project root.

In the fresh copy, use pnpm 10.34.4 and the following commands.

```sh
npm pkg set 'dependencies.@midnightntwrk/passport=file:packs/midnightntwrk-passport-0.0.0.tgz'
pnpm install
pnpm run build
export PASSPORT_MANIFEST="$PWD/passport-manifest.json"
```

Export the other variables from the table and run `pnpm dev`.
