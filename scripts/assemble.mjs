// Keep independent TypeScript projects and their import boundaries. Publish only
// built modules, with workspace imports resolved by the public export map.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUNDLED } from './bundle-packages.mjs';
import { SCOPE } from './dependency-graph.mjs';
import { parseJson } from './json.mjs';

const out = 'passport/dist';
const manifest = /** @type {{name:string, exports:Record<string,{default:string}>}} */ (
  parseJson(readFileSync('passport/package.json', 'utf8'))
);
const roots = new Set(Object.values(manifest.exports).map((e) => e.default));
rmSync(out, { recursive: true, force: true });
for (const dir of readdirSync('packages')) {
  if (dir === 'dev') continue;
  const input = join('packages', dir, 'dist');
  for (const file of readdirSync(input, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.d.ts') && !file.endsWith('.js')) continue;
    if (
      BUNDLED.includes('packages/' + dir) &&
      file.endsWith('.js') &&
      !roots.has('./dist/' + dir + '/' + file)
    )
      continue;
    const target = join(out, dir, file);
    mkdirSync(dirname(target), { recursive: true });
    const text = readFileSync(join(input, file), 'utf8')
      .replace(/^\/\/# sourceMappingURL=.*$/gm, '')
      .replaceAll(SCOPE + 'adapter-', manifest.name + '/adapters/')
      .replaceAll(SCOPE, manifest.name + '/');
    writeFileSync(target, text);
  }
}
copyFileSync('LICENSE', 'passport/LICENSE');
