# Midnight Passport SDK

The developer SDK for **Midnight Passport** — the user-facing identity and
wallet layer for the Midnight network. The SDK is the primary programmatic
surface for a user's **Account Custody Contract (ACC)**: onboarding,
authentication, scoped grants, recovery, storage, proving, and the dApp
connector all resolve to authorised interactions with that on-chain account.

> **Integrating Passport?** Follow the [beta integration guide](./docs/passport-integration.md)
> or give it to your coding assistant. The dApp template also includes a
> [project skill](./examples/dapp-template/.claude/skills/dapp-template/SKILL.md).

## Try the SDK from source

Use Node.js 22.15+ and pnpm 10.34.4 from the repository root. The following
checks work offline after installation. They need no keyed ACC build, provider
login or private risk register.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm --filter @passport-internal/agent test
pnpm --filter passport-dapp-template build
```

- **dApps** — [Run the template](./examples/dapp-template/README.md) to connect,
  sign in and spend under a grant. Its build command checks TypeScript. The dev
  server needs the matching contract and services.
- **Agents** — [Sign an example request](#sign-an-agent-request) or follow the
  [request and approval tests](./packages/agent/test/ceremony.test.ts).
- **Passport apps** — [Load a build](#open-an-account-build) and see the
  [account setup flow](./examples/passport-page/src/flow.ts).

## Documentation

The design lives in [`docs/`](./docs):

- [`sdk-requirements.md`](./docs/sdk-requirements.md) — what the SDK must do, and why.
- [`architecture.md`](./docs/architecture.md) — how it's built: packages, seams, adapters and proposed APIs.
- [`provider-integration.md`](./docs/provider-integration.md) — what the WaaS provider, the prover, and the sponsor must do.
- [`development-workflow.md`](./docs/development-workflow.md) — the `mn-passport-skills-*` skills that drive development, spec orchestration, and PR / issue traceability.
- [`roadmap/roadmap.md`](./docs/roadmap/roadmap.md) — the order of work.

Component (`[C…]`) and promise (`[P…]`) references in these docs point to the
Midnight Passport **planning workspace**
([midnightntwrk/passport → `docs/plans`](https://github.com/midnightntwrk/passport/tree/main/docs/plans)),
where the component canvases and promises are maintained.

## One SDK package

Run `npm install @midnightntwrk/passport@beta` and import the entry point for your role.
For the matching contract files, follow the [ACC download and verification steps](./docs/passport-integration.md#download-the-acc-client-files).

- Use `/connect` in a dApp, `/agent` for an agent and `/owner` in the Passport app.
- Use `/core`, `/core/chain`, `/contract` and `/protocol` for lower-level operations.
- Import adapters from `/adapters/<name>`. Browser build plugins have their own
  `/adapters/browser/vite` and `/adapters/browser/esbuild` entry points.

If you use `@midnightntwrk/passport/adapters/names` for Midnames resolution
or registration, install its optional peer with `npm install @midnames/sdk@4.0.0-preview.1`.
Other entry points work without Midnames.

The [export map](./passport/package.json) lists all supported paths.
The private projects under `packages/` enforce the [dependency rules](./docs/architecture.md).

## Sign an agent request

After building, run this from the repository root. It signs a request for a
disposable software key. No grant is issued and no transaction is sent.

```sh
(
cd packages/agent
node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto';
import {
  be32, createSoftwareKeyProvider, randomJubjubScalar, requestAgentGrant,
} from '@midnightntwrk/passport/agent';

const key = createSoftwareKeyProvider({
  scheme: 'jubjub', secretKey: be32(randomJubjubScalar(randomBytes)),
});
const now = Math.floor(Date.now() / 1000);
const ask = await requestAgentGrant({
  key, now, randomBytes, label: 'self:demo',
  chain: 'midnight:undeployed', authorizer: 'https://passport.example',
  scope: {
    operations: ['withdraw_unshielded'], read: false,
    bounds: {
      color: '00'.repeat(32), perCallCap: 100n, cap: 200n, maxCoinValue: 100n,
      expiresAt: now + 3600, recipient: null, caller: null,
    },
  },
});
console.log(new URL(ask.link).protocol); // midnight-passport:
JS
)
```

The caps are in atomic units. For a real request, use the Passport origin for
your network and keep the signing key. Give the owner `ask.link` privately.
Pass `ask.request` and the returned answer to `receiveAgentGrant` with the
matching module and indexer. The owner has ten minutes to respond. The example
grant itself expires an hour after the request. `owsGrantSigner` supports
withdrawals under an existing grant only.

## Open an account build

Load the platform runtimes first. Configure one build for the client. In a browser,
serve the pinned manifest and verifier keys under `/acc/` and bundle the trusted
generated module as `passport-acc-contract`. Map the alias to the generated
`contract/index.js` in Vite and to `contract/index.d.ts` in TypeScript. See
[the template configuration](./examples/dapp-template/vite.config.ts) for the
`passportWasm()` plugin and routes. Keep proving keys off the public server.
This example assumes a same-origin indexer proxy at `/svc/indexer`.

```ts
import { browserPlatform } from '@midnightntwrk/passport/adapters/browser';
import { createIndexer } from '@midnightntwrk/passport/adapters/indexer';
import { openAccBuild } from '@midnightntwrk/passport/contract';
import { lookupAccount } from '@midnightntwrk/passport/owner';

const platform = browserPlatform();
await platform.loadRuntimes();
const indexer = createIndexer({
  indexerUrl: new URL('/svc/indexer/api/v4/graphql', location.origin).href,
  http: platform.http,
});
const build = await openAccBuild(async (path) => {
  const response = await fetch(`/acc/${path}`);
  if (!response.ok) throw new Error(`Failed to load ${path}`);
  return new Uint8Array(await response.arrayBuffer());
}, () => import('passport-acc-contract'));

const account = await lookupAccount({ ...build.owner, indexer, store: platform.store });
```

In Node, supply a file reader and import the matching module. The loader checks
the manifest pin and the generated verifier hashes. Import code only from a trusted
source. Use `build.verifierKey(circuit)` for a verified key. An empty local store
returns `{ state: 'none' }`. A stored account triggers a chain lookup. A custom registry reader can still use `readFor`.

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

For the contributor workflow, clone the private residual-risk register as a sibling at
`../mn-passport-sdk-debts` (checked by `/mn-passport-skills:devenv`).
