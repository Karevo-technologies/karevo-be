# Alerts (D-45)

Email and push alerts for patients, for things that shouldn't wait until they next open Karevo.

| What happens | Email | Push | Opens |
| --- | --- | --- | --- |
| An organisation asks to see the patient's records | "Cedar Clinic asked to see your records" | "Record request" | Consents |
| A browser new to the account signs in | "New sign-in to your Karevo account" | "New sign-in to Karevo" | Settings (devices) |

- Email goes when Notifications > Email is on, push when Push is on. Both default to on; push also needs the browser's permission and a subscription.
- Alerts name the organisation, never the reason it gave. They run in the background and never fail the request that raised them. Deactivated accounts get none.

## Push

- `GET /me/push` gives `{ publicKey }`, the VAPID public key for `pushManager.subscribe`, or `null` while push is switched off.
- `POST /me/push/subscriptions` `{ endpoint, keys: { p256dh, auth } }` saves this browser (204). Only the browsers' push services are accepted (`isPushEndpoint`), so a stored address can never make the API call another host.
- `POST /me/push/unsubscribe` `{ endpoint }` stops alerts on this browser (204).
- Sending: `web-push` with `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`, high urgency, kept by the push service for 6 hours. Subscriptions the push service calls gone (404/410) are deleted; at most 10 per person are kept.
- The patient app's service worker (`public/sw.js`) shows the alert and opens its `url` when tapped.

## Setup

1. Run `npx web-push generate-vapid-keys` once.
2. On Render, set `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (secret), and optionally `VAPID_SUBJECT` (e.g. `mailto:support@karevo.id`).
3. Changing the keys later breaks every existing subscription: people turn Push on again.
