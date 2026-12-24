// Draws every card in light and dark into profile/cards/ and writes README.md.
// Everything personal lives in profile/config.json. Numbers come from profile/data/github.json.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import * as simpleIcons from 'simple-icons';
import subsetFont from 'subset-font';

const root = new URL('../', import.meta.url);
const cardsDir = new URL('cards/', import.meta.url);
const config = JSON.parse(await readFile(new URL('config.json', import.meta.url), 'utf8'));
const FULL = 1280;
const HALF = 630;
// GitHub puts a space between two 49% pictures, so a pair is a little narrower than a 100% picture. These margins, drawn
// inside each picture, make the edges of wide cards and pairs line up and make the gap in a pair match the gap below it.
const MARGIN = { [FULL]: 17.4, [HALF]: 8 };
const shrink = (width) => (width - 2 * (MARGIN[width] ?? 0)) / width;

// ---------------------------------------------------------------- small helpers

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n2 = (v) => String(Math.round(v * 100) / 100);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const range = (n) => Array.from({ length: n }, (_, i) => i);
const hash = (s) => createHash('sha1').update(s).digest();
const number = (v) => (v == null ? '–' : v >= 100_000 ? `${Math.round(v / 1000)}k` : v.toLocaleString('en-US'));
const plural = (n, word) => `${number(n)} ${word}${n === 1 ? '' : 's'}`;

