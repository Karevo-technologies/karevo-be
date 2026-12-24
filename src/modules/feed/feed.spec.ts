import { Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from '../support/feature-flags.service';
import { FeedService } from './feed.service';
import { HealthNewsService, NewsSource } from './health-news.service';
import { clip, parseFeed, plainText } from './rss';

const HOUR = 60 * 60_000;

describe('parseFeed', () => {
  it('reads RSS, decodes the text and drops undated, unsafe and DOCTYPE parts', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE rss [<!ENTITY boom "boom">]>
<rss version="2.0"><channel><title>NAFDAC</title><link>https://example.org</link>
  <item>
    <title>Public Alert No. 050/2026 &#8211; Recall of Doxycycline</title>
    <link>https://example.org/alert-50</link>
    <pubDate>Wed, 23 Dec 2026 10:54:23 +0000</pubDate>
    <description><![CDATA[<p>NAFDAC is alerting the public&#8230; to a recall.</p> [&#8230;]<p>The post <a href="x">Alert</a> appeared first on NAFDAC.</p>]]></description>
  </item>
  <item><title>No date</title><link>https://example.org/x</link></item>
  <item><title>Bad link</title><link>javascript:alert(1)</link><pubDate>Wed, 23 Dec 2026 10:00:00 +0000</pubDate></item>
  <item><title>2026</title><link>https://example.org/y</link><pubDate>Tue, 22 Dec 2026 10:00:00 +0000</pubDate><description>Short [&#8230;]</description></item>
</channel></rss>`;
    const stories = parseFeed(xml);
    expect(stories).toHaveLength(2);
    expect(stories[0]).toEqual({
      title: 'Public Alert No. 050/2026 – Recall of Doxycycline',
      link: 'https://example.org/alert-50',
      summary: 'NAFDAC is alerting the public… to a recall.',
      publishedAt: new Date('2026-12-23T10:54:23Z'),
    });
    // A title that looks like a number stays text, and "[…]" becomes an ellipsis.
    expect(stories[1]).toMatchObject({ title: '2026', summary: 'Short…' });
  });

  it('reads Atom, using the page link rather than the feed link', () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>WHO</title>
  <entry>
    <title type="html">Measles &amp;amp; you</title>
    <link rel="self" href="https://example.org/self"/>
    <link rel="alternate" href="https://example.org/measles"/>
    <updated>2026-12-21T08:00:00Z</updated>
    <summary>Get vaccinated.</summary>
  </entry>
</feed>`;
    expect(parseFeed(xml)).toEqual([
      { title: 'Measles & you', link: 'https://example.org/measles', summary: 'Get vaccinated.', publishedAt: new Date('2026-12-21T08:00:00Z') },
    ]);
  });

  it('turns HTML into plain text and clips at a word', () => {
    expect(plainText('<p>Tom &amp; Jerry&#8217;s &#x2014; <b>bold</b></p><script>steal()</script>')).toBe('Tom & Jerry’s — bold');
    expect(clip('alpha beta gamma delta', 18)).toBe('alpha beta gamma…');
    expect(clip('short', 10)).toBe('short');
  });
});

describe('HealthNewsService', () => {
  const nigeria: NewsSource = { id: 'a', name: 'Source A', url: 'https://a.example/feed', region: 'nigeria' };
  const world: NewsSource = { id: 'b', name: 'Source B', url: 'https://b.example/feed', region: 'world' };
  const rss = (items: { title: string; ago: number }[]) =>
    `<rss><channel>${items
      .map((i) => `<item><title>${i.title}</title><link>https://x.example/${encodeURIComponent(i.title)}</link><pubDate>${new Date(Date.now() - i.ago).toUTCString()}</pubDate></item>`)
      .join('')}</channel></rss>`;
  let feeds: Record<string, () => Response>;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    feeds = {
      [nigeria.url]: () => new Response(rss([{ title: 'A1', ago: 1 * HOUR }, { title: 'A2', ago: 3 * HOUR }])),
      [world.url]: () => new Response(rss([{ title: 'B1', ago: 2 * HOUR }])),
    };
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url) => feeds[String(url)]());
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads each source once, newest first, then serves that for 30 minutes', async () => {
    const news = new HealthNewsService([nigeria, world]);
    const first = await news.latest();
    expect(first.map((s) => s.title)).toEqual(['A1', 'B1', 'A2']);
    expect(first[0]).toMatchObject({ source: 'Source A', region: 'nigeria', url: 'https://x.example/A1' });
    expect(first[0].id).toHaveLength(16);
    await news.latest(Date.now() + 29 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('answers from the cache while it refreshes, and a failing source keeps its stories', async () => {
    const news = new HealthNewsService([nigeria, world]);
    await news.latest();
    feeds[nigeria.url] = () => new Response('down', { status: 503 });
    feeds[world.url] = () => new Response(rss([{ title: 'B-new', ago: 10 * 60_000 }]));
    const stale = await news.latest(Date.now() + 31 * 60_000);
    expect(stale.map((s) => s.title)).toEqual(['A1', 'B1', 'A2']);
    await news.refresh();
    expect((await news.latest()).map((s) => s.title)).toEqual(['B-new', 'A1', 'A2']);
  });

  it('answers the first request after a short wait, and a slow source joins when it arrives', async () => {
    let arrive!: () => void;
    const slow = new Promise<void>((resolve) => (arrive = resolve));
    fetchMock.mockImplementation(async (url) => {
      if (String(url) === world.url) await slow;
      return feeds[String(url)]();
    });
    const news = new HealthNewsService([nigeria, world], 50);
    expect((await news.latest()).map((s) => s.title)).toEqual(['A1', 'A2']);
    arrive();
    await news.refresh();
    expect((await news.latest()).map((s) => s.title)).toEqual(['A1', 'B1', 'A2']);
  });

  it("holds back a story dated in the future until its time, so it can't sit on top", async () => {
    feeds[world.url] = () =>
      new Response(rss([{ title: 'B1', ago: 2 * HOUR }, { title: 'B-ahead', ago: -3 * HOUR }, { title: 'B-skew', ago: -5 * 60_000 }]));
    const news = new HealthNewsService([nigeria, world]);
    expect((await news.latest()).map((s) => s.title)).toEqual(['B-skew', 'A1', 'B1', 'A2']);
  });

  it('tries again after 2 minutes when every source failed, and refuses oversized feeds', async () => {
    feeds[nigeria.url] = () => new Response('x', { headers: { 'content-length': '3000000' } });
    feeds[world.url] = () => {
      throw new Error('timeout');
    };
    const news = new HealthNewsService([nigeria, world]);
    expect(await news.latest()).toEqual([]);
    await news.latest(Date.now() + 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await news.latest(Date.now() + 3 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await news.refresh();
  });
});

describe('FeedService', () => {
  const at = new Date('2026-12-23T09:00:00Z');
  const prisma = { feedPost: { findMany: jest.fn().mockResolvedValue([{ id: 'p1', title: 'Hello', body: 'Welcome to Karevo', linkUrl: null, publishedAt: at }]) } };
  const news = { latest: jest.fn().mockResolvedValue([{ id: 'n1' }]) };

  it('shows published posts, and news only while the switch is on', async () => {
    const on = new FeedService(prisma as unknown as PrismaService, news as unknown as HealthNewsService, { isOn: async () => true } as unknown as FeatureFlagsService);
    expect(await on.feed()).toEqual({
      posts: [{ id: 'p1', title: 'Hello', body: 'Welcome to Karevo', linkUrl: null, publishedAt: at.toISOString() }],
      news: [{ id: 'n1' }],
      newsOn: true,
    });
    expect(prisma.feedPost.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { publishedAt: { not: null } } }));

    news.latest.mockClear();
    const off = new FeedService(prisma as unknown as PrismaService, news as unknown as HealthNewsService, { isOn: async () => false } as unknown as FeatureFlagsService);
    expect(await off.feed()).toMatchObject({ news: [], newsOn: false });
    expect(news.latest).not.toHaveBeenCalled();
  });
});
