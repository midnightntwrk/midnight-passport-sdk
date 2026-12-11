# Midnight Passport SDK

The developer SDK for **Midnight Passport** — the user-facing identity and
wallet layer for the Midnight network. The SDK is the primary programmatic
surface for a user's **Account Custody Contract (ACC)**: onboarding,
authentication, scoped grants, recovery, storage, proving, and the dApp
connector all resolve to authorised interactions with that on-chain account.

> **Status** — The SDK is in development. Use matching workspace packages and the pinned account contract build.

## Documentation

The design lives in [`docs/`](./docs):

- [`sdk-requirements.md`](./docs/sdk-requirements.md) — what the SDK must do, and why.
- [`architecture.md`](./docs/architecture.md) — how it's built: packages, seams, adapters, worked examples.
- [`provider-integration.md`](./docs/provider-integration.md) — what the WaaS provider, the prover, and the sponsor must do.
- [`development-workflow.md`](./docs/development-workflow.md) — the `mn-passport-skills-*` skills that drive development, spec orchestration, and PR / issue traceability.
- [`roadmap/roadmap.md`](./docs/roadmap/roadmap.md) — the order of work.

Component (`[C…]`) and promise (`[P…]`) references in these docs point to the
Midnight Passport **planning workspace**
([midnightntwrk/passport → `docs/plans`](https://github.com/midnightntwrk/passport/tree/main/docs/plans)),
where the component canvases and promises are maintained.

## Packages

The workspace uses the `@midnight-ntwrk/` scope.

- Entry libraries: `mn-passport-owner` (the Passport app), `mn-passport-connect`
  (dApps), and `mn-passport-agent` (agents).
- Foundation: `mn-passport-core`, `mn-passport-contract`, and
  `mn-passport-protocol`.
- `mn-passport-adapter-*`: the shared and Passport-app adapters.

[`architecture.md`](./docs/architecture.md) has the full package map.

## Open an account build

Load the platform runtimes first. Configure one build for the client. In a browser,
serve the pinned manifest and verifier keys under `/acc/` and bundle the trusted
generated module as `passport-acc-contract`. Keep proving keys off the public server.

```ts
import { openAccBuild } from '@midnight-ntwrk/mn-passport-contract';
import { lookupAccount } from '@midnight-ntwrk/mn-passport-owner';

await platform.loadRuntimes();
const build = await openAccBuild(async (path) => {
  const response = await fetch(`/acc/${path}`);
  if (!response.ok) throw new Error(`Failed to load ${path}`);
  return new Uint8Array(await response.arrayBuffer());
}, () => import('passport-acc-contract'));

const account = await lookupAccount({ ...build.owner, indexer, store: platform.store });
```

In Node, supply a file reader and import the matching module. The loader checks
the manifest pin and the generated verifier hashes. Import code only from a trusted
source. Use `build.verifierKey(circuit)` for a verified key. Each account lookup
reads the latest state. A custom registry reader can still use `readFor`.

## Development

Development is spec-driven and harness-assisted — see
[`docs/development-workflow.md`](./docs/development-workflow.md). Every spec is
planned into small, reviewable PRs anchored to a GitHub issue; progress and
backlog are tracked in [`STATE.md`](./STATE.md).

The workflow ships as the **`mn-passport-skills` plugin** in [`mn-passport-skills/`](./mn-passport-skills):
ten skills (`/mn-passport-skills:spec-author`, `/mn-passport-skills:spec-driver`, the four review
lenses, `doc-sync`, `pr-open`, and the `deps` / `devenv` watchers), a PreToolUse
hook that stops
outward actions for human confirmation, and the scripts behind the CI gate
([`.github/workflows/pr-checks.yml`](./.github/workflows/pr-checks.yml)).
Claude Code auto-enables it when you trust the repo (via
`.claude/settings.json`); manual fallback:
`/plugin marketplace add .` then `/plugin install mn-passport-skills@midnight-passport-sdk`.

Prerequisite: the private residual-risk register repo cloned as a sibling at
`../mn-passport-sdk-debts` (checked by `/mn-passport-skills:devenv`).