// Repeatable random numbers, so an unchanged card is byte-for-byte the same tomorrow.
function random(seed) {
  let a = hash(seed).readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mix(a, b, t) {
  const ch = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [x, y] = [ch(a), ch(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('')}`;
}

// JetBrains Mono is 0.6em wide per letter, so text can be measured without a browser.
const textWidth = (s, size) => [...String(s)].length * size * 0.6;

function fit(text, width, size, min = size * 0.75) {
  while (textWidth(text, size) > width && size > min) size -= 0.5;
  if (textWidth(text, size) <= width) return { text, size };
  const keep = Math.max(1, Math.floor(width / (size * 0.6)) - 1);
  return { text: `${[...text].slice(0, keep).join('').trimEnd()}…`, size };
}

function wrap(text, width, size, maxLines) {
  const max = Math.floor(width / (size * 0.6));
  const lines = [''];
  for (const word of text.split(/\s+/)) {
    const line = lines.at(-1);
    if (line && line.length + 1 + word.length > max) lines.push(word);
    else lines[lines.length - 1] = line ? `${line} ${word}` : word;
  }
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, max - 1).trimEnd()}…`;
  }
  return lines.map((l) => (l.length > max ? `${l.slice(0, max - 1)}…` : l));
}

// ---------------------------------------------------------------- fonts

const fontDir = new URL('node_modules/@fontsource/jetbrains-mono/', root);
const fontRanges = Object.entries(JSON.parse(await readFile(new URL('unicode.json', fontDir), 'utf8'))).map(([name, list]) => ({
  name,
  list,
  spans: list.split(',').map((r) => {
    const [lo, hi = lo] = r.replace('U+', '').split('-');
    return [parseInt(lo, 16), parseInt(hi, 16)];
  }),
}));
const fontOrder = ['latin', 'vietnamese', 'latin-ext', 'cyrillic', 'cyrillic-ext', 'greek'];
fontRanges.sort((a, b) => fontOrder.indexOf(a.name) - fontOrder.indexOf(b.name));
const fontCache = new Map();

async function fontFaces(used) {
  let css = '';
  for (const [weight, set] of [...used].sort()) {
    const left = new Set(set);
    for (const { name, list, spans } of fontRanges) {
      const mine = [...left].filter((c) => spans.some(([lo, hi]) => c.codePointAt(0) >= lo && c.codePointAt(0) <= hi)).sort().join('');
      if (!mine) continue;
      for (const c of mine) left.delete(c);
      const key = `${name}-${weight}-${mine}`;
      if (!fontCache.has(key)) {
        const file = await readFile(new URL(`files/jetbrains-mono-${name}-${weight}-normal.woff2`, fontDir));
        fontCache.set(key, (await subsetFont(file, mine, { targetFormat: 'woff2' })).toString('base64'));
      }
      css += `@font-face{font-family:JBM;font-weight:${weight};unicode-range:${name === 'latin' ? 'U+0-FFFF' : list};src:url(data:font/woff2;base64,${fontCache.get(key)}) format("woff2")}`;
    }
    if (left.size) console.warn(`JetBrains Mono has no glyph for: ${[...left].join(' ')}`);
  }
  // The last matching face wins, so the catch-all Latin face has to come first (it does: see fontOrder).
  return css;
}

// ---------------------------------------------------------------- one card

class Card {
  constructor({ id, width, height, theme, title, loop = 12, build = 3 }) {
    Object.assign(this, { id, width, height, theme, title, loop, build });
    this.colors = config.colors[theme];
    this.levels = this.colors.squares;
    this.body = [];
    this.defs = [];
    this.frames = new Map();
    this.chars = new Map();
  }

  add(...parts) {
    this.body.push(...parts);
  }

  // Every animated part gets a class whose keyframes hold its own start time.
  // All parts share one loop length, so the card builds in a ripple and clears together.
  at(kind, start, extra = 0) {
    start = Math.round(clamp(start, 0, this.loop) * 20) / 20;
    extra = Math.round(extra * 20) / 20;
    const name = `${kind}${Math.round(start * 20)}${extra ? `_${Math.round(extra * 20)}` : ''}`;
    if (!this.frames.has(name)) {
      const p = (s) => `${n2((clamp(s, 0, this.loop) / this.loop) * 100)}%`;
      const out = this.loop - 0.95 + 0.4 * clamp(start / this.build, 0, 1);
      const gone = this.loop - 0.15;
      const steps = {
        pop: () =>
          `0%,${p(start)}{opacity:0;transform:scale(0)}${p(start + 0.22)}{opacity:1;transform:scale(1.18)}${p(start + 0.36)},${p(out)}{opacity:1;transform:scale(1)}${p(out + 0.3)},100%{opacity:0;transform:scale(0)}`,
        drop: () =>
          `0%,${p(start)}{opacity:0;transform:translateY(-90px)}${p(start + 0.05)}{opacity:1}${p(start + 0.28)}{opacity:1;transform:translateY(0)}${p(start + 0.36)}{transform:translateY(-5px)}${p(start + 0.44)},${p(out)}{opacity:1;transform:translateY(0)}${p(out + 0.3)},100%{opacity:0;transform:translateY(0)}`,
        fade: () =>
          `0%,${p(start)}{opacity:0;transform:translateX(-10px)}${p(start + 0.35)},${p(out)}{opacity:1;transform:translateX(0)}${p(out + 0.3)},100%{opacity:0;transform:translateX(0)}`,
        on: () => `0%,${p(start)}{opacity:0}${p(start + 0.1)},${p(out)}{opacity:1}${p(out + 0.15)},100%{opacity:0}`,
        flip: () =>
          `0%,${p(start + 0.2)}{opacity:1;transform:scaleX(0)}${p(start + 0.42)},${p(out)}{opacity:1;transform:scaleX(1)}${p(out + 0.25)},100%{opacity:0;transform:scaleX(0)}`,
        back: () =>
          `0%,${p(start)}{opacity:0;transform:scaleX(0)}${p(start + 0.02)}{opacity:1;transform:scaleX(0)}${p(start + 0.12)}{opacity:1;transform:scaleX(1)}${p(start + 0.2)}{opacity:1;transform:scaleX(0)}${p(start + 0.22)},100%{opacity:0;transform:scaleX(0)}`,
        // Visible only between start and extra: the random graph before the name lights up.
        blip: () =>
          `0%,${p(start)}{opacity:0;transform:scale(0)}${p(start + 0.25)},${p(extra)}{opacity:1;transform:scale(1)}${p(extra + 0.3)},100%{opacity:0;transform:scale(.4)}`,
        sweep: () => `0%,${p(start)}{transform:translateX(0)}${p(start + extra)},100%{transform:translateX(${this.sweepBy}px)}`,
      };
      if (gone < out + 0.3) throw new Error('The loop is too short for its ending.');
      this.frames.set(name, `@keyframes ${name}{${steps[kind]()}}.${name}{animation-name:${name}}`);
    }
    return `a ${name}`;
  }

  text(x, y, value, { size = 24, weight = 400, fill = this.colors.text, anchor, cls } = {}) {
    value = String(value);
    if (!this.chars.has(weight)) this.chars.set(weight, new Set());
    for (const c of value) this.chars.get(weight).add(c);
    return `<text x="${n2(x)}" y="${n2(y)}" font-size="${size}" fill="${fill}"${weight === 400 ? '' : ` font-weight="${weight}"`}${anchor ? ` text-anchor="${anchor}"` : ''}${cls ? ` class="${cls}"` : ''} xml:space="preserve">${esc(value)}</text>`;
  }

  square(x, y, size, fill, { cls, r = size * 0.2, more = '' } = {}) {
    return `<rect x="${n2(x)}" y="${n2(y)}" width="${n2(size)}" height="${n2(size)}" rx="${n2(r)}" fill="${fill}"${cls ? ` class="${cls}"` : ''}${more}/>`;
  }

  // Card title with a little 2x2 block of squares in front of it.
  heading(value, { y = 54, x = 32 } = {}) {
    [3, 2, 1, 3].forEach((level, i) =>
      this.add(this.square(x + (i % 2) * 12, y - 19 + Math.floor(i / 2) * 12, 10, this.levels[level], { cls: this.at('pop', i * 0.06) })),
    );
    // Titles never move, so a card is never blank while its squares build.
    this.add(this.text(x + 36, y, value, { size: 26, weight: 700 }));
  }

  sampleLabel() {
    const w = 142;
    const x = this.width - 28 - w;
    this.add(
      `<rect x="${x}" y="28" width="${w}" height="34" rx="6" fill="${this.levels[0]}" stroke="${this.colors.border}"/>`,
      this.text(x + w / 2, 51, 'Sample data', { size: 18, fill: this.colors.secondary, anchor: 'middle' }),
    );
  }

  async svg() {
    const { width: w, height: h, colors } = this;
    const m = MARGIN[w] ?? 0;
    const tall = Math.ceil(h * shrink(w) - 0.001);
    if (colors.glow) this.defs.push(`<linearGradient id="k" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${colors.glow}"/><stop offset=".55" stop-color="${colors.card}"/></linearGradient>`);
    const css = [
      await fontFaces(this.chars),
      'text{font-family:JBM,"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace;font-variant-ligatures:none}',
      `.a{animation:0s ease-out infinite;animation-duration:${this.loop}s;transform-box:fill-box;transform-origin:50% 50%}`,
      ...this.frames.values(),
      '@media (prefers-reduced-motion:reduce){*{animation:none!important}}',
    ].join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${tall}" viewBox="0 0 ${w} ${tall}" role="img" aria-label="${esc(this.title)}"><title>${esc(this.title)}</title><style>${css}</style>${this.defs.length ? `<defs>${this.defs.join('')}</defs>` : ''}<g transform="translate(${m}) scale(${shrink(w).toFixed(5)})"><rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="14" fill="${colors.glow ? 'url(#k)' : colors.card}" stroke="${colors.border}" stroke-width="2"/>${this.body.join('')}</g></svg>\n`;
  }
}

// ---------------------------------------------------------------- icons

// Simple 24x24 line icons for tools that simple-icons does not have.
const lineIcons = {
  linkedin: 'M4 7h16v13H4zM9 7V4h6v3M4 12.5h16M12 11v3',
  email: 'M3 5h18v14H3zM3 6l9 7 9-7',
  objectivec: 'M7 4H3v16h4M17 4h4v16h-4M14.5 9.5a3.6 3.6 0 1 0 0 5',
  gnumake: 'M4 20h16M6 20v-6h12v6M9 14V9h6v5M12 9V4',
  website: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M3 12h18M12 3c-5 5-5 13 0 18c5-5 5-13 0-18',
  fallback: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
};
const iconBySlug = new Map(Object.values(simpleIcons).filter((i) => i?.slug).map((i) => [i.slug, i]));

function icon(slug, x, y, size, color) {
  const found = iconBySlug.get(slug);
  const place = `transform="translate(${n2(x)} ${n2(y)}) scale(${n2(size / 24)})"`;
  if (found) return `<path ${place} fill="${color}" d="${found.path}"/>`;
  return `<path ${place} fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="${lineIcons[slug] ?? lineIcons.fallback}"/>`;
}

// ---------------------------------------------------------------- 5x7 pixel font

const pixelFont = Object.fromEntries(
  Object.entries({
    A: '0E11111F111111', B: '1E11111E11111E', C: '0E11101010110E', D: '1E11111111111E', E: '1F10101E10101F', F: '1F10101E101010',
    G: '0E11101713110F', H: '1111111F111111', I: '0E04040404040E', J: '0702020202120C', K: '11121418141211', L: '1010101010101F',
    M: '111B1515111111', N: '11111915131111', O: '0E11111111110E', P: '1E11111E101010', Q: '0E11111115120D', R: '1E11111E141211',
    S: '0F10100E01011E', T: '1F040404040404', U: '1111111111110E', V: '11111111110A04', W: '1111111515150A', X: '11110A040A1111',
    Y: '1111110A040404', Z: '1F01020408101F', 0: '0E11131519110E', 1: '040C040404040E', 2: '0E11010204081F', 3: '1F02040201110E',
    4: '02060A121F0202', 5: '1F101E0101110E', 6: '0608101E11110E', 7: '1F010204080808', 8: '0E11110E11110E', 9: '0E11110F01020C',
    '-': '0000001F000000', '.': '00000000000C0C', _: '0000000000001F', "'": '04040800000000', ' ': '00000000000000',
  }).map(([c, hex]) => [c, range(7).map((r) => parseInt(hex.slice(r * 2, r * 2 + 2), 16))]),
);

function pixelText(value) {
  const letters = [...value.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toUpperCase()].map((c) => pixelFont[c]).filter(Boolean);
  const cells = [];
  letters.forEach((rows, i) => rows.forEach((bits, y) => range(5).forEach((x) => bits & (16 >> x) && cells.push([i * 6 + x, y]))));
  return { cells, width: Math.max(0, letters.length * 6 - 1) };
}

// ---------------------------------------------------------------- photo

// Returns 40x40 shades from 0 (dark) to 6 (bright), or null where the plain background is.
async function readPhoto(size = 40) {
  const { file, crop = 'auto', backgroundTolerance = 60 } = config.photo;
  let image = sharp(fileURLToPath(new URL(file, root))).rotate();
  if (crop !== 'auto') {
    const { width, height } = await sharp(await image.toBuffer()).metadata();
    const side = Math.round(Math.min(crop.size * Math.min(width, height), width, height));
    const left = Math.round(clamp(crop.x * width, 0, width - side));
    const top = Math.round(clamp(crop.y * height, 0, height - side));
    image = image.extract({ left, top, width: side, height: side });
  }
  const raw = await image
    .resize(size, size, { fit: 'cover', position: sharp.strategy.attention })
    .flatten({ background: '#808080' })
    .toColourspace('srgb')
    .raw()
    .toBuffer();
  const channels = raw.length / (size * size);
  const px = range(size * size).map((i) => [0, 1, 2].map((c) => raw[i * channels + (channels >= 3 ? c : 0)]));
  const lum = px.map(([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b);

  // The background is whatever matches the top and upper side edges and is connected to them.
  const edge = [...range(size), ...range(size / 2).flatMap((y) => [y * size, y * size + size - 1])];
  const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];
  const plain = [0, 1, 2].map((c) => median(edge.map((i) => px[i][c])));
  const isPlain = (i) => Math.hypot(...px[i].map((v, c) => v - plain[c])) < backgroundTolerance;
  const empty = new Set(edge.filter(isPlain));
  for (const i of empty) {
    const [x, y] = [i % size, Math.floor(i / size)];
    for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
      const j = ny * size + nx;
      if (nx >= 0 && ny >= 0 && nx < size && ny < size && isPlain(j)) empty.add(j);
    }
  }

  const seen = lum.filter((_, i) => !empty.has(i)).sort((a, b) => a - b);
  const [lo, hi] = [seen[Math.floor(seen.length * 0.03)] ?? 0, seen[Math.floor(seen.length * 0.97)] ?? 255];
  // Half brightness, half rank: the rank part keeps texture in large areas of nearly the same brightness.
  const rank = new Map(seen.map((v, i) => [v, i / Math.max(1, seen.length - 1)]));
  return lum.map((v, i) => (empty.has(i) ? null : clamp(Math.floor((clamp((v - lo) / (hi - lo || 1), 0, 1) * 0.5 + rank.get(v) * 0.5) * 7), 0, 6)));
}

// ---------------------------------------------------------------- data

function sampleData() {
  const next = random('sample');
  const start = Date.UTC(2025, 0, 5);
  const days = range(365).map((i) => {
    const count = next() < 0.45 ? 0 : Math.ceil(next() ** 2 * 14);
    return { date: new Date(start + i * 864e5).toISOString().slice(0, 10), count, level: Math.ceil(Math.min(count, 12) / 3) };
  });
  return {
    stats: { commits: 640, pullRequests: 48, issues: 21, stars: 90, repos: 14 },
    calendar: { total: days.reduce((s, d) => s + d.count, 0), days },
    repos: [{ name: 'sample', fork: false, stars: 90, languages: { JavaScript: 46, Go: 22, Python: 15, CSS: 10, Shell: 7 } }],
  };
}

let fetched = null;
try {
  fetched = JSON.parse(await readFile(new URL('data/github.json', import.meta.url), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  console.log('No profile/data/github.json, so the number cards use sample data and say so.');
}
const isSample = !fetched;
const data = fetched ?? sampleData();
const sampleNote = isSample ? ' (sample data)' : '';

const parseDay = (iso) => new Date(`${iso}T00:00:00Z`);
const showDay = (iso, year) => parseDay(iso).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(year && { year: 'numeric' }) });

function streaks(days) {
  let longest = [];
  let run = [];
  for (const day of days) {
    run = day.count > 0 ? [...run, day] : [];
    if (run.length > longest.length) longest = run;
  }
  // Today may still be empty without breaking the streak.
  const upTo = days.at(-1)?.count ? days : days.slice(0, -1);
  const current = [];
  for (const day of upTo.toReversed()) {
    if (!day.count) break;
    current.unshift(day);
  }
  return { longest, current };
}

const showSpan = (days) =>
  !days.length ? 'no active streak' : days.length === 1 ? showDay(days[0].date) : `${showDay(days[0].date)} – ${showDay(days.at(-1).date)}`;

// 100 squares, one per percent. Leftover percents go to the biggest remainders so the total is exactly 100.
function languageShares() {
  // The profile repo is left out: its code is this generator.
  const { includeForks = false, exclude = [], weight = 'bytes' } = config.languages ?? {};
  const repos = data.repos.filter((r) => isSample || ((includeForks || !r.fork) && !exclude.includes(r.name) && r.name !== config.username && Object.keys(r.languages).length));
  const totals = new Map();
  for (const repo of repos) {
    const sum = weight === 'repo' ? Object.values(repo.languages).reduce((a, b) => a + b, 0) : 1;
    for (const [name, size] of Object.entries(repo.languages)) totals.set(name, (totals.get(name) ?? 0) + size / sum);
  }
  const all = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const sum = all.reduce((s, [, v]) => s + v, 0);
  if (!sum) return { shares: [], count: 0, weight };
  const top = all.slice(0, 5);
  const rest = all.slice(5).reduce((s, [, v]) => s + v, 0);
  if (rest) top.push(['Other', rest]);
  const shares = top.map(([name, v]) => ({ name, exact: (v / sum) * 100 })).map((s) => ({ ...s, percent: Math.floor(s.exact) }));
  let missing = 100 - shares.reduce((s, x) => s + x.percent, 0);
  for (const s of [...shares].sort((a, b) => b.exact - b.percent - (a.exact - a.percent))) if (missing-- > 0) s.percent++;
  return { shares: shares.filter((s) => s.percent > 0), count: repos.length, weight, forks: repos.some((r) => r.fork) };
}

// ---------------------------------------------------------------- the cards

const photo = await readPhoto();

function header(theme) {
  const c = new Card({ id: 'header', width: FULL, height: 420 / shrink(FULL), theme, title: `${config.name}, ${config.role}, ${config.location}`, loop: 13, build: 3.4 });

  // Photo: 40x40 squares in 7 shades of the accent. With photo.nightPanel it keeps its night colours on a dark panel in
  // both themes. Without it the shades flip on a light card, so dark parts stay strong and a face still reads.
  const night = theme === 'dark' || config.photo.nightPanel;
  const photoLevels = night ? config.colors.dark.squares : c.levels;
  const ramp = night ? [...photoLevels.slice(1), mix(photoLevels[4], '#FFFFFF', 0.65)] : photoLevels.slice(1);
  const shades = range(7).map((i) => {
    const p = (i / 6) * (ramp.length - 1);
    const k = Math.min(Math.floor(p), ramp.length - 2);
    return mix(ramp[k], ramp[k + 1], p - k);
  });
  const [pitch, side, r] = [9.25, 7.8, 1.8];
  const py0 = (c.height - 40 * pitch) / 2;
  const tile = (x, y) =>
    `M${n2(30 + x * pitch + r)} ${n2(py0 + y * pitch)}h${n2(side - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${n2(side - 2 * r)}a${r} ${r} 0 0 1-${r} ${r}h-${n2(side - 2 * r)}a${r} ${r} 0 0 1-${r}-${r}v-${n2(side - 2 * r)}a${r} ${r} 0 0 1 ${r}-${r}z`;
  const groups = new Map();
  const jitter = random('photo');
  photo.forEach((shade, i) => {
    const [x, y] = [i % 40, Math.floor(i / 40)];
    if (shade == null) return;
    const step = Math.round((x + y) / 3.2 + jitter() * 5);
    const key = `${step}|${night ? shade : 6 - shade}`;
    groups.set(key, (groups.get(key) ?? '') + tile(x, y));
  });
  c.defs.push(`<pattern id="e" x="30" y="${n2(py0)}" width="${pitch}" height="${pitch}" patternUnits="userSpaceOnUse">${c.square(0, 0, side, photoLevels[0], { r })}</pattern>`);
  if (night && theme === 'light') c.add(`<rect x="18" y="${n2(py0 - 12)}" width="${n2(40 * pitch + 22.5)}" height="${n2(40 * pitch + 22.5)}" rx="10" fill="${config.colors.dark.card}"/>`);
  c.add(`<rect x="30" y="${n2(py0)}" width="${40 * pitch}" height="${40 * pitch}" fill="url(#e)"/>`);
  for (const [key, d] of groups) {
    const [step, shade] = key.split('|').map(Number);
    c.add(`<path d="${d}" fill="${shades[shade]}" class="${c.at('on', step * 0.05)}"/>`);
  }

  // Name on a contribution graph.
  const word = pixelText(config.name);
  const [x0, wide] = [436, 816];
  const cols = Math.max(29, word.width + 4);
  const step = wide / cols;
  const size = step * 0.8;
  const rows = clamp(Math.round(256 / step), 9, 11);
  const y0 = Math.round((c.height - rows * step - 98) / 2);
  const [offX, offY] = [Math.floor((cols - word.width) / 2), Math.floor((rows - 7) / 2)];
  const lit = new Set(word.cells.map(([x, y]) => `${x + offX},${y + offY}`));
  const next = random(`graph-${config.username}`);
  const nameStart = (x) => 1.3 + ((x - offX) / Math.max(1, word.width)) * 1.5;
  const nameColor = (t) => (t < 0.5 ? mix(c.levels[4], c.levels[3], t * 2) : mix(c.levels[3], mix(c.levels[3], c.levels[2], theme === 'light' ? 0.75 : 0.3), t * 2 - 1));
  let clip = '';
  for (const x of range(cols)) {
    for (const y of range(rows)) {
      const [px, py] = [x0 + x * step, y0 + y * step];
      c.add(c.square(px, py, size, c.levels[0]));
      const v = next();
      const level = v < 0.42 ? 0 : v < 0.68 ? 1 : v < 0.86 ? 2 : v < 0.96 ? 3 : 4;
      const wave = clamp(nameStart(x), 1.2, 2.9);
      if (level) c.add(c.square(px, py, size, c.levels[level], { cls: c.at('blip', x * 0.012 + next() * 0.4, wave), more: ' opacity="0"' }));
      if (lit.has(`${x},${y}`)) {
        c.add(c.square(px, py, size, nameColor((x - offX) / Math.max(1, word.width - 1)), { cls: c.at('pop', nameStart(x) + y * 0.02) }));
        clip += c.square(px, py, size, '#000');
      }
    }
  }
  c.defs.push(
    `<clipPath id="n">${clip}</clipPath>`,
    '<linearGradient id="g"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".6"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>',
  );
  c.sweepBy = wide + 220;
  c.add(`<g clip-path="url(#n)"><rect x="${x0 - 210}" y="${y0}" width="200" height="${n2(rows * step)}" fill="url(#g)" class="${c.at('sweep', 3.3, 1.5)}"/></g>`);

  const under = y0 + rows * step;
  const role = fit(config.role, 780, 34, 24);
  c.add(
    c.square(x0, under + 34, 18, c.levels[3], { cls: c.at('pop', 2.6) }),
    c.text(x0 + 32, under + 54, role.text, { size: role.size, weight: 700 }),
    c.square(x0, under + 80, 18, c.levels[2], { cls: c.at('pop', 2.8) }),
    c.text(x0 + 32, under + 97, fit(config.location, 440, 24).text, { size: 24, fill: c.colors.secondary }),
    c.text(x0 + wide - step + size, under + 97, `@${config.username}`, { size: 24, fill: c.colors.secondary, anchor: 'end' }),
  );
  return c;
}

// The newest pull requests from GitHub, then the last line of config.about as the first commit.
// Without fetched pull requests, all the lines come from config.about.
function aboutLines() {
  if (!data.recent?.length) return config.about;
  const first = config.about.slice(-1);
  return data.recent
    .slice(0, 4 - first.length)
    .map((pr) => ({ message: pr.message, date: showDay(pr.date, true), detail: `${pr.repo} #${pr.number}, ${pr.state}` }))
    .concat(first);
}

function about(theme) {
  const list = aboutLines();
  const row = 66;
  const c = new Card({
    id: 'about', width: FULL, height: 118 + (list.length - 1) * row + 48, theme, loop: 12, build: 3,
    title: `About me, newest first: ${list.map((a) => `${a.message} (${a.date})`).join('; ')}`,
  });
  c.heading('git log --graph');
  list.forEach((item, i) => {
    const y = 118 + i * row;
    const t = 0.4 + i * 0.6;
    const ink = c.levels[theme === 'dark' ? 4 : 3];
    c.add(c.square(36, y - 11, 22, i ? c.levels[2] : c.levels[3], { cls: c.at('pop', t) }));
    if (i < list.length - 1) {
      range(3).forEach((k) => c.add(c.square(43, y + 18 + k * 12, 8, c.levels[1], { cls: c.at('pop', t + 0.18 + k * 0.12) })));
    }
    const id = hash(`${item.message}\n${item.date}`).toString('hex').slice(0, 7);
    c.add(c.text(84, y + 8, id, { size: 24, fill: ink, cls: c.at('fade', t + 0.05) }));
    let x = 84 + textWidth('0000000 ', 24);
    if (i === 0) {
      c.add(c.text(x, y + 8, '(HEAD -> main)', { size: 24, weight: 700, fill: ink, cls: c.at('fade', t + 0.15) }));
      x += textWidth('(HEAD -> main) ', 24);
    }
    const right = FULL - 36;
    const message = fit(item.message, right - textWidth(item.date, 21) - 28 - x, 24, 20);
    if (item.detail) c.add(c.text(84 + textWidth('0000000 ', 24), y + 34, fit(item.detail, 900, 18).text, { size: 18, fill: c.colors.secondary, cls: c.at('fade', t + 0.3) }));
    c.add(
      c.text(x, y + 8, message.text, { size: message.size, cls: c.at('fade', t + 0.2) }).replace(/>(\w+(?:\([^)]*\))?:) /, `><tspan fill="${c.colors.secondary}">$1</tspan> `),
      c.text(right, y + 8, item.date, { size: 21, fill: c.colors.secondary, anchor: 'end', cls: c.at('fade', t + 0.3) }),
    );
  });
  return c;
}

