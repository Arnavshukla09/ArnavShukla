const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
for (const filename of ['.env.local', '.env']) {
  const filenamePath = path.join(root, filename);
  if (fs.existsSync(filenamePath)) process.loadEnvFile(filenamePath);
}
const contact = require('../api/contact');
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.glb': 'model/gltf-binary', '.ico': 'image/x-icon'
};
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/api/contact') {
    try { await contact(req, res); }
    catch { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Unable to send your message.' })); }
    return;
  }
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
  let relative;
  try { relative = decodeURIComponent(pathname).replace(/^\/+/, ''); }
  catch { res.writeHead(400); res.end(); return; }
  // Explicit public files only; .env, backend source, and Git stay private.
  const segments = relative.split(/[\\/]/);
  const publicFile = ['index.html', 'og-image.jpg'].includes(relative) || relative.startsWith('assets/');
  if (!relative) relative = 'index.html';
  else if (!publicFile || segments.some((part) => part === '..' || part.startsWith('.'))) {
    res.writeHead(404); res.end('Not found'); return;
  }
  const file = path.resolve(root, relative);
  if (!file.startsWith(root + path.sep)) { res.writeHead(404); res.end(); return; }
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) throw new Error('Not a file');
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream', 'Content-Length': stat.size });
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(file).pipe(res);
  } catch { res.writeHead(404); res.end('Not found'); }
});
server.listen(Number(process.env.PORT || 4173), '127.0.0.1', () => {
  console.log(`Portfolio preview: http://localhost:${server.address().port}`);
});
