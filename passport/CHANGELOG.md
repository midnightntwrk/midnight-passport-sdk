# Changelog

## 0.1.0-beta.0

### Minor Changes

- 33d64f2: Ship Passport as one ESM package with separate entry points for dApps, agents, the Passport app and adapters. Import from `@midnightntwrk/passport/connect`, `@midnightntwrk/passport/agent` or `@midnightntwrk/passport/owner`.
  
  The names adapter uses an optional peer. Install `@midnames/sdk@4.0.0-preview.1` only when using `@midnightntwrk/passport/adapters/names`.

### Patch Changes

- a1c17a8: Use the ACC from `midnightntwrk/passport@ad49262` for 36-byte Passport origins, including preview and staging. Replace the compiled module, manifest and verifier keys together. Accounts created with the earlier 21-byte build require the previous SDK.
