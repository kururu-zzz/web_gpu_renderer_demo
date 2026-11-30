// Minimal static file server. No dependencies, loopback only.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('./public', import.meta.url)));
const tutorial = resolve(fileURLToPath(new URL('./docs/tutorial/AETHER-RT-tutorial.html', import.meta.url)));
const tutorialPdf = tutorial.replace(/\.html$/, '.pdf');
const port = Number(process.env.PORT) || 5180;
const host = '127.0.0.1';

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
};

createServer(async (req, res) => {
  const deny = (code) => { res.writeHead(code).end(); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return deny(405);
  // Reject foreign Host headers (DNS rebinding).
  const hostHeader = req.headers.host ?? '';
  if (hostHeader !== `localhost:${port}` && hostHeader !== `${host}:${port}`) return deny(403);
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path === '/') path = '/index.html';
    // The generated tutorial (HTML + PDF) lives outside public/; only these two files are served from there.
    // Same layout as the GitHub Pages site: /tutorial/ and /tutorial/AETHER-RT-tutorial.pdf
    const docs = { '/tutorial/': tutorial, '/tutorial/index.html': tutorial, '/tutorial/AETHER-RT-tutorial.pdf': tutorialPdf };
    const file = docs[path] ?? resolve(join(root, path));
    const type = types[extname(file)];
    if ((!docs[path] && !file.startsWith(root + sep)) || !type) return deny(404);
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'",
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    deny(404);
  }
}).listen(port, host, () => console.log(`http://localhost:${port}`));
