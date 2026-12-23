# Support & Config module

Help requests, announcements, Terms of Service and Privacy Policy versions, and feature switches (D-44). Karevo staff manage all four from the super admin Support page; those routes are in the admin module (`admin-support.controller.ts`).

## Patients and organisation staff

Patient routes are at the top level; organisation staff use the same paths under `/org`.

| Endpoint | What it does |
| --- | --- |
| `GET /support/tickets` | Your requests, newest first |
| `POST /support/tickets` `{subject, message}` | Open a request. 5 an hour; at most 5 unresolved at once; refused with `503 FEATURE_PAUSED` while the switch is off |
| `GET /support/tickets/:id` | One request with its messages. Someone else's is `404` |
| `POST /support/tickets/:id/messages` `{message}` | Reply. Sends it back to Karevo (`open`). A closed request is `409` |
| `GET /broadcasts` | Announcements showing now (at most 3) |
| `GET /legal` | The current Terms and Privacy Policy, with when you accepted each (`acceptedAt`, null if not yet) |
| `POST /legal/accept` `{versionIds}` | Accept current versions. An older version is `409`, so the app shows the newest |

For organisation staff, `GET /org/broadcasts`, `GET /org/legal` and `POST /org/legal/accept` work before two-factor setup (D-42); support requests need it. All of them work before the organisation is verified.

Requesters see staff replies as "Karevo support", never a staff member's name, and never the internal note.

## Super admin (`/admin`)

| Endpoint | Roles | What it does |
| --- | --- | --- |
| `GET /admin/support/tickets?status=active\|open\|waiting\|resolved\|closed\|all` | super_admin, ops_support | The queue. `active` (default) is open and waiting, oldest first |
| `GET /admin/support/tickets/:id` | super_admin, ops_support | The request, who sent it (patient emails masked) and the thread |
| `POST /admin/support/tickets/:id/messages` `{message}` | super_admin, ops_support | Reply. The request becomes `waiting` and the requester is emailed that there's a reply, without its text |
| `PATCH /admin/support/tickets/:id` `{status?, note?}` | super_admin, ops_support | Change the status or the internal note |
| `GET /admin/broadcasts` | super_admin, ops_support | Every announcement |
| `POST /admin/broadcasts` `{title, body, audience, days}` | super_admin | Publish one for patients, organisations or everyone, for 1 to 30 days |
| `POST /admin/broadcasts/:id/end` | super_admin | Stop showing it now |
| `GET /admin/legal` | super_admin, ops_support | Every version, which is current, how many accepted it, and how many accounts could |
| `POST /admin/legal` `{document, audience, version, summary, body}` | super_admin | Publish a version. It is current at once; a version number can't be reused |
| `GET /admin/legal/acceptances?document=&audience=` | super_admin, ops_support | The latest 100 acceptances |
| `GET /admin/flags` | super_admin, ops_support | The switches and who changed them last |
| `PUT /admin/flags/:key` `{enabled}` | super_admin | Turn a switch on or off |

Every change is in the admin audit log (`support.reply`, `support.update`, `broadcast.create`, `broadcast.end`, `legal.publish`, `flag.on`, `flag.off`). The internal note's text stays out of it.

## Feature switches

Listed in `feature-flags.service.ts`; a switch with no database row is on. The API enforces each one, so an old app or a direct API call can't get round it.

| Key | Off means |
| --- | --- |
| `patient_signup` | No new patient accounts, by email or Google. Existing patients (Google too) still sign in |
| `org_signup` | No new organisation registrations. Invites still work |
| `support_requests` | No new support requests. Replies on open ones still work |

## Storage

`SupportTicket` subjects, messages and internal notes are encrypted (`*Enc`): requests can hold health details. Announcements, terms and switches are not secret and are stored as text.
