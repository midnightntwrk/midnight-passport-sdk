# dApp template

A dApp to copy. It signs in with Passport, asks for an allowance (a grant), and pays under it with no Passport prompt.

## Run it

First [install and build the SDK](../../README.md#try-the-sdk-from-source).
From the SDK root, export the variables below in your shell and run
`pnpm --filter passport-dapp-template dev`. The Vite config reads
`process.env` directly. Use absolute paths to the build and manifest.
The dev server uses `http://localhost:5180`. For local passkey testing, open Passport on `localhost` as well. Keep the two apps on separate ports.

| Variable | Default | What it is |
|---|---|---|
| `PASSPORT_ACC_DIR` | required | The keyed ACC build: its `contract/` and `keys/` folders. |
| `PASSPORT_MANIFEST` | the SDK's pinned manifest | `passport-manifest.json`. Its hash must match the pin. |
| `DAPP_NODE_URL` | required | The node. |
| `DAPP_INDEXER_URL` | required | The indexer, without `/api/v4/graphql`. |
| `DAPP_SPONSOR_URL` | required | The sponsor's pay endpoint, exact. |
| `DAPP_PROVER_URL` | required | The proving service. |
| `DAPP_PROVER_OPERATOR` | required | Who runs the proving service. It goes into the prover consent record. |
| `DAPP_PASSPORT_APP` | `http://localhost:5193` | The Passport app origin, on the same network. |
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

For this `0.0.0` checkout, run `pnpm run check:packed` after building the SDK.
Copy the template outside the workspace, excluding `node_modules/`, `dist/`
and `dist-test/`. Copy `node_modules/.pack/` from the SDK root to `packs/`
in the new project. Also copy `packages/contract/generated/passport-manifest.json`
to the new project root.

In the fresh copy, use pnpm 10.34.4 and the following commands. The overrides
make transitive Passport dependencies use the same archives as the app.

```sh
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const overrides = {};
for (const [name, version] of Object.entries(pkg.dependencies)) {
  if (version === 'workspace:*') {
    pkg.dependencies[name] = overrides[name] = `file:packs/${name.slice(1).replace('/', '-')}-0.0.0.tgz`;
  }
}
overrides['@midnight-ntwrk/mn-passport-protocol'] =
  'file:packs/midnight-ntwrk-mn-passport-protocol-0.0.0.tgz';
pkg.pnpm = { overrides };
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
JS
pnpm install
pnpm run build
export PASSPORT_MANIFEST="$PWD/passport-manifest.json"
```

Export the other variables from the table and run `pnpm dev`. For a published
release, replace each `workspace:*` in a fresh copy with the matching version.
Keep the pinned manifest and skip the local archives and overrides.
