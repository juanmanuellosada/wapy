import type { createAdminClient } from '@/lib/supabase/server';

const BUCKET = 'product-images';

function pathFromUrl(url: string): string | null {
  try {
    const match = new URL(url).pathname.match(/\/product-images\/(.+)$/);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Removes product image files from Storage, but ONLY those that no other
 * product (products.image_urls) and no variant (product_variants.image_url)
 * still references. Duplicated products share the same file URLs, so deleting
 * blindly would break the copies.
 *
 * The reference check is global (not scoped to the store). Products listed in
 * `excludeProductIds` are ignored as referrers (use it when their rows are
 * about to be, or were just, deleted). When `storeId` is given, only files
 * under `{storeId}/` are ever removed. Best-effort: errors are logged.
 */
export async function removeUnreferencedProductImages(
  admin: ReturnType<typeof createAdminClient>,
  urls: string[],
  opts: { excludeProductIds?: string[]; storeId?: string } = {}
): Promise<void> {
  const candidates = [...new Set(urls)].filter((u) => {
    const path = pathFromUrl(u);
    if (!path || path.split('/').includes('..')) return false;
    return !opts.storeId || path.startsWith(`${opts.storeId}/`);
  });
  if (candidates.length === 0) return;

  try {
    const excluded = new Set(opts.excludeProductIds ?? []);
    const [{ data: productRefs, error: pErr }, { data: variantRefs, error: vErr }] =
      await Promise.all([
        admin.from('products').select('id, image_urls').overlaps('image_urls', candidates),
        admin.from('product_variants').select('image_url').in('image_url', candidates),
      ]);
    // If we cannot prove a file is unreferenced, keep it.
    if (pErr || vErr) {
      console.warn('[removeUnreferencedProductImages] reference check failed:', pErr ?? vErr);
      return;
    }

    const referenced = new Set<string>();
    for (const p of productRefs ?? []) {
      if (excluded.has(p.id)) continue;
      for (const u of p.image_urls ?? []) referenced.add(u);
    }
    for (const v of variantRefs ?? []) {
      if (v.image_url) referenced.add(v.image_url);
    }

    const paths = candidates
      .filter((u) => !referenced.has(u))
      .map(pathFromUrl)
      .filter((p): p is string => p !== null);
    if (paths.length === 0) return;

    const { error } = await admin.storage.from(BUCKET).remove(paths);
    if (error) console.warn('[removeUnreferencedProductImages] storage remove failed:', error);
  } catch (e) {
    console.warn('[removeUnreferencedProductImages] failed:', e);
  }
}
