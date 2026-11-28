# DELISKY public website and recruitment preview

## Deployment boundary

Workers Static Assets serves the existing bilingual templates, CSS, JS and images from one deployment. Django exports them during the build. At request time the Worker handles only public routes, Turnstile and the signed pull API. The six HTML pages and public assets have no PostgreSQL or tunnel dependency. Accountants continue using the existing Django views and protected file download. Every preview binding must belong to the staging project. Do not connect a real applicant or production database during preview.

## Provision an isolated preview

From a clean checkout with requirements installed, use PowerShell and Node 24. Authenticate Wrangler to the intended account. The commands below intentionally target workers.dev only.

```powershell
python public_site/build.py
cd public_site
Copy-Item wrangler.example.jsonc wrangler.preview.jsonc
npx wrangler@4 whoami
npx wrangler@4 d1 create delisky-recruitment-preview
npx wrangler@4 r2 bucket create delisky-recruitment-cv-preview
```

Enter the returned D1 ID in wrangler.preview.jsonc. Set PUBLIC_HOST to delisky-public-preview.<your-workers-subdomain>.workers.dev. Create a Turnstile widget restricted to that exact hostname and enter its public site key as SITE_KEY. Keep public R2 access and custom domains disabled. Store the widget secret and a separate random sync secret (at least 32 random bytes) in a password manager. Paste secrets only into the interactive prompts.

```powershell
npx wrangler@4 d1 migrations apply delisky-recruitment-preview --remote --config wrangler.preview.jsonc
npx wrangler@4 secret put TURNSTILE_SECRET --config wrangler.preview.jsonc
npx wrangler@4 secret put SYNC_SECRET --config wrangler.preview.jsonc
npx wrangler@4 deploy --config wrangler.preview.jsonc
```

For the local acceptance machine use an **isolated Windows VM** with its own PostgreSQL database named delisky_bi, separate media directory, Python environment and production settings. Set DB_NAME=delisky_bi, RECRUITMENT_SYNC_URL=https://<preview-host> and RECRUITMENT_SYNC_SECRET in that checkout's ACL-restricted .env; configure the normal database credentials there. Apply migrations on that VM before starting its Django processes.

```powershell
.\.venv\Scripts\python.exe manage.py migrate --settings=config.settings.production
.\scripts\run_recruitment_sync.ps1
.\scripts\install_recruitment_sync.ps1
.\scripts\check_recruitment_sync.ps1
```

Install the task only after the manual import passes. Run the installer with task registration privileges. Its S4U account needs batch logon, read access to the checkout and .env, write access to local media and ordinary outbound HTTPS. Use local storage and password-based PostgreSQL authentication on the VM. Check LastTaskResult=0 and the next five-minute run while logged out. To suspend automatic polling use Disable-ScheduledTask -TaskName 'DELISKY Recruitment Sync'; to remove the task run scripts/uninstall_recruitment_sync.ps1.

## Preview acceptance

1. Open /ar/ and /en/ at desktop and phone widths. Check navigation, images, section anchors, language direction, and the platform link to https://app.delisky-dz.com/. Compare with the current public site.
2. Turn off the isolated local VM. Submit synthetic applications through both language forms, one without CV and one with a harmless PDF. Check the success pages and reject a fake PDF.
3. In D1 run SELECT cloud_submission_id,sync_status,cv_key IS NOT NULL AS has_cv FROM applications; both should be PENDING. Check R2 has one UUID-named object. Anonymous CV GET must fail.
4. Boot the VM with automatic sync still disabled. Run the sync once. Confirm the two IDs exist once each in PostgreSQL, original submission times are preserved and the accountant can list, open, change status and download the PDF. Confirm other users cannot download it.
5. Verify SYNCED in D1 and repeat the command. Expect zero new rows. Simulate an ACK interruption in staging and repeat. The stored record and CV should be reused.
6. Install the scheduled task, log out, submit a third synthetic application and check it arrives automatically. Verify repeated triggers do not create concurrent importers. Record evidence using IDs and counters only.

## Operations and retention

The form generates a per-render submission key. Reposting the same form with a fresh Turnstile token is idempotent. A newly opened form starts a new application. A server-created UUID identifies each accepted submission. The API signs method, host, path including query, timestamp and nonce. Signatures expire in 120 seconds. D1 claims each nonce once. Keep both clocks synchronized. Failed applications rotate behind fewer-attempted rows. Pending data stays available through outages. A PostgreSQL advisory lock serializes command invocations. Each row commits before ACK; duplicate ACK preserves the original synced_at.

Default retention is indefinite pending written approval. Suggested review threshold is 30 days after SYNCED. Set the age in days as the bound SQL parameter in the following **read-only** review query. Reconcile R2 objects against D1 by generated key; investigate objects without rows after ambiguous write failures. Reconcile unreferenced local PDFs after storage/DB failures. Never remove a pending attachment. Confirm local DB and media backups before any separately approved purge. Avoid logging applicant payloads, widget tokens, signatures or filenames.

```sql
SELECT cloud_submission_id, synced_at FROM applications
WHERE sync_status='SYNCED' AND datetime(synced_at)<datetime('now', '-' || ? || ' days');
```

## Phase 2 gate and rollback

Only after signed preview acceptance, provision separate production D1/R2, secrets, widget and Worker, apply its D1 schema, verify public assets and test local imports. Retain the existing Django public routes. Record current public DNS record IDs, values, proxy settings and tunnel ingress order, and capture the app hostname and login response. Prevalidate certificates and the staged release. Plan an operator-controlled window; do not promise zero interruption until the routing change and rollback have been rehearsed.

Prefer Worker **routes** on the existing proxied apex and www DNS records for the first switch. This lets the existing tunnel stay available as immediate fallback. Set PUBLIC_HOST to the comma-separated apex and www hostnames and allow both exact names in the production Turnstile widget. Verify the route patterns cover only those two hosts, never app or a wildcard subdomain. Validate both languages, recruitment, HTTPS and app login from an external network after activation. If later adopting Worker custom domains, verify Cloudflare's record replacement and certificate status for each hostname first. Remove obsolete public tunnel ingresses only after both public hosts pass and the rollback window closes. Keep the app tunnel mapping intact.

If checks fail, disable the two public Worker routes or restore the recorded public custom-domain/DNS and ingress mappings as appropriate. Verify current Django public pages and app login externally. Keep cloud D1, private R2 and the outbound synchronizer available until all accepted applications are accounted for. No production action is automated by this PR.
