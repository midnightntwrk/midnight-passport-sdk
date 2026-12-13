# 0018 — ACC artifact build and publication

Date: 2026/11/16 · Status: **proposed (draft: options only, no option
chosen)** · Builds on: [ADR 0004](./0004-artefact-hashes-committed-compiler-deterministic.md)
Refs: [midnightntwrk/midnight-passport-sdk#75](https://github.com/midnightntwrk/midnight-passport-sdk/issues/75) ·
[midnightntwrk/passport#116](https://github.com/midnightntwrk/passport/issues/116)
Reviewer: the contract owner.

> **Draft status.** This record lays out the options and the pin checklist
> for review with the contract owner. It decides nothing yet. Each open
> decision below gets its choice, and each checklist row gets its state,
> before the record moves to *accepted*.

## Context

The SDK binds to one deployed build of the account contract (ACC). D1
(contract binding) needs that build, E05.03 loads it, E05.04 records it in
the binding version registry, and E04.11 needs its WebAuthn origin length.

**No artifact can be downloaded today.** In the planning workspace
(`midnightntwrk/passport`, `contract/`), the package is `private`, the
generated code and keys are ignored by Git, and there are no releases. The
reference CI keeps its evidence for 14 days. Its keyed lane ("Reference proof
and localnet") runs only on manual dispatch, needs about 12 GiB for the
artifact set, and took 58 minutes for a complete key build
(`contract/REFERENCE-CI.md`). Each consumer compiles locally.

**A build fixes account addresses.** A change to a verifier key, to the
circuits deployed at birth, or to a constructor input changes the address of
every new account (issue #75). Thus, each contract change that lands after
the first pin throws the beta accounts away. That is why this record carries
a pin checklist and not only a channel.

**The records on ownership do not say the same thing.** This draft lists them
side by side and does not reconcile them (question U1 of the
E05.01 spec, `docs/roadmap/specs/E05.01-acc-artifact-build-and-publication.md`).

| Record | Date | What it says |
|---|---|---|
| ADR 0004 | 2026/07/29 | Records the SDK's lean toward contract-repository ownership, with the SDK's committed pin as the interim. Not a decision. |
| passport#116, body | opened 2026/07/29 | Option A, the contract repository publishes; or Option B, the SDK compiles, versions, and ships. The SDK team leaned to A. |
| passport#116, comment | 2026/08/17 | "I don't think there are other options but option B." |
| passport#116, update | 2026/10/22 | "Retain the recorded SDK-owned build and versioning direction." |
| Issue #75 | read 2026/11/16 | "The contract stays in the passport repo, built by the provider and the contract owner." |
| `architecture.md`, "Dependency rules", rule 8 | draft of 2026/11/05 | "The SDK never compiles or owns the ACC. It consumes the published artifact." |

## Already recorded (cited here, not decided here)

1. **The source stays in the passport repo** (`contract/`), and issue #75
   records who builds it: "the provider and the contract owner".
2. **The compiler is deterministic** for a given source and toolchain, on one
   machine. So committed hashes are a real pin (ADR 0004). ADR 0004 verified
   this on compiler 0.31.1, not on the 0.36 toolchain of the pin.
   Reproducibility across machines is untested.
3. **Contents of an artifact** (issue #75): the compiled module, the ledger
   decoder, the verifier keys, the ZKIR, and a manifest. The manifest carries
   the per-file hashes, the compiler version, the zkir version, and the
   wave-1 circuit list for each arm.
4. **What a client loads**: the compiled module, the ledger decoder, and the
   manifest. Only a client that verifies circuits loads the ZKIR and the SRS
   (`sdk-requirements.md`, "Transaction in, proof out").
5. **Proving keys go to the prover, not to clients.** The prover holds them
   or makes them again from the ZKIR and the on-chain verifier key
   (`provider-integration.md`, "Proving keys"). No proof server has that
   second mode yet (`provider-integration.md`, open question 5).
6. **The exact zkir and midnight-zk crate revisions are part of the pin**,
   because the keys change with them (`compatibility.md`, "Toolchain pins").
7. **The interim until upstream publishes** (issue #75): CI builds a pinned
   commit of the passport repo, and the manifest hashes are committed in the
   SDK. *Whose* CI is open (decision O4).

## Open decisions

Each option carries its cost. The draft names no preferred option.

### O1 — The publishing channel

| Option | What it is | Cost |
|---|---|---|
| O1a | A release in the passport repo, built from a tag. The client set and the manifest are release assets. | A release job and a tag policy in the passport repo. The size limits of release assets must be checked for the proving keys (about 12 GiB in total). |
| O1b | An npm package that carries the client set and the manifest only. | A scope and a publisher with rights to it. Under the 7-day cooldown, the SDK cannot adopt a new build for 7 days unless an urgent security patch is recorded. |
| O1c | A container image for the prover that carries the proving keys, beside O1a or O1b for the client set. | A second channel to keep in step. It suits a prover that cannot make keys again from the ZKIR. |
| O1d | No public channel yet: only the interim of "Already recorded", item 7. | No artifact at a stable URL or package name, so acceptance criterion 3 of issue #75 stays open. Every consumer except the SDK keeps compiling. |

### O2 — The version scheme

Every verifier-key change gives new addresses, so in practice each build is a
breaking change for the accounts born on it.

| Option | What it is | Cost |
|---|---|---|
| O2a | A semantic version tag on the passport repo, for example `acc-v3.0.0`. | Semantic rules must say what a minor or a patch means when any key change is breaking. |
| O2b | The on-chain `spec_version` (today 3) plus a build number. | Two builds of the same `spec_version` differ in keys. The build number must be visible, or two builds look the same. |
| O2c | The manifest hash is the identity, and a readable label is secondary. | Content-addressed and exact, but hard for people to read. The label still needs a scheme. |

Whichever scheme wins, it is the key of the binding axis in
`compatibility.md` and of the E05.04 registry (rule 5).

### O3 — When a keyed build runs

| Option | What it is | Cost |
|---|---|---|
| O3a | On every contract commit to `main`. | 58 minutes and about 12 GiB per build (`REFERENCE-CI.md`). The keyed lane is manual today and needs 26 GiB free on the runner. |
| O3b | Only on a release tag. | Commits between tags have no keys. A bug in key generation shows only at the tag. |
| O3c | Manual dispatch (today), with a tag at release. | A release depends on someone running the lane. |

### O4 — Where the interim build runs

| Option | What it is | Cost |
|---|---|---|
| O4a | The passport repo's CI, by extending the keyed reference lane with a publishing step. | Work in the passport repo. It keeps `architecture.md` rule 8 true. |
| O4b | The SDK's CI checks out a pinned passport commit and compiles it. | It contradicts rule 8 ("The SDK never compiles … the ACC"): a `doc-sync`. The SDK's CI gets the Compact toolchain and the long build. |
| O4c | A developer machine, with the hashes committed in the SDK (the practice of ADR 0004). | No CI record of the build. Acceptance criterion 4 of issue #75 (two builds, same verifier-key hashes) needs a second build anyway. |

### O5 — The circuit set of the first build

| Option | What it is | Cost |
|---|---|---|
| O5a | The full roster of today: 52 non-pure circuits, sixteen per arm and four shared (`contract/README.md`). | Circuits that a p256-only start does not use still need keys, waves, and the sponsor's fees. |
| O5b | Drop the circuits that an account born on the p256 arm only no longer needs. | A contract change, so it must land before the pin. It depends on the contract-side PR that removes PRF for user devices (not found on 2026/11/16). |

### O6 — How a new build reaches E05.04

| Option | What it is | Cost |
|---|---|---|
| O6a | A reviewed SDK PR updates the committed manifest (ADR 0004). | Each build needs an SDK release. The pin stays in reviewed Git history. |
| O6b | The registry reads the manifest from the channel at run time and checks it against a published hash or signature. | It needs a signing key or an attestation, and someone who owns it. A wrong manifest then reaches users without an SDK review. |

## Pin checklist for the first build

Issue #75 asks that each row be closed, or carry a recorded decision to
defer it with the cost stated. State as read on 2026/11/16, at passport
commit `9906267`; paths are in `midnightntwrk/passport`.

| # | Item | Why before the pin | State | Evidence | Deferral cost |
|---|---|---|---|---|---|
| 1 | Compiled with Compact 0.36 | Preview requires it | **Open** | `contract/package.json` compiles with `+0.35.0`; `REFERENCE-CI.md` pins Compact 0.35.0 | Preview requires 0.36 (issue #75), so a 0.35 build is not usable on Preview |
| 2 | The open contract changes that alter verifier keys have landed, for example selective device revocation | Their fixes change verifier keys, so addresses | **Open** | `contract/README.md`, erratum 8: removing one device can leave another entry for the same key live. passport#198 is a draft experiment for JubJub only, and it names a production blocker. The PRF-removal PR for user devices: none found | Each change that lands later throws the beta accounts away |
| 3 | The WebAuthn origin length is that of the beta origin | It is fixed at compile time | **Open** | `contract/contracts/account.compact:7` imports `WebAuthn<21>`, so the p256 arm accepts a 21-byte origin only. The beta origin is not named | A beta origin of another length cannot use the p256 arm, the arm of the first owner key |
| 4 | The wave-1 circuit list for the p256 arm is final | It is part of the address | **Open** | `contract/src/wallet/wave-deploy.ts` computes wave 1 as "a prefix of the deposits + initial device's arm" from the verifier-byte budget. No fixed list is published | A later list gives different addresses for the same inputs |
| 5 | Every constructor input is reproducible | It is part of the address | **Open** | The constructor takes `initial_device_boot`, `encryption_key`, `initial_recovery_pk`, `initial_recovery_wrap`, and `veto_window_seconds` (`account.compact:353`). The reference client discards the generated birth secret by default (`contract/README.md`) | The address cannot be computed again from the inputs |

Rows 4 and 5 are partly SDK work (the deploy planner, E04.11). They are on
this list because the build and the planner must agree before the pin.

## Consequences

To be written when the options are chosen. What holds for any choice:

- E05.03 loads a provisional pin until row 1 to row 5 are closed or deferred.
- E04.11 cannot fix the origin length until row 3 is closed.
- The binding axis in `compatibility.md` gets its first row from this build.

## Doc-sync candidates (not edited in this change)

- `architecture.md`, "Dependency rules", rule 8, against the ownership records
  above, and against O4b if chosen.
- `architecture.md`, "Passkey devices: two arms": the 21-byte origin follows
  row 3.
- `architecture.md` and `sdk-requirements.md` still describe a PRF-derived
  JubJub passkey device. Issue #75 assumes the contract-side PR "that removes
  PRF for user devices", and E04.11 (#94) makes the passkey on the p256 arm
  the first owner key. E04.20 (account secrets spec) owns that doc-sync.
- `provider-integration.md`, "Proving keys" (30 circuits, 3.5 GB) and
  `sdk-requirements.md` ("k=15 to 17, … 112 to 224 MB") are stale. The
  roster now has 52 circuits and about 12 GiB of keys (`REFERENCE-CI.md`),
  and a p256 rotation is k=18 with a 448 MiB prover key
  (`contract/P256-MEASUREMENTS.md`).
