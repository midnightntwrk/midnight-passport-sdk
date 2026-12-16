import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { passportWasm } from '@midnightntwrk/passport/adapters/browser/vite';

const here = fileURLToPath(new URL('.', import.meta.url));
const env = (name: string, fallback = ''): string => process.env[name] ?? fallback;
const REQUIRED = [
  'PASSPORT_ACC_DIR',
  'DAPP_NODE_URL',
  'DAPP_INDEXER_URL',
  'DAPP_SPONSOR_URL',
  'DAPP_PROVER_URL',
  'DAPP_PROVER_OPERATOR',
];

// Until a package ships the compiled contract, it comes from a keyed build on disk.
const ACC_DIR = env('PASSPORT_ACC_DIR');
const MANIFEST = env(
  'PASSPORT_MANIFEST',
  join(here, '../../packages/contract/generated/passport-manifest.json'),
);

// A prover or sponsor may send no CORS headers. This server is the dApp's backend for them.
const SERVICES: Record<string, string> = {
  node: env('DAPP_NODE_URL'),
  indexer: env('DAPP_INDEXER_URL'),
  sponsor: env('DAPP_SPONSOR_URL'),
  prover: env('DAPP_PROVER_URL'),
};

const config = {
  passportApp: env('DAPP_PASSPORT_APP', 'https://preview.midnightpassport.com'),
  networkId: env('DAPP_NETWORK_ID', 'undeployed'),
  proverOperator: env('DAPP_PROVER_OPERATOR'),
  namesRoot: env('DAPP_NAMES_ROOT'),
};

// Only the manifest and the verifier keys leave the build. A client never needs a proving key.
function accFiles(): Plugin {
  return {
    name: 'dapp-acc-files',
    // Only redirect the compiler's bare import. The protocol module itself
    // re-exports that runtime and must resolve its own pinned dependency.
    resolveId(id, importer) {
      if (
        id === '@midnight-ntwrk/compact-runtime' &&
        importer === join(ACC_DIR, 'contract/index.js')
      ) {
        return fileURLToPath(
          import.meta.resolve('@midnightntwrk/midnight-js-protocol/v9/compact-runtime'),
        );
      }
    },
    configureServer(server) {
      server.middlewares.use('/acc', (request, response, next) => {
        const path = (request.url ?? '/').split('?')[0]?.replace(/^\/+/, '') ?? '';
        const file =
          path === 'passport-manifest.json'
            ? MANIFEST
            : /^keys\/[A-Za-z0-9_]+\.verifier$/.test(path)
              ? join(ACC_DIR, path)
              : undefined;
        if (file === undefined || !existsSync(file)) {
          next();
          return;
        }
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        createReadStream(file).pipe(response);
      });
    },
  };
}

export default defineConfig(() => {
  const missing = REQUIRED.filter((name) => env(name) === '');
  if (missing.length > 0) throw new Error(`Set ${missing.join(', ')} (see README.md).`);
  return {
    server: {
      port: Number(env('DAPP_PORT', '5180')),
      strictPort: true,
      // A passkey cannot use an IP address.
      host: 'localhost',
      fs: { allow: [here, ACC_DIR] },
      proxy: Object.fromEntries(
        Object.entries(SERVICES).map(([name, target]) => [
          `/svc/${name}`,
          {
            target,
            changeOrigin: true,
            ws: name === 'indexer' || name === 'node',
            // `/svc/<name>` alone goes to the target URL exactly, with no slash added.
            rewrite: (path: string) => path.slice(`/svc/${name}`.length),
          },
        ]),
      ),
    },
    // The compiled contract lives outside the project, so it must use this project's runtimes.
    resolve: {
      alias: {
        'passport-acc-contract': join(ACC_DIR, 'contract/index.js'),
      },
      dedupe: ['@midnightntwrk/ledger-v9'],
    },
    define: { __DAPP_CONFIG__: JSON.stringify(config) },
    plugins: [passportWasm(), accFiles()],
  };
});
