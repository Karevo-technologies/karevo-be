import { XMLParser } from 'fast-xml-parser';

/** One story as a news feed describes it, before Karevo trims it for the app. */
export interface RawStory {
  title: string;
  link: string;
  summary: string;
  publishedAt: Date;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  // Keep every value as text: a title like "2026" must not turn into a number.
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => name === 'item' || name === 'entry' || name === 'link',
});

/**
 * Reads an RSS 2.0 or Atom feed. Stories without a title, a web link or a
 * readable date are left out. Feeds never need a DOCTYPE, so it is removed
 * before parsing: entity declarations in one are how XML bombs work.
 */
export function parseFeed(xml: string): RawStory[] {
  const doc = parser.parse(xml.replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/gi, '')) as Record<string, unknown>;
  const rss = (doc.rss as Record<string, unknown> | undefined)?.channel as Record<string, unknown> | undefined;
  const atom = doc.feed as Record<string, unknown> | undefined;
  const entries = (rss?.item ?? atom?.entry ?? []) as Record<string, unknown>[];
  const stories: RawStory[] = [];
  for (const e of entries) {
    const title = plainText(text(e.title));
    const link = webLink(e.link);
    const date = new Date(text(e.pubDate ?? e.published ?? e.updated ?? e['dc:date']));
    if (!title || !link || Number.isNaN(date.getTime())) continue;
    const summary = cleanSummary(plainText(text(e.description ?? e.summary ?? e['content:encoded'] ?? e.content)));
    stories.push({ title, link, summary, publishedAt: date });
  }
  return stories;
}

/** A tag's text, whether the parser gave a string, an object with attributes, or a list. */
function text(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return text(v[0]);
  if (v && typeof v === 'object' && '#text' in v) return text((v as Record<string, unknown>)['#text']);
  return '';
}

/** RSS gives the link as text; Atom as <link href> tags, where the page is the "alternate" one. */
function webLink(v: unknown): string | null {
  const links = Array.isArray(v) ? v : [v];
  for (const l of links) {
    const href = typeof l === 'string' ? l : l && typeof l === 'object' ? (l as Record<string, unknown>)['@_href'] : undefined;
    const rel = l && typeof l === 'object' ? (l as Record<string, unknown>)['@_rel'] : undefined;
    if (typeof href !== 'string' || (rel !== undefined && rel !== 'alternate')) continue;
    const url = safeWebUrl(href.trim());
    if (url) return url;
  }
  return null;
}

/** Only http(s) addresses: never javascript:, data: or anything else a feed might slip in. */
export function safeWebUrl(href: string): string | null {
  try {
    const url = new URL(href);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  hellip: '…', ndash: '–', mdash: '—', copy: '©', reg: '®', trade: '™',
};

/** Feed text often holds HTML, sometimes escaped twice: strip the tags, decode what's left, tidy the spaces. */
export function plainText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => codePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n: string) => NAMED[n.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

function codePoint(n: number): string {
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

/** WordPress ends summaries with "[…]" and "The post … appeared first on …". */
function cleanSummary(s: string): string {
  const text = s.replace(/\s*The post .{1,300} appeared first on .{1,120}?\.?$/i, '').trim();
  const cut = text.replace(/\s*\[(…|\.\.\.)\]$/, '');
  // "[…]" becomes a plain ellipsis, unless the sentence already ended.
  return cut === text || /[.!?…]$/.test(cut) ? cut : `${cut}…`;
}

/** Cuts at a word boundary and adds an ellipsis. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}
