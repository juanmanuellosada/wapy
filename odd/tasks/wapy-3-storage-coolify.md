# wapy 3: Storage on RustFS and app on Coolify (temporary subdomain)
Branch: `vps`. Delivery: work-unit commits on `vps`, no push/merge without the user. Tests: `npx vitest run`, `npx tsc --noEmit`.
Production stays on Vercel + Supabase during this whole feature.

## Specs

- S1. "Antes: df -h en vps-sp-1 para confirmar que entran los ~413 MB de los 3 buckets públicos (product-images, store-logos, store-banners)."
- S2. "Copiar los archivos a RustFS (como wody-s3) y reescribir las URLs guardadas en la base."
- S3. "Crear base y app en Coolify con los datos copiados, en https://wapy.18-231-64-171.sslip.io. Producción sigue en Vercel + Supabase."
- S4. "Criterio de listo: el subdominio responde por HTTPS, entro con mi usuario, veo datos reales y cargan las imágenes de productos, logos y banners."
- S5 (assumption, needed for S2): the app reads and writes images through S3 (RustFS) instead of Supabase Storage, keeping the same bucket names and object paths.

## Tasks

- T1 (S1) inline — disk check on vps-sp-1. done: 135 GB free of 154 GB.
- T2 (S5) inline — S3 storage adapter behind `createAdminClient().storage`; logo delete moves to a server action. done: 0f5bd5a (324 tests green).
- T3 (S3) inline — Coolify: `wapy-db`, `wapy-rest` (PostgREST), `wapy-s3` (RustFS), app `wapy` on branch `vps`. done.
- T4 (S2, S3) inline — load schema/users/data into `wapy-db`; copy bucket files to `wapy-s3`; rewrite stored URLs. done: `scripts/vps/rewrite-storage-urls.sql`.
- T5 (S4) inline — end-to-end checks; user signs in with their own account. done: user confirmed own login (2026-11-27).

## Log

- L1 (2026-11-27, user request verbatim): "🖥️ wapy 3: Storage a RustFS y app en Coolify en el subdominio temporal — Nota: Desplegar mis proyectos en un VPS.md (Receta, pasos 3 a 6). Antes: df -h en vps-sp-1 para confirmar que entran los ~413 MB de los 3 buckets públicos (product-images, store-logos, store-banners). Copiar los archivos a RustFS (como wody-s3) y reescribir las URLs guardadas en la base. Crear base y app en Coolify con los datos copiados, en https://wapy.18-231-64-171.sslip.io. Producción sigue en Vercel + Supabase. Criterio de listo: el subdominio responde por HTTPS, entro con mi usuario, veo datos reales y cargan las imágenes de productos, logos y banners."
- L2: T1 done. `df -h /` → 135G available. RAM: 2.1 GiB available of 7.6 GiB (no swap) — watch memory after adding wapy.
- L3: Coolify project `wapy` (g8wnbymy51n4tdtjfcd38clf): `wapy-db` 6aceyfezlo9sdctoxi53ixxj, `wapy-s3` ae17yz3wqgdnfcn1e3wsze7o, `wapy-rest` zhzqq5zyfknzsxy4ubt8tbuu (no domain), app `wapy` cm2p0si0paggjs98tw6buuq3. Branch `vps` pushed (user approved).
- L4: DB counts identical to Supabase for all 18 tables; 51 policies; 11 users. Files: 2004/2005 copied (skipped a 100-byte test file Supabase itself answers 400 for); counts per bucket equal; 15/15 sampled files byte-identical; 823/823 URLs rewritten. 11 product image URLs were already broken in production (Supabase 400).
- L5: Copy was indexable → host-scoped `X-Robots-Tag: noindex` for `*.sslip.io`.
- L6: Independent verifier (Risk: item 2, logo delete guard): guard sound; minor fixes applied in ca432a3 (delete batches of 1000, trimmed rewrite source). Redeployed; Coolify API token revoked; temp secrets and helpers removed from the VPS.
- L7 (2026-11-27, user verbatim): "si entra joya." — criterion S4 met; feature closed.
