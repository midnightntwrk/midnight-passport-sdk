# 0017 — The passkey user ID names the account

Date: 2026/12/01 · Status: proposed
Refs: ADR 0014 · ADR 0016 item 4 · midnightntwrk/midnight-passport-sdk#182

## Context

- On a wiped or new device, the local store is empty. No record names the
  account.
- A mode 1 birth registers the passkey with the 32-byte account address as
  `user.id` (ADR 0016 item 4). A synced passkey keeps its `user.id`.
- A discoverable sign-in, with no credential list, gives the `user.id` as
  `userHandle`.
- One P-256 signature fits two public keys. The account ledger lists each
  device entry, and each entry commits to one key.

## Decision

1. **The pointer.** The passkey's `user.id` is the account address. The SDK
   keeps no other pointer for a new device.
2. **The lookup.** `findAccountByPasskey` asks for one discoverable sign-in.
   It reads the address from `userHandle`, then the account state. It
   recovers the two keys that fit the signature. The account is found only
   when exactly one of them has a live device entry for the site's policy.
3. **Results.** Found, no passkey, no account, or not a device. WebAuthn
   tells no dismissal from no passkey, so both read as no passkey. An
   unreachable indexer rejects with `IndexerUnreachableError`. An unknown
   build rejects with the registry's error.
4. **What the new device can do.** It signs owner calls with the passkey.
   It cannot open the authority key or the viewing key. Their wraps exist
   only in the record of the first device (ADR 0014 items 1 and 2).

## How this refines ADR 0014

ADR 0014 says that after a wipe the app cannot find the account. That is
no longer true for a mode 1 account. The rest of that paragraph holds: the
wipe still loses the viewing key and the authority key.

## Consequences

- The `user.id` links the passkey to the account. The authenticator and any
  sync provider of the passkey can read it.
- A mode 0 passkey has a random `user.id`, so it finds no account.
- An account that is not active yet is not found on a new device. Only the
  first device holds its temporary key.
- The lookup saves nothing locally. A later lookup costs one more prompt, and
  a birth on that device is not refused.
- A new device cannot add circuits or read private deposits until a backup
  of the two wraps exists.
