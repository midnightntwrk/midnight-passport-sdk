---
name: dapp-template
description: Set up or modify a Midnight Passport template dApp. Use for ACC installation, service configuration, browser grants, signed sign-in and payments.
---

# dapp-template: a Passport dApp

This project comes from the SDK's `examples/dapp-template`. Its README has the variables and the flow.

## Set up a standalone dApp

1. Read the project README and package manifest. For a standalone copy of this
   template, follow [Copy it out of the SDK repo](../../../README.md#copy-it-out-of-the-sdk-repo).
   Keep `.claude/`. Replace `workspace:*` with `0.1.0-beta.0` before installing.
   Keep `@midnames/sdk@4.0.0-preview.1` for the template's name verification.
2. Download the [matching client ZIP](https://github.com/midnightntwrk/midnight-passport-sdk/releases/download/v0.1.0-beta.0/passport-acc-client-0.1.0-beta.0.zip).
   Run the README's checksum and `openAccArtifact` checks before importing the
   module. Export `PASSPORT_ACC_DIR` and `PASSPORT_MANIFEST`. For a remote
   prover the client needs no proving keys or ZKIR. Never bypass a pin mismatch.
3. Confirm the Passport origin and network with the operator. This beta uses
   36-byte Passport origins. The template defaults to `https://preview.midnightpassport.com`
   and `undeployed`. The browser dApp can run at `http://localhost:5180`.
4. Obtain `DAPP_NODE_URL`, `DAPP_INDEXER_URL` (base), `DAPP_SPONSOR_URL` (exact
   pay endpoint), `DAPP_PROVER_URL` and `DAPP_PROVER_OPERATOR` for that deployment.
   Export them in the shell running Vite. Set `DAPP_NAMES_ROOT` for sign-in.
   If service details are missing, report them and run the local checks only.
5. Run `pnpm run build` for type checking. With the environment exported, run
   `pnpm exec vite build` to check bundling and `pnpm dev` to test the app. Choose **Connect with Passport**, approve the allowance and reload.
   Verify reuse of the live allowance. Test separate sign-in through **More options**
   when a registry is configured.

## Change it

- The allowance is `allowance()` in `src/main.ts`. Ask for the least the dApp needs. Leave `maxCoinValue` equal to `perCallCap` when there is no shielded operation.
- All SDK calls are in `src/passport.ts`. Keep the UI out of it.
- Never onboard a user in the dApp and never drive an owner key. A user with no account goes to Passport through `openConnection` with no account.
- Ask before remote proving. Keep the consent hook and its operator and disclosure version checks in place for grant payments.
- Passport takes the dApp origin from the referrer. Do not give the page a `no-referrer` or `same-origin` policy, or the grant fails.
- Save the grant in `onSending` and again after success under the same lock.
  Reconcile an interrupted payment before another spend. Disconnect clears
  local state. The user can revoke the grant in Passport.

## Before it goes live

Follow the README section "Before production". The sign-in check and the nonces move to the server. The `/svc/` and `/acc/` routes move to the dApp's backend.

## Smoke test

In the SDK repo, `tests/connect-template-local.test.mjs` runs the template's own dev server on a local node: a new user, the grant, and the sign-in. With `MN_LOCAL_FUNDER_URL` it also checks refusals, prover consent, payment and reload. It needs the `MN_LOCAL_*` variables and `ACC_ARTIFACT_DIR` (see `tests/local-node.mjs`).
