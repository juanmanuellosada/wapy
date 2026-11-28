# wapy 4: crons, tested backup and auth mail through SES
Branch: `vps`. Delivery: work-unit commits on `vps`; push approved for this branch in wapy 3. Tests: `npx vitest run`, `npx tsc --noEmit`.
No DNS cutover and no Mercado Pago: the cutover is the week of 2026-11-30. Only SES verification records are added to the wapy.com.ar DNS (user approved).

## Specs

- S1. "Pasar los 3 crons de vercel.json a Scheduled Tasks de Coolify."
- S2. "Backup diario de la base a S3 y restaurarlo en una base aparte."
- S3. "Los mails de auth (verificación y recuperar contraseña) salen por SMTP de SES desde la auth propia: desaparece el Send Email Hook hacia Resend."
- S4. "No se toca el DNS ni Mercado Pago: el corte va la semana del 30/11." (user then approved adding only the SES DKIM / MAIL FROM records)
- S5. "Criterio de listo: los 3 crons corrieron con 200, la restauración tiene los mismos conteos por tabla, y un mail de recuperar contraseña llega desde el subdominio temporal."
- S6 (assumption, safety): the VPS copy must not email real customers once SMTP is configured; `EMAIL_ONLY_TO` restricts delivery to listed addresses.

## Tasks

- T1 (S3, S6) inline — email transport Resend → SMTP (nodemailer), `EMAIL_ONLY_TO` guard, auth delivery keyed on `SMTP_HOST`. done: dddce7c (329 tests green).
- T2 (S3, S4) inline — SES identity wapy.com.ar (DKIM + MAIL FROM in Vercel DNS), IAM SMTP user scoped to wapy.com.ar. done: identity verified (DKIM + MAIL FROM SUCCESS); IAM `ses-smtp-wapy`; SMTP_* in Coolify.
- T3 (S1) inline — `CRON_SECRET` + 3 Scheduled Tasks in Coolify; run each and observe 200. done: all 3 success (200) on 2026-11-28 01:05 UTC.
- T4 (S2) inline — S3 bucket + IAM user for backups, Coolify daily backup of `wapy-db`, restore into a throwaway Postgres, compare counts per table. done: 22 tables + 51 policies identical, md5 of products/orders/auth.users equal.
- T5 (S5) inline — password-reset mail from https://wapy.18-231-64-171.sslip.io arrives. SES Send=1 / Delivery=1 at 22:21 ART; done: user confirmed it arrived (2026-11-28).

## Log

- L1 (2026-11-27, user request verbatim): "🖥️ wapy 4: crons, backup probado y mails de auth por SES — Nota: Desplegar mis proyectos en un VPS.md (Receta, pasos 7 y 8, y wody 4/4 como modelo). Pasar los 3 crons de vercel.json a Scheduled Tasks de Coolify. Backup diario de la base a S3 y restaurarlo en una base aparte. Los mails de auth (verificación y recuperar contraseña) salen por SMTP de SES desde la auth propia: desaparece el Send Email Hook hacia Resend. No se toca el DNS ni Mercado Pago: el corte va la semana del 30/11. Criterio de listo: los 3 crons corrieron con 200, la restauración tiene los mismos conteos por tabla, y un mail de recuperar contraseña llega desde el subdominio temporal."
- L2: user decisions: add only SES records to the wapy.com.ar DNS; AWS through the AWS CLI (installed 2.42.5 in ~/.local, user configures credentials).
- L3: the Send Email Hook was already removed in wapy 2 (04de319); auth mails still used the Resend API. `pending-orders-digest` emails real store owners → S6.
- L4: Coolify Scheduled Tasks (UTC, same as vercel.json): check-subscriptions `0 6 * * *`, expire-orders `0 5 * * *`, pending-orders-digest `0 13 * * *`, command `wget -q -O - --header "Authorization: Bearer $CRON_SECRET" http://127.0.0.1:3000/api/cron/<route>`. Execute now: all success. Digest failed=1 send (no SMTP yet; caught, still 200). Without the secret, every cron → 401. `EMAIL_ONLY_TO=juanmalosada01@gmail.com` set before SMTP.
- L5: DNS wapy.com.ar (Vercel): 3 DKIM CNAMEs + `ses` MX/TXT added; Resend records untouched; no A/ALIAS change.
- L6: INCIDENT 2026-11-28 ~01:08–01:21 UTC: VPS lost networking (wody prod down ~13 min). Cause from journalctl -b -1: OOM at 00:35 UTC (no swap; killed llama-server) and `systemd-networkd: ens5: Could not set route: Connection timed out` → `ens5: Failed`; DHCP lease not renewed. Fix: reboot (user approved). Prevention (user approved): 4 GB /swapfile, swappiness 10, in fstab.
- L7: Backup: bucket wapy-backups-576436418823 (sa-east-1, public access blocked, SSE-S3, lifecycle 35 days), IAM `coolify-backups-wapy` (bucket-only policy), Coolify S3 storage `aws-wapy-backups`, `wapy-db` backup `0 7 * * *`, 7 days local / 30 S3, alert after 2 days without success. First backup 308,927 bytes; restore from S3 into a throwaway postgres:17-alpine (`--network none`) identical. Coolify API token revoked; helpers removed.
- L8 (2026-11-28, user verbatim): "1. si llegó." — S5 met; feature closed. AWS key rotation reported done by the user but not observed: the only active key of Administrador_aws is still the one pasted in chat (…QLDT); pending.
