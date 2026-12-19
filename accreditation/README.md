# college-accreditation (Cloudflare Worker)

This Worker stores accreditation records, staff members and evidence-file references in D1. Evidence files go to each college's own storage: a private R2 bucket (the default) or the college's Google Shared Drive. D1 never stores file bytes. The website RAG Worker (`../site-rag`) is separate, and this Worker never touches it.

## Deploy

1. Run `npx wrangler login` (the Workers Paid plan is recommended).
2. Run `npm install`, then `npm run setup`. This creates the D1 database, applies the migrations, creates the private R2 bucket, deploys the Worker, and sets the `ACCREDITATION_TOKEN` and `FILE_LINK_SECRET` secrets. The token is saved to `.accreditation-token`, which git ignores.
3. Optional, for Google Drive: run `npm run setup -- --drive-key path/to/service-account.json`. This puts the key into the `GDRIVE_SERVICE_ACCOUNT` secret. Delete the key file afterwards. The key is never stored in code or in D1.
4. In Netlify, set these variables:
   - `ACCREDITATION_URL`: the workers.dev URL.
   - `ACCREDITATION_TOKEN`: the token saved in step 2.
   - Optional: `PUBLIC_SITE_URL` (used for links in WhatsApp messages), `WA_TEMPLATE_STAFF_WELCOME`, `WA_TEMPLATE_APPROVAL_SUMMARY`, `WA_TEMPLATE_RECORD_DECISION` and `WA_TEMPLATE_LANGUAGE` (default `en`).
5. On the admin page, go to Accreditation, then Evidence file storage, then "Copy old records and files now" (super admin). This copies the old Blobs data once. It is safe to run again. Reads switch to the Worker only after a run where every file was copied and its checksum checked.
6. On the admin page, go to Accreditation, then Staff members (institute admin). Add the staff and NAAC coordinators. Only active members can send files on WhatsApp.

## WhatsApp templates (submit to Meta as category "Utility")

Templates are needed for messages sent outside the 24-hour window. If a template is not set, a free-form message is sent instead, and WhatsApp delivers it only inside the window.

| Variable | Suggested template name | Body |
|---|---|---|
| `WA_TEMPLATE_STAFF_WELCOME` | `staff_welcome` | `You have been added as {{1}} for {{2}}. You can now send event photos and documents here.` |
| `WA_TEMPLATE_APPROVAL_SUMMARY` | `naac_daily_summary` | `{{1}} accreditation records are waiting for your approval at {{2}}. Reply PENDING to see them here, or review them with files at {{3}}` |
| `WA_TEMPLATE_RECORD_DECISION` | `naac_record_decision` | `Your accreditation record "{{1}}" was {{2}} by the NAAC coordinator. Note: {{3}}` |

## Security

- Every query is scoped to one `college_id` / `institute_id` (see `src/db.mjs`).
- The bucket is private. Files are served only by `/files/view`, through HMAC-signed links that expire after 30–900 seconds (5 minutes by default). Netlify requests a link only after it has checked the admin's login and institute.
- File types other than images, PDF and plain text are sent as downloads and never rendered.

## Tests

Run `npm test`. The tests use an in-memory D1 and R2, with Google Drive mocked through `fetch`.
