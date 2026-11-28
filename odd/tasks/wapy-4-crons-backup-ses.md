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

- T1 (S3, S6) inline — email transport Resend → SMTP (nodemailer), `EMAIL_ONLY_TO` guard, auth delivery keyed on `SMTP_HOST`.
- T2 (S3, S4) inline — SES identity wapy.com.ar (DKIM + MAIL FROM in Vercel DNS), IAM SMTP user scoped to wapy.com.ar.
- T3 (S1) inline — `CRON_SECRET` + 3 Scheduled Tasks in Coolify; run each and observe 200.
- T4 (S2) inline — S3 bucket + IAM user for backups, Coolify daily backup of `wapy-db`, restore into a throwaway Postgres, compare counts per table.
- T5 (S5) inline — password-reset mail from https://wapy.18-231-64-171.sslip.io arrives.

## Log

- L1 (2026-11-27, user request verbatim): "🖥️ wapy 4: crons, backup probado y mails de auth por SES — Nota: Desplegar mis proyectos en un VPS.md (Receta, pasos 7 y 8, y wody 4/4 como modelo). Pasar los 3 crons de vercel.json a Scheduled Tasks de Coolify. Backup diario de la base a S3 y restaurarlo en una base aparte. Los mails de auth (verificación y recuperar contraseña) salen por SMTP de SES desde la auth propia: desaparece el Send Email Hook hacia Resend. No se toca el DNS ni Mercado Pago: el corte va la semana del 30/11. Criterio de listo: los 3 crons corrieron con 200, la restauración tiene los mismos conteos por tabla, y un mail de recuperar contraseña llega desde el subdominio temporal."
- L2: user decisions: add only SES records to the wapy.com.ar DNS; AWS through the AWS CLI (installed 2.42.5 in ~/.local, user configures credentials).
- L3: the Send Email Hook was already removed in wapy 2 (04de319); auth mails still used the Resend API. `pending-orders-digest` emails real store owners → S6.
