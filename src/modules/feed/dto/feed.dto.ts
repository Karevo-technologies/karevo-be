import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, IsUrl, Length, MaxLength } from 'class-validator';
import { Trim } from '../../../common/validation/transforms';

/** A post from the Karevo team. */
export interface FeedPostView {
  id: string;
  title: string;
  body: string;
  linkUrl: string | null;
  publishedAt: string;
}

/** A story from one of the health news sources (health-news.service.ts). */
export interface NewsStoryView {
  id: string;
  /** The source's name, e.g. "NAFDAC". */
  source: string;
  region: 'nigeria' | 'world';
  title: string;
  /** Plain text, at most 280 characters. */
  summary: string;
  /** The story on the source's own site. */
  url: string;
  publishedAt: string;
}

/** GET /feed: Karevo's posts and the latest health news, each newest first. */
export interface FeedView {
  posts: FeedPostView[];
  news: NewsStoryView[];
  /** False while the super admin has health news switched off. */
  newsOn: boolean;
}

/** An empty link field means "no link". */
const EmptyToNull = () => Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? null : value));

export class CreateFeedPostDto {
  @Trim() @IsString() @Length(3, 120, { message: 'Write a title of 3 to 120 characters' }) title: string;
  @Trim() @IsString() @Length(3, 3000, { message: 'Write the post in 3 to 3,000 characters' }) body: string;
  @IsOptional()
  @EmptyToNull()
  @Trim()
  @IsUrl({ protocols: ['https'], require_protocol: true }, { message: 'The link must be a full address starting with https://' })
  @MaxLength(500, { message: 'The link can be up to 500 characters' })
  linkUrl?: string | null;
  /** True publishes it straight away; false saves a draft. */
  @IsBoolean() publish: boolean;
}

export class UpdateFeedPostDto {
  @Trim() @IsString() @Length(3, 120, { message: 'Write a title of 3 to 120 characters' }) title: string;
  @Trim() @IsString() @Length(3, 3000, { message: 'Write the post in 3 to 3,000 characters' }) body: string;
  @IsOptional()
  @EmptyToNull()
  @Trim()
  @IsUrl({ protocols: ['https'], require_protocol: true }, { message: 'The link must be a full address starting with https://' })
  @MaxLength(500, { message: 'The link can be up to 500 characters' })
  linkUrl?: string | null;
}

export interface AdminFeedPostView {
  id: string;
  title: string;
  body: string;
  linkUrl: string | null;
  createdAt: string;
  updatedAt: string;
  /** Null while it's a draft. */
  publishedAt: string | null;
  createdByName: string;
}