function stack(theme) {
  const tools = config.stack.slice(0, 16);
  const rows = Math.ceil(tools.length / 8);
  const [tile, gap] = [138, 16];
  const c = new Card({ id: 'stack', width: FULL, height: 84 + rows * (tile + gap) - gap + 32, theme, title: `Stack: ${tools.map((t) => t.name).join(', ')}`, loop: 12, build: 2.6 });
  c.heading('Stack');
  tools.forEach((tool, i) => {
    const [x, y] = [32 + (i % 8) * (tile + gap), 84 + Math.floor(i / 8) * (tile + gap)];
    const t = 0.3 + i * 0.12;
    const name = fit(tool.name, tile - 12, 19, 14);
    c.add(
      c.square(x, y, tile, c.levels[3], { r: 12, cls: c.at('back', t), more: ' opacity="0"' }),
      `<g class="${c.at('flip', t)}">`,
      c.square(x, y, tile, c.levels[0], { r: 12 }),
      icon(tool.icon ?? tool.name.toLowerCase(), x + (tile - 54) / 2, y + 26, 54, theme === 'light' ? c.levels[4] : c.colors.text),
      c.text(x + tile / 2, y + 114, name.text, { size: name.size, anchor: 'middle' }),
      '</g>',
    );
  });
  return c;
}

