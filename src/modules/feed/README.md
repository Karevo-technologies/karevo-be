# Feed (D-46)

The patient app's Feed page: posts from the Karevo team and health news.

| Route | Who | What |
| --- | --- | --- |
| `GET /feed` | patients | `{ posts, news, newsOn }`: published posts and the latest stories, each newest first |
| `GET /admin/feed-posts` | super admin, Ops / Support | every post, drafts included |
| `POST /admin/feed-posts` | super admin | `{ title, body, linkUrl?, publish }`: a draft, or published straight away |
| `PUT /admin/feed-posts/:id` | super admin | change the title, text or link |
| `POST /admin/feed-posts/:id/publish`, `/unpublish` | super admin | show it in the app, or take it out |
| `DELETE /admin/feed-posts/:id` | super admin | delete it (its title stays in the audit log) |

- Post routes live in `admin-support.controller.ts`, since they're on the super admin Support page.
- News: `health-news.service.ts` holds the list of sources. To add one, check its feed is health-only and loads with a plain request, then add it to `NEWS_SOURCES`.
- Stories are cached in memory for 30 minutes and refreshed in the background. Only the first request after a restart waits, for 5 seconds at most; each source joins the list as it arrives.
- The `health_news` feature switch hides all news; posts still show.
