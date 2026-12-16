# Midnight Passport

Install the SDK with `npm install @midnightntwrk/passport@beta`.

Import the entry for your application. Use `@midnightntwrk/passport/connect`
in a dApp, `@midnightntwrk/passport/agent` in an agent, and
`@midnightntwrk/passport/owner` only in the Passport app.

```ts
import { browserPlatform } from '@midnightntwrk/passport/adapters/browser';
import { createIndexer } from '@midnightntwrk/passport/adapters/indexer';
import { requestGrant } from '@midnightntwrk/passport/connect';
```

If you use `@midnightntwrk/passport/adapters/names` for Midnames resolution
or registration, install its optional peer with `npm install @midnames/sdk@4.0.0-preview.1`.
Other entry points work without Midnames.

For Vite, use `passportWasm` from `@midnightntwrk/passport/adapters/browser/vite`.
See the [dApp template](https://github.com/midnightntwrk/midnight-passport-sdk/tree/develop/examples/dapp-template)
for grant requests, sign-in, and payments.