function stats(theme) {
  const s = data.stats;
  const towers = [['Commits', s.commits], ['PRs', s.pullRequests], ['Issues', s.issues], ['Stars', s.stars], ['Repos', s.repos]].filter(([, v]) => v != null);
  const c = new Card({
    id: 'stats', width: HALF, height: 440, theme, loop: 11, build: 3,
    title: `GitHub stats${sampleNote}: ${towers.map(([l, v]) => `${l} ${number(v)}`).join(', ')}`,
  });
  c.heading('Stats');
  if (isSample) c.sampleLabel();
  else c.add(c.text(HALF - 32, 53, 'log scale', { size: 18, fill: c.colors.secondary, anchor: 'end' }));
  const [top, pitch, side, floor] = [9, 26, 22, 378];
  const max = Math.log10(Math.max(9, ...towers.map(([, v]) => v ?? 0)) + 1);
  const column = (HALF - 64) / towers.length;
  towers.forEach(([label, value], i) => {
    const mid = 32 + column * (i + 0.5);
    const left = mid - (3 * pitch - (pitch - side)) / 2;
    const blocks = value ? Math.max(1, Math.round((Math.log10(value + 1) / max) * top)) : 0;
    for (const y of range(top)) for (const x of range(3)) c.add(c.square(left + x * pitch, floor - side - y * pitch, side, c.levels[0]));
    for (const y of range(blocks)) {
      const level = blocks === 1 ? 2 : 1 + Math.round((y / (top - 1)) * 3);
      for (const x of range(3)) c.add(c.square(left + x * pitch, floor - side - y * pitch, side, c.levels[level], { cls: c.at('drop', 0.3 + i * 0.22 + y * 0.13 + x * 0.05) }));
    }
    c.add(
      c.text(mid, floor - top * pitch - 12, number(value), { size: 26, weight: 700, anchor: 'middle', cls: c.at('fade', 0.7 + i * 0.22 + blocks * 0.13) }),
      c.text(mid, 414, label, { size: 20, fill: c.colors.secondary, anchor: 'middle' }),
    );
  });
  return c;
}

