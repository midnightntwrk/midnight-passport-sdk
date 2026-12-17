# 0016 — Secrets and network of a signed-bootstrap birth

Date: 2026/11/29 · Status: proposed
Refs: ADR 0014 · ADR 0015 · passport #213 and #216 (`SIGNED-BOOTSTRAP.md`) ·
MIP-0008 "CAIP-2 Network Identifiers for Midnight" (draft, in
`midnightntwrk/midnight-improvement-proposals`)

## Context

- In a mode 1 birth (passport 941b1b3), the deploy comes first. The
  passkey is registered after it, with the account address as `user.id`.
- The deploy holds the authority key, the viewing public key, and the
  temporary JubJub key. So these three secrets exist before any passkey,
  and no PRF output can wrap them yet.
- The constructor seals a network domain: the CAIP-2 ID, the genesis hash,
  and an anchor block. The reference accepts height 0 with the genesis
  hash as the anchor, and its conformance test uses that default.

## Decision

The product owner decided items 1 and 3 on 2026/11/29. On 2026/11/30 the
product owner decided that the CAIP-2 rule of item 3 follows MIP-0008.

1. **Secrets before the passkey.** The authority, viewing, and temporary
   secrets are random. Until the passkey exists, each one is an
   AES-256-GCM wrap under one non-extractable WebCrypto key of the device.
   The platform adapter keeps that key in IndexedDB. The kernel does the
   encryption, so no plaintext leaves it.
2. **After registration**, the kernel wraps the three secrets again under
   the PRF. It saves the record, and only then deletes the device key. The
   temporary key uses the authority PRF input with its own tag. It is
   dropped after activation.
3. **Network.** The network ID, the genesis hash, and the anchor come from
   the SDK config for each network. The default anchor is height 0 and the
   genesis hash. The CAIP-2 rule follows MIP-0008:
   - The CAIP-2 ID is `midnight:<networkId>`, in the lowercase registry
     spelling. A config with another ID is refused.
   - MIP-0008 registers `mainnet`, `preprod`, and `preview`, each with the
     hash of its block 0. For these names, the config genesis hash must be
     the registry hash.
   - Other names, such as `undeployed`, are refused unless the caller sets
     an explicit local mode.
   - The SDK does not read the block 0 hash from the node or the indexer
     yet (MIP-0008 "Chain-instance verification", step 3).
4. **`user.id`.** A birth registers the passkey with the 32-byte account
   address as `user.id`. The SDK marks the record before the create. After a stop before the save,
   a sign-in finds the passkey by that user handle, and a second
   signature gives its public key.
5. **Record.** A birth writes record version 2. It keeps the network
   domain, the boot commitment, the temporary public key, and the policy,
   and has no salt.
6. **No mode 0 birth.** The product owner decided on 2026/11/30 that the SDK
   births in mode 1 only. The contract keeps mode 0 and its activation
   circuit, but no birth plan deploys that circuit. A stored version 1
   record (mode 0) does not read, so the SDK does not support a local dev
   account from a mode 0 birth.

## Client rules of the amendment

The MIP-0013 amendment §5 (passport 110cdc9) sets rules for the client. On
2026/11/30 the product owner decided that the SDK meets each one.

- **A passkey in the profile.** The registration asks for one sign-in after
  the create, every time. Its challenge is the activation challenge of the
  new key, so the same assertion gives the PRF and approves the activation:
  a birth takes two prompts. The SDK checks it against the contract profile
  before the temporary key signs and before it saves the passkey. On a
  failure it throws
  `AssertionProfileError` and clears the mark, so the next run can create a
  passkey on another authenticator. The amendment stores the credential ID
  before the first sign-in. The SDK does not: after a stop, the mark and a
  sign-in with no credential ID find the passkey.
- **No silent replacement.** A dismissed sign-in keeps the mark, so the next
  run searches again and creates nothing. WebAuthn does not tell a
  dismissal from a missing passkey. The SDK exports
  `discardPendingPasskey` for a "start again" action. The app calls it only
  after the user confirms.
- **One registration across tabs.** The platform seam has an optional
  `lock(name, fn)`. The browser adapter uses Web Locks, and the Node.js
  adapter locks inside the process. `runBirth` holds the lock of the
  account from the deploy through the activation submit. Inside the lock it
  reads the record again, waits for a payment in flight, and then reads the
  chain. A platform with no lock,
  such as an insecure context, runs as before.
- **A stored approval.** The registration stores the activation intent,
  the checked passkey assertion, and the full temporary signature in the
  record, with the passkey. They hold no secret. A resume on the dormant
  account builds from them, with no activation prompt and no new
  signature. It checks the stored intent against the record first. The
  record drops them with the temporary wrap, once the activation is final.
  A resume that opens the keys still reads the PRF once. A registration that
  finds its passkey after a stop stores no approval. Then the activation
  prompts, and the run stores the approval before the proof.

## How this refines ADR 0014 and ADR 0015

- ADR 0014 item 1: the authority key is still the account's own key from
  the deploy. It waits under the device key, so no authority move is
  needed. This closes open question 5.
- ADR 0014 item 6: a mode 1 birth has no boot salt.
- ADR 0014 "No network id goes in": in mode 1 the network domain goes in.
  The activation reads it from the account state, so it does not stop a
  replay on another network.
- ADR 0015 decision 2 (a random `user.id`) no longer applies.
- ADR 0011 item 5: the platform seam also gives non-extractable device
  keys. Only the kernel encrypts with them.

## Consequences

- Until registration ends, a script on the Passport origin can use the
  device key with no tap. This is the cost that ADR 0014 refused for the
  authority key at rest. It is accepted for this short window only.
- The reference compares the configured network with a trusted chain
  adapter. The SDK does not, by item 3. A wrong anchor, or a node of another
  chain with a registered name, still deploys, and that account activates.
  Its sealed domain then names another chain.
- MIP-0008 is a draft. The SDK keeps its registry as constants, so a change
  to the registry needs an SDK release.
- A wipe between the deploy and the registration loses the account.
- A birth learns that the passkey has no PRF, or no user verification, only
  after the deploy is paid. The secrets then stay under the device key.
