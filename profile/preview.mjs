// Shows README.md in light and dark at GitHub's README width: npm run preview
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

export async function page() {
  const readme = (await readFile(new URL('README.md', root), 'utf8')).replace(/<!--.*?-->/gs, '');
  const themed = (theme) =>
    readme.replace(/<picture><source [^>]*srcset="([^"]+)"><img src="([^"]+)"([^>]*)><\/picture>/g, (_, dark, light, rest) => `<img src="${theme === 'dark' ? dark : light}"${rest}>`);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Profile README preview</title>
<meta name="claude:search" content="Preview of an animated GitHub profile README, shown once in GitHub's light theme and once in its dark theme at README width. Every card is an SVG made of squares that builds, holds and clears in a loop.">
<style>
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans",Helvetica,Arial,sans-serif}
section{padding:24px 16px 40px}
.light{background:#fff;color:#1f2328}.dark{background:#0d1117;color:#f0f6fc}
h2{max-width:846px;margin:0 auto 12px;font-size:16px;font-weight:600}
article{max-width:846px;margin:0 auto}
article p{margin:0 0 16px}
img{max-width:100%;vertical-align:middle}
a{color:inherit}
</style></head><body>
<section class="light"><h2>Light</h2><article>${themed('light')}</article></section>
<section class="dark"><h2>Dark</h2><article>${themed('dark')}</article></section>
</body></html>
`;
}

if (process.argv.includes('--html')) {
  process.stdout.write(await page());
} else {
  const port = Number(process.env.PORT) || 4173;
  createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    try {
      if (path === '/') return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(await page());
      const card = path.match(/^\/profile\/cards\/([\w-]+\.svg)$/);
      if (card) return response.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' }).end(await readFile(new URL(`profile/cards/${card[1]}`, root)));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(error);
    }
    response.writeHead(404).end('Not found');
  }).listen(port, '127.0.0.1', () => console.log(`Preview: http://localhost:${port}`));
}