function languages(theme) {
  const { shares, count, weight, forks } = languageShares();
  const c = new Card({
    id: 'languages', width: HALF, height: 440, theme, loop: 11, build: 3.2,
    title: shares.length ? `Languages${sampleNote}: ${shares.map((s) => `${s.name} ${s.percent}%`).join(', ')}` : 'Languages: no public code to count yet',
  });
  c.heading('Languages');
  if (isSample) c.sampleLabel();
  const fills = [4, 3, 2, 1].map((l) => c.levels[l]).concat(c.colors.extra ?? c.colors.secondary, mix(c.colors.secondary, c.colors.card, 0.55));
  if (theme === 'light') [fills[0], fills[1]] = [c.levels[3], c.levels[4]];
  const cells = shares.flatMap((s, i) => Array(s.percent).fill(i));
  range(100).forEach((i) => {
    const [x, y] = [32 + (i % 10) * 31, 90 + Math.floor(i / 10) * 31];
    c.add(c.square(x, y, 27, c.levels[0]));
    if (cells[i] != null) c.add(c.square(x, y, 27, fills[cells[i]], { cls: c.at('pop', 0.2 + i * 0.028) }));
  });
  let passed = 0;
  shares.forEach((s, i) => {
    const y = 112 + i * 40;
    const t = 0.2 + passed * 0.028;
    passed += s.percent;
    const name = fit(s.name, 158, 20, 17);
    c.add(
      c.square(372, y - 16, 18, fills[i], { cls: c.at('pop', t) }),
      c.text(400, y, name.text, { size: name.size, cls: c.at('fade', t) }),
      c.text(HALF - 32, y, `${s.percent}%`, { size: 20, weight: 700, anchor: 'end', cls: c.at('fade', t) }),
    );
  });
  if (!isSample) {
    const note = shares.length ? [`${plural(count, 'public repo')}${forks ? ',' : ''}`, ...(forks ? [`forks included${weight === 'repo' && count > 1 ? ',' : ''}`] : [])] : ['No public code', 'to count yet'];
    if (weight === 'repo' && count > 1) note.push('each counts the same');
    note.forEach((line, i) => c.add(c.text(372, 396 - (note.length - 1 - i) * 23, line, { size: 17, fill: c.colors.secondary })));
  }
  return c;
}

