import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';

const ROOT = path.join(import.meta.dirname, '..');
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

/**
 * Reads and compresses every CSS and JavaScript file once at startup.
 * Their URL contains a hash of their content, so browsers can cache them
 * forever and still get the new version as soon as a file changes.
 */
export function loadAssets() {
  const files = new Map([
    ['/js/socket.io.js', path.join(ROOT, 'node_modules/socket.io/client-dist/socket.io.esm.min.js')],
  ]);
  for (const folder of ['css', 'js']) {
    for (const name of readdirSync(path.join(ROOT, 'public', folder))) {
      files.set(`/${folder}/${name}`, path.join(ROOT, 'public', folder, name));
    }
  }

  const hash = createHash('sha256');
  const assets = new Map();
  for (const [url, file] of files) {
    const identity = readFileSync(file);
    hash.update(url).update(identity);
    assets.set(url, {
      type: TYPES[path.extname(url)],
      bodies: { br: brotliCompressSync(identity), gzip: gzipSync(identity), identity },
    });
  }

  return {
    base: `/assets/${hash.digest('hex').slice(0, 12)}`,
    serve(req, res, next) {
      const asset = assets.get(req.path);
      if (!asset) return next();
      const encoding = req.acceptsEncodings('br', 'gzip') || 'identity';
      res.set({
        'Content-Type': asset.type,
        'Cache-Control': 'public, max-age=31536000, immutable',
        Vary: 'Accept-Encoding',
      });
      if (encoding !== 'identity') res.set('Content-Encoding', encoding);
      res.end(asset.bodies[encoding]);
    },
  };
}

/** Prepares an HTML page. The result is a function that adds the logged-in user. */
export function loadPage(name, assetBase) {
  const read = (file) => readFileSync(path.join(ROOT, 'views', file), 'utf8');
  const html = read(name)
    .replace('{{thread}}', () => read('thread.html'))
    .replaceAll('{{assets}}', assetBase);
  // Escaping "<" keeps a name such as "</script>" from ending the data block.
  return (me) => html.replace('{{me}}', () => JSON.stringify(me).replaceAll('<', '\\u003c'));
}
