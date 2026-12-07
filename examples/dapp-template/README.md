# dApp template

A dApp to copy. It signs in with Passport, asks for an allowance (a grant), and pays under it with no Passport prompt.

## Run it

Set the variables below, then run `pnpm dev`. It serves `http://localhost:5180`. Use `localhost`, not `127.0.0.1`: a passkey cannot use an IP address.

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

Replace each `workspace:*` with a published version, and set `PASSPORT_MANIFEST`.