function streak(theme) {
  const { days, total } = data.calendar;
  const { longest, current } = streaks(days);
  const c = new Card({
    id: 'streak', width: FULL, height: 292, theme, loop: 14, build: 3.6,
    title: `Contributions${sampleNote}: ${number(total)} in the last year. Current streak ${plural(current.length, 'day')}. Longest streak in the last year ${plural(longest.length, 'day')}${longest.length ? `, ${showSpan(longest)}` : ''}.`,
  });
  c.heading('Streak');
  if (isSample) c.sampleLabel();
  const first = parseDay(days[0].date).getUTCDay();
  const weeks = Math.ceil((first + days.length) / 7);
  const pitch = Math.min(16.2, 860 / weeks);
  const side = pitch * 0.8;
  const place = (i) => [32 + Math.floor((i + first) / 7) * pitch, 116 + ((i + first) % 7) * pitch];
  let month = '';
  const months = [];
  days.forEach((day, i) => {
    const [x, y] = place(i);
    const week = Math.floor((i + first) / 7);
    c.add(c.square(x, y, side, c.levels[day.level], { cls: c.at('pop', 0.2 + week * 0.022 + (y - 116) * 0.002) }));
    const name = showDay(day.date).slice(0, 3);
    if (name !== month && (i + first) % 7 === 0) {
      months.push([x, name]);
      month = name;
    }
  });
  months.push([32 + weeks * pitch]);
  months.forEach(([x, name], i) => name && months[i + 1][0] - x > 36 && c.add(c.text(x, 104, name, { size: 17, fill: c.colors.secondary })));
  const each = Math.min(0.3, 1.8 / Math.max(1, longest.length));
  const from = days.indexOf(longest[0]);
  longest.forEach((_, k) => {
    const [x, y] = place(from + k);
    c.add(c.square(x - 1, y - 1, side + 2, c.levels[theme === 'dark' ? 4 : 3], { cls: c.at('pop', 1.7 + k * each), more: ` stroke="${c.colors.text}" stroke-width="2"` }));
  });
  c.add(c.text(32, 260, 'Less', { size: 17, fill: c.colors.secondary }));
  range(5).forEach((l) => c.add(c.square(84 + l * 18, 247, 14, c.levels[l])));
  c.add(c.text(180, 260, 'More', { size: 17, fill: c.colors.secondary }));
  c.add(c.square(262, 246, 15, c.levels[theme === 'dark' ? 4 : 3], { more: ` stroke="${c.colors.text}" stroke-width="2"` }), c.text(286, 260, 'Longest streak', { size: 17, fill: c.colors.secondary }));

  [
    [total, 'contributions', `since ${showDay(days[0].date, true)}`, 0.6],
    [current.length, 'current streak', showSpan(current), 1],
    [longest.length, 'longest streak', showSpan(longest), 1.7 + longest.length * each],
  ].forEach(([value, label, when, t], i) => {
    const y = 114 + i * 66;
    const big = fit(number(value), 108, 42, 26);
    c.add(
      c.text(1022, y + 12, big.text, { size: big.size, weight: 700, anchor: 'end', fill: i === 2 ? c.levels[theme === 'dark' ? 4 : 3] : c.colors.text, cls: c.at('fade', t) }),
      c.text(1042, y - 5, label, { size: 20, cls: c.at('fade', t + 0.05) }),
      c.text(1042, y + 19, when, { size: 18, fill: c.colors.secondary, cls: c.at('fade', t + 0.1) }),
    );
  });
  return c;
}

