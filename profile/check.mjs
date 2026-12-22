// Checks every card: valid SVG, self-contained, right size, reduced motion handled, and used in README.md.
import { readFile, readdir } from 'node:fs/promises';
import sharp from 'sharp';

const cards = new URL('cards/', import.meta.url);
const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
const files = (await readdir(cards)).filter((f) => f.endsWith('.svg')).sort();
const problems = [];

function checkTags(svg) {
  const open = [];
  for (const [, close, name, attributes, self] of svg.matchAll(/<(\/?)([\w:-]+)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/g)) {
    const names = [...attributes.matchAll(/([\w:-]+)="/g)].map((m) => m[1]);
    if (new Set(names).size !== names.length) return `<${name}> repeats an attribute`;
    if (close) {
      if (open.pop() !== name) return `</${name}> does not match`;
    } else if (!self) open.push(name);
  }
  const loose = svg.replace(/<\/?[\w:-]+(?:\s+[\w:-]+="[^"<]*")*\s*\/?>/g, '');
  if (loose.includes('<')) return 'has a broken tag';
  if (/&(?!(?:amp|lt|gt|quot|#39);)/.test(svg)) return 'has an unescaped &';
  return open.length ? `<${open.at(-1)}> is never closed` : null;
}

for (const file of files) {
  const svg = await readFile(new URL(file, cards), 'utf8');
  const fail = (why) => problems.push(`${file}: ${why}`);
  const broken = checkTags(svg);
  if (broken) fail(broken);
  try {
    const { data, info } = await sharp(Buffer.from(svg)).raw().toBuffer({ resolveWithObject: true });
    if (!info.width || data.every((v) => v === data[0])) fail('draws nothing');
  } catch (error) {
    fail(`does not parse: ${error.message}`);
  }
  if (/<script|<foreignObject|\son\w+=|:hover/i.test(svg)) fail('uses something GitHub blocks');
  if (/(?:href|src)="(?!#)|url\((?!#|data:)|@import/i.test(svg)) fail('loads an outside file');
  if (!svg.includes('data:font/woff2;base64,')) fail('has no embedded font');
  if (!svg.includes('prefers-reduced-motion:reduce')) fail('ignores reduced motion');
  const loop = Number(svg.match(/animation-duration:([\d.]+)s/)?.[1]);
  if (!(loop >= 10 && loop <= 14)) fail(`loops every ${loop}s`);
  for (const name of new Set([...svg.matchAll(/class="a (\w+)"/g)].map((m) => m[1]))) if (!svg.includes(`@keyframes ${name}{`)) fail(`has no keyframes for ${name}`);
  if (!readme.includes(`profile/cards/${file}`)) fail('is not used in README.md');
}
for (const [, file] of readme.matchAll(/profile\/cards\/([\w.-]+)"/g)) if (!files.includes(file)) problems.push(`README.md points to a missing card: ${file}`);
for (const [tag] of readme.matchAll(/<img [^>]*>/g)) if (!/alt="[^"]+"/.test(tag)) problems.push(`README.md has an image without alt text: ${tag}`);

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${files.length} cards checked: all valid.`);
