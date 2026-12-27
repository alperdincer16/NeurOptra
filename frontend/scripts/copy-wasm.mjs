// The Manifold WASM binary is served from our own origin so that the strict
// Content-Security-Policy (connect-src 'self') holds and on-premises
// installations work without internet access.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const source = join(dirname(require.resolve('manifold-3d')), 'manifold.wasm');
if (!existsSync(source)) throw new Error(`manifold.wasm not found at ${source}`);
mkdirSync(join(root, 'public'), { recursive: true });
copyFileSync(source, join(root, 'public', 'manifold.wasm'));