function projectsHeading(theme) {
  const c = new Card({ id: 'projects', width: FULL, height: 96, theme, title: 'Projects', loop: 12, build: 2 });
  c.heading('Projects', { y: 57 });
  const cols = 54;
  const next = random('projects');
  range(cols).forEach((x) =>
    range(3).forEach((y) => {
      const px = FULL - 32 - (cols - x) * 18 + 4;
      const level = clamp(Math.floor((x / cols) * 4.2 + next() * 1.4 - 0.5), 0, 4);
      c.add(c.square(px, 23 + y * 18, 14, c.levels[level], { cls: c.at('pop', 0.2 + x * 0.025 + y * 0.05) }));
    }),
  );
  return c;
}

function project(p, i, theme) {
  const c = new Card({
    id: `project-${i + 1}`, width: HALF, height: 208, theme, loop: 12, build: 2,
    title: `${p.name}: ${p.description} ${p.language}. Tags: ${p.tags.join(', ')}`,
  });
  // A small symmetric identicon made from the repo name.
  const bits = hash(p.name);
  range(5).forEach((y) =>
    range(5).forEach((x) => {
      const v = bits[y * 3 + Math.min(x, 4 - x)];
      const [px, py] = [HALF - 32 - (5 - x) * 19 + 4, 32 + y * 19];
      c.add(c.square(px, py, 15, c.levels[0]));
      if (v % 2) c.add(c.square(px, py, 15, c.levels[1 + (v >> 1) % 4], { cls: c.at('pop', 0.15 + i * 0.1 + (x + y) * 0.12) }));
    }),
  );
  const name = fit(p.name, 430, 30, 22);
  c.add(c.text(32, 58, name.text, { size: name.size, weight: 700 }));
  wrap(p.description, 440, 20, 2).forEach((line, k) =>
    c.add(c.text(32, 96 + k * 28, line, { size: 20, fill: c.colors.secondary })),
  );
  const t = 0.8 + i * 0.1;
  c.add(c.square(32, 160, 17, c.levels[3], { cls: c.at('pop', t) }), c.text(59, 175, p.language, { size: 19 }));
  const widths = p.tags.map((tag) => textWidth(tag, 17) + 22);
  let x = HALF - 32 - widths.reduce((a, b) => a + b + 8, -8);
  if (x < 59 + textWidth(p.language, 19) + 12) console.warn(`The tags on ${p.name} are too long for the card.`);
  p.tags.forEach((tag, k) => {
    c.add(
      `<g class="${c.at('pop', t + 0.15 + k * 0.12)}"><rect x="${n2(x)}" y="153" width="${n2(widths[k])}" height="31" rx="6" fill="${c.levels[0]}"/>${c.text(x + widths[k] / 2, 174, tag, { size: 17, anchor: 'middle', fill: theme === 'light' ? c.levels[4] : c.colors.text })}</g>`,
    );
    x += widths[k] + 8;
  });
  return c;
}

