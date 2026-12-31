import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

// Not readdir's own `recursive`: that one follows links to directories. Links and dot files stay out.
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('.')) return [];
    if (entry.isDirectory()) return walk(full);
    return entry.isFile() ? [full] : [];
  });
}

const hash = data => createHash('sha256').update(data).digest('base64url');

// Reads everything once. Requests are looked up in `files` and never reach the disk. `build` is another one as soon as any file is different.
export function loadPublic(dir) {
  const files = new Map();
  for (const full of walk(dir)) {
    const body = readFileSync(full);
    files.set(`/${path.relative(dir, full)}`, { body, type: TYPES[path.extname(full).toLowerCase()] ?? 'application/octet-stream', etag: `"${hash(body)}"` });
  }
  const page = files.get('/index.html');
  if (!page) throw new Error(`${dir} 里没有 index.html`);
  const build = hash([...files].map(([name, { etag }]) => name + etag).sort().join()).slice(0, 12);
  // Scripts and styles have another address in every build. When a page loads itself again, WebKit takes what was preloaded for the one before
  // without asking, and a page made of old and new scripts does not start.
  page.body = Buffer.from(page.body.toString().replace(/ (href|src)="(?=\/[\w-]+\.(?:js|css)")/g, ` $1="/${build}`));
  page.etag = `"${hash(page.body)}"`;
  return { files: files.set('/', page), build };
}

/** With a build in front or without. It can be an older one: a page that is still open loads some of its scripts later. */
export const fileAt = (files, name) => files.get(name.replace(/^\/[\w-]{12}(?=\/)/, ''));
