---
name: dapp-template
description: Work on a dApp made from the Midnight Passport dApp template — set it up, change the allowance, and keep the Passport rules. Use when someone starts a dApp from this project, changes how it signs in, asks for a grant, or pays, or asks how connect is wired with the browser, prover, and broadcast adapters.
---

# dapp-template: a Passport dApp

This project comes from the SDK's `examples/dapp-template`. Its README has the variables and the flow.

## Make a project

1. Copy the template folder to the new place, with this `.claude/` folder. Do not copy `node_modules/` or `dist*/`.
2. For an unreleased SDK follow "Copy it out of the SDK repo" in the template README. For a published SDK, set the name and replace each `workspace:*` with a published version. Use the same version for every `@midnight-ntwrk/mn-passport-*` package.
3. Set `PASSPORT_ACC_DIR` to a keyed ACC build and `PASSPORT_MANIFEST` to the pinned `passport-manifest.json`. No package ships them yet.
4. Set the service variables of the README, and `DAPP_PASSPORT_APP` to the Passport app of the same network. Run `pnpm install`, then `pnpm dev`.
5. Choose **Connect with Passport**, approve the allowance and reload. Check that the account stays connected. For a separate signed name, use **More options** → **Sign in with Passport**.

## Change it

- The allowance is `allowance()` in `src/main.ts`. Ask for the least the dApp needs. Leave `maxCoinValue` equal to `perCallCap` when there is no shielded operation.
- All SDK calls are in `src/passport.ts`. Keep the UI out of it.
- Never onboard a user in the dApp and never drive an owner key (rule 11). A user with no account goes to Passport through `openConnection` with no account.
- Ask before remote proving (rule 2). Keep the consent hook and its operator and disclosure version checks in place for grant payments.
- Passport takes the dApp origin from the referrer. Do not give the page a `no-referrer` or `same-origin` policy, or the grant fails.

## Before it goes live

Follow the README section "Before production". The sign-in check and the nonces move to the server. The `/svc/` and `/acc/` routes move to the dApp's backend.

## Smoke test

In the SDK repo, `tests/connect-template-local.test.mjs` runs the template's own dev server on a local node: a new user, the grant, and the sign-in. With `MN_LOCAL_FUNDER_URL` it also checks refusals, prover consent, payment and reload. It needs the `MN_LOCAL_*` variables and `ACC_ARTIFACT_DIR` (see `tests/local-node.mjs`).