function link(l, i, theme) {
  const c = new Card({ id: `link-${l.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, width: 294, height: 88, theme, title: `${l.label} link`, loop: 10, build: 1.5 });
  const label = fit(l.label, 140, 24, 18);
  c.add(
    `<g class="${c.at('pop', 0.1 + i * 0.12)}">${icon(l.icon, 26, 28, 32, theme === 'light' ? c.levels[4] : c.colors.text)}</g>`,
    c.text(74, 52, label.text, { size: label.size, weight: 700, cls: c.at('fade', 0.2 + i * 0.12) }),
  );
  // An arrow made of squares.
  [[0, 4], [1, 3], [2, 2], [3, 1], [1, 0], [2, 0], [3, 0], [4, 0], [4, 1], [4, 2], [4, 3]].forEach(([x, y], k) =>
    c.add(c.square(230 + x * 8, 25 + y * 8, 6.6, c.levels[k < 4 ? 2 : 3], { cls: c.at('pop', 0.4 + i * 0.12 + k * 0.06) })),
  );
  return c;
}

function footer(theme) {
  const c = new Card({ id: 'footer', width: FULL, height: 178, theme, title: 'git push origin main. Everything up-to-date', loop: 12, build: 3.6 });
  const command = 'git push origin main';
  const step = textWidth('0', 25);
  c.add(c.text(32, 55, '$', { size: 25, weight: 700, fill: c.levels[theme === 'dark' ? 4 : 3] }));
  [...command].forEach((ch, i) => ch !== ' ' && c.add(c.text(32 + (i + 2) * step, 55, ch, { size: 25, cls: c.at('on', 0.2 + i * 0.05) })));
  const count = 68;
  const pitch = (FULL - 64 + 4) / count;
  range(count).forEach((i) => {
    const x = 32 + i * pitch;
    c.add(c.square(x, 80, pitch - 4, c.levels[0]), c.square(x, 80, pitch - 4, c.levels[1 + Math.min(3, Math.floor((i / count) * 4))], { cls: c.at('pop', 1.3 + i * 0.028) }));
  });
  c.add(
    c.text(32, 145, 'Everything up-to-date', { size: 25, weight: 700, cls: c.at('fade', 3.35) }),
    c.square(32 + textWidth('Everything up-to-date ', 25), 126, 21, c.levels[3], { cls: c.at('pop', 3.6) }),
  );
  return c;
}

// ---------------------------------------------------------------- write everything

await mkdir(cardsDir, { recursive: true });
const written = new Set();

async function save(draw) {
  let card;
  for (const theme of ['light', 'dark']) {
    card = draw(theme);
    const file = `${card.id}-${theme}.svg`;
    await writeFile(new URL(file, cardsDir), await card.svg());
    written.add(file);
  }
  return card;
}

const picture = (card, width) =>
  `<picture><source media="(prefers-color-scheme: dark)" srcset="profile/cards/${card.id}-dark.svg"><img src="profile/cards/${card.id}-light.svg" width="${width}" alt="${esc(card.title)}"></picture>`;
const linked = (url, html) => `<a href="${esc(url)}">${html}</a>`;
const block = (...items) => `<p align="center">\n  ${items.join('\n  ')}\n</p>`;

// A project of mine that is no longer public would lead visitors to a 404, so it is left out.
const publicRepos = isSample ? null : new Set(data.repos.map((r) => `https://github.com/${config.username}/${r.name}`.toLowerCase()));
const isGone = (p) => publicRepos && p.url.toLowerCase().startsWith(`https://github.com/${config.username}/`.toLowerCase()) && !publicRepos.has(p.url.toLowerCase().replace(/\/$/, ''));
for (const p of config.projects.filter(isGone)) console.warn(`Left out ${p.name}: ${p.url} is not a public repo.`);
const projects = config.projects.filter((p) => !isGone(p)).slice(0, 4);
const links = config.links.filter((l) => l.url).slice(0, 4);
const skipped = config.links.filter((l) => !l.url).map((l) => l.label);
if (skipped.length) console.log(`Left out because config.json has no address for them: ${skipped.join(', ')}.`);

const full = {};
for (const draw of [header, about, stack, stats, languages, streak, projectsHeading, footer]) full[draw.name] = await save(draw);
const projectCards = [];
for (const [i, p] of projects.entries()) projectCards.push(linked(p.url, picture(await save((theme) => project(p, i, theme)), '49%')));
const linkCards = [];
for (const [i, l] of links.entries()) linkCards.push(linked(l.url, picture(await save((theme) => link(l, i, theme)), '23%')));

const readme = [
  '<!-- Written by profile/render.mjs. Edit profile/config.json instead of this file. -->',
  block(picture(full.header, '100%')),
  block(picture(full.about, '100%')),
  block(picture(full.stack, '100%')),
  block(picture(full.stats, '49%'), picture(full.languages, '49%')),
  block(picture(full.streak, '100%')),
  ...(projectCards.length ? [block(picture(full.projectsHeading, '100%'))] : []),
  ...range(Math.ceil(projectCards.length / 2)).map((i) => block(...projectCards.slice(i * 2, i * 2 + 2))),
  ...(linkCards.length ? [block(...linkCards)] : []),
  block(picture(full.footer, '100%')),
].join('\n\n');
await writeFile(new URL('README.md', root), `${readme}\n`);

for (const file of await readdir(cardsDir)) if (file.endsWith('.svg') && !written.has(file)) await rm(new URL(file, cardsDir));
console.log(`Drew ${written.size} cards and wrote README.md${isSample ? ' with sample data' : ''}.`);
