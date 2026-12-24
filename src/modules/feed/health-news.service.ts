import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { NewsStoryView } from './dto/feed.dto';
import { clip, parseFeed, RawStory } from './rss';

export interface NewsSource {
  id: string;
  name: string;
  url: string;
  region: 'nigeria' | 'world';
}

/**
 * Where the Feed's health news comes from: public bodies and established
 * health desks only, so the app never passes on rumours. To add one, check
 * that its feed is health-only and loads with a plain request.
 */
export const NEWS_SOURCES: NewsSource[] = [
  { id: 'nafdac', name: 'NAFDAC', url: 'https://nafdac.gov.ng/feed/', region: 'nigeria' },
  { id: 'nigeria-health-watch', name: 'Nigeria Health Watch', url: 'https://nigeriahealthwatch.com/feed/', region: 'nigeria' },
  { id: 'premium-times', name: 'Premium Times', url: 'https://www.premiumtimesng.com/category/health/feed', region: 'nigeria' },
  { id: 'punch-healthwise', name: 'Punch Healthwise', url: 'https://healthwise.punchng.com/feed/', region: 'nigeria' },
  { id: 'who-africa', name: 'WHO Africa', url: 'https://www.afro.who.int/rss/featured-news.xml', region: 'world' },
  { id: 'un-news', name: 'UN News', url: 'https://news.un.org/feed/subscribe/en/news/topic/health/feed/rss.xml', region: 'world' },
];

const FRESH_MS = 30 * 60_000;
/** When every source failed, try again sooner than the usual 30 minutes. */
const RETRY_MS = 2 * 60_000;
/** Generous, since refreshes run in the background: some Nigerian sites take over 10 seconds to answer. */
const TIMEOUT_MS = 15_000;
/** The first request after a restart waits this long at most, then answers with the sources that have arrived. */
const FIRST_WAIT_MS = 5_000;
const MAX_BYTES = 2_000_000;
const PER_SOURCE = 8;
const MAX_STORIES = 60;
const MAX_AGE_MS = 45 * 24 * 60 * 60_000;
/** Leeway for a news site's clock running a little fast. */
const MAX_AHEAD_MS = 10 * 60_000;

/**
 * Health news for the patient Feed. The API reads the feeds itself and keeps
 * the stories in memory, so patients' browsers never contact the news sites
 * until someone opens a story. Patients get the cached list straight away; it
 * is refreshed in the background once it's 30 minutes old. Only the first
 * request after a restart waits, for 5 seconds at most; each source joins the
 * list as it arrives, so a slow one never holds up the rest.
 */
@Injectable()
export class HealthNewsService {
  private readonly logger = new Logger(HealthNewsService.name);
  private readonly bySource = new Map<string, NewsStoryView[]>();
  private stories: NewsStoryView[] = [];
  private staleAt = 0;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly sources: NewsSource[] = NEWS_SOURCES,
    private readonly firstWaitMs = FIRST_WAIT_MS,
  ) {}

  async latest(now = Date.now()): Promise<NewsStoryView[]> {
    if (now >= this.staleAt) {
      const refresh = this.refresh();
      if (this.staleAt === 0) await this.atMost(refresh, this.firstWaitMs);
    }
    return this.stories;
  }

  /** One refresh at a time; callers during a refresh share it. */
  refresh(): Promise<void> {
    this.loading ??= this.load().finally(() => (this.loading = null));
    return this.loading;
  }

  private async load(): Promise<void> {
    let anyRead = false;
    await Promise.all(
      this.sources.map(async (source) => {
        try {
          this.bySource.set(source.id, await this.read(source));
          anyRead = true;
          this.publish();
        } catch (err) {
          // A source that failed this time keeps the stories it had.
          this.logger.warn(`Couldn't read ${source.name}: ${(err as Error).message}`);
        }
      }),
    );
    this.publish();
    this.staleAt = Date.now() + (anyRead ? FRESH_MS : RETRY_MS);
  }

  /** Every source's stories in one list, newest first, without any past the age limit. */
  private publish(): void {
    const cutoff = Date.now() - MAX_AGE_MS;
    this.stories = [...this.bySource.values()]
      .flat()
      .filter((s) => Date.parse(s.publishedAt) >= cutoff)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
      .slice(0, MAX_STORIES);
  }

  private async atMost(work: Promise<void>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  private async read(source: NewsSource): Promise<NewsStoryView[]> {
    const res = await fetch(source.url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; KarevoFeed/1.0; +https://www.karevo.id)',
        Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await readCapped(res, MAX_BYTES);
    const latest = Date.now() + MAX_AHEAD_MS;
    return parseFeed(xml)
      // A story dated ahead (a feed with the wrong time zone) waits until then, so it can't sit on top as "just now".
      .filter((story) => story.publishedAt.getTime() <= latest)
      .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
      .slice(0, PER_SOURCE)
      .map((story) => toView(source, story));
  }
}

function toView(source: NewsSource, story: RawStory): NewsStoryView {
  return {
    id: createHash('sha256').update(`${source.id}|${story.link}`).digest('base64url').slice(0, 16),
    source: source.name,
    region: source.region,
    title: clip(story.title, 200),
    summary: clip(story.summary, 280),
    url: story.link,
    publishedAt: story.publishedAt.toISOString(),
  };
}

/** Reads the body as text, giving up past `max` bytes so one odd feed can't fill the memory. */
async function readCapped(res: Response, max: number): Promise<string> {
  if (Number(res.headers.get('content-length') ?? 0) > max) throw new Error('feed too large');
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new Error('feed too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
