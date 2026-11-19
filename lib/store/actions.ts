'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { createServerClient, createAdminClient } from '@/lib/supabase/server';
import { z } from 'zod';
import {
  basicsSchema,
  lookSchema,
  whatsappSchema,
  socialLinksSchema,
} from '@/lib/onboarding/schemas';
import type { SocialLinks } from '@/lib/store/social-links';
import { getPlanLimits, isUnlimited } from '@/lib/plans/limits';
import type { PlanId } from '@/lib/plans/limits';
import { getStoreMpConnectionStatus } from '@/lib/store/checkout/oauth';
import { getSubscriptionState } from '@/lib/subscription/state';
import { validateProductFields, checkBatchFits, validatePriceTiers, validateMultibuy } from '@/lib/store/product-validation';
import { resolveEffectiveCost, type PriceTier } from '@/lib/store/pricing';
import { MAX_PHOTOS_PER_ZIP } from '@/lib/store/bulk-import/zip';
import { removeUnreferencedProductImages } from '@/lib/store/product-image-cleanup';
import { SORT_MODE_IDS, type SortMode } from '@/lib/storefront/sorting';

// Section item schema (without the min-1 array constraint — dashboard can have 0)
const sortModeSchema = z.enum(SORT_MODE_IDS as unknown as [SortMode, ...SortMode[]]);

const sectionItemSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, 'El nombre de la sección es requerido').max(40, 'Máximo 40 caracteres'),
  slug: z.string().min(1),
  position: z.number().int().min(0),
  parent_id: z.string().nullable().optional(),
  // null = heredar el orden por defecto de la tienda. Tiene que sobrevivir el
  // viaje como null: convertirlo a 'manual' desengancharía la sección de los
  // cambios futuros del default.
  sort_mode: sortModeSchema.nullable().optional(),
});

// ---------------------------------------------------------------------------
// Auth guard (shared)
// ---------------------------------------------------------------------------

async function requireOwner() {
  const supabase = await createServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  return user;
}

async function requireOwnerStore() {
  const user = await requireOwner();
  const admin = createAdminClient();
  const { data: store } = await admin
    .from('stores')
    .select('*')
    .eq('owner_id', user.id)
    .maybeSingle();
  return { user, store };
}

// ---------------------------------------------------------------------------
// Shared result types
// ---------------------------------------------------------------------------

type SaveResult = { ok: true; storeId: string } | { error: string };

// ---------------------------------------------------------------------------
// saveStoreBasics — UPDATE name + description only. Does NOT touch slug or onboarding_step.
// ---------------------------------------------------------------------------

export async function saveStoreBasics(formData: {
  name: string;
  description?: string;
  social_links?: SocialLinks;
}): Promise<SaveResult> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  // Validate only name + description (no slug here)
  const parsed = basicsSchema
    .pick({ name: true, description: true })
    .safeParse(formData);
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }
  const { name, description } = parsed.data;

  // Validate social links if provided; normalize empty strings to absent keys
  let social_links: Record<string, string> = {};
  if (formData.social_links) {
    const parsedLinks = socialLinksSchema.safeParse(formData.social_links);
    if (!parsedLinks.success) {
      return { error: parsedLinks.error.issues[0].message };
    }
    for (const [key, val] of Object.entries(parsedLinks.data)) {
      if (val && val !== '') social_links[key] = val;
    }
  }

  const admin = createAdminClient();
  // social_links column not yet in the generated types — cast via `as any` until
  // the user reruns `supabase gen types` after applying migration 020.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (admin.from('stores') as any)
    .update({
      name,
      description: description ?? null,
      social_links,
      updated_at: new Date().toISOString(),
    })
    .eq('id', store.id);

  if (error) return { error: 'No se pudo guardar la información.' };

  revalidatePath('/dashboard', 'layout');
  revalidatePath('/[slug]', 'page');
  return { ok: true, storeId: store.id };
}

// ---------------------------------------------------------------------------
// saveStoreLook — UPDATE theme + logo_url. Does NOT touch onboarding_step.
// ---------------------------------------------------------------------------

export async function saveStoreLook(formData: {
  accent_color: string;
  logo_url?: string | null;
  banner?: { type: 'color' | 'image'; value: string } | null;
}): Promise<SaveResult> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const parsed = lookSchema.safeParse(formData);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const { accent_color, logo_url } = parsed.data;

  const existingTheme =
    store.theme && typeof store.theme === 'object' && !Array.isArray(store.theme)
      ? (store.theme as Record<string, unknown>)
      : {};

  const newTheme: Record<string, unknown> = { ...existingTheme, accent_color };
  if (formData.banner !== undefined) {
    if (formData.banner) {
      newTheme.banner = formData.banner;
    } else {
      delete newTheme.banner;
    }
  }

  const admin = createAdminClient();
  const { error } = await admin
    .from('stores')
    .update({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      theme: newTheme as any,
      logo_url: logo_url ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', store.id);

  if (error) return { error: 'No se pudo guardar el look.' };

  revalidatePath('/dashboard', 'layout');
  return { ok: true, storeId: store.id };
}

// ---------------------------------------------------------------------------
// saveBannerConfig — UPDATE only theme.banner (called from client after upload/change).
// ---------------------------------------------------------------------------

export async function saveBannerConfig(
  banner: { type: 'color' | 'image'; value: string } | null
): Promise<{ ok: true } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const existingTheme =
    store.theme && typeof store.theme === 'object' && !Array.isArray(store.theme)
      ? (store.theme as Record<string, unknown>)
      : {};

  const newTheme: Record<string, unknown> = { ...existingTheme };
  if (banner) {
    newTheme.banner = banner;
  } else {
    delete newTheme.banner;
  }

  const admin = createAdminClient();
  const { error } = await admin
    .from('stores')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .update({ theme: newTheme as any, updated_at: new Date().toISOString() })
    .eq('id', store.id);

  if (error) return { error: 'No se pudo guardar el banner.' };

  revalidatePath('/dashboard', 'layout');
  revalidatePath('/[slug]', 'page');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// saveLogoUrl — UPDATE just logo_url (called from client after upload).
// ---------------------------------------------------------------------------

export async function saveLogoUrl(logoUrl: string | null): Promise<{ ok: true } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const admin = createAdminClient();
  const { error } = await admin
    .from('stores')
    .update({ logo_url: logoUrl, updated_at: new Date().toISOString() })
    .eq('id', store.id);

  if (error) return { error: 'No se pudo guardar el logo.' };

  revalidatePath('/dashboard', 'layout');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// saveStoreSections — batch UPSERT/delete. Does NOT touch onboarding_step.
// ---------------------------------------------------------------------------

type SectionInput = {
  id?: string;
  name: string;
  slug: string;
  position: number;
  parent_id?: string | null;
  sort_mode?: SortMode | null;
};

export async function saveStoreSections(formData: {
  sections: SectionInput[];
  /** Secciones de primer nivel que van antes del bloque "Lo más pedido". Omitido = no tocar. */
  topSellersPosition?: number;
}): Promise<SaveResult> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  // Validate each section item individually (no min-1 constraint — dashboard allows 0)
  const sectionsSchema = z.array(sectionItemSchema);
  const parsed = sectionsSchema.safeParse(formData.sections);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const sections = parsed.data;

  const topSellersPosition = formData.topSellersPosition;
  if (
    topSellersPosition !== undefined &&
    (!Number.isInteger(topSellersPosition) || topSellersPosition < 0)
  ) {
    return { error: 'La posición de "Lo más pedido" no es válida.' };
  }

  // Plan limit: only top-level sections (parent_id == null) count against the limit.
  // Subsections are free — they don't consume slots.
  const storePlan = (store as unknown as { plan: PlanId | null }).plan;
  const sectionLimit = getPlanLimits(storePlan).maxSections;
  const topLevelCount = sections.filter((s) => !s.parent_id).length;
  if (!isUnlimited(sectionLimit) && topLevelCount > sectionLimit) {
    return { error: `Llegaste al límite de tu plan (${sectionLimit} secciones). Pasate a Pro para sumar secciones ilimitadas.` };
  }

  const admin = createAdminClient();

  const { data: existingSections } = await admin
    .from('sections')
    .select('id')
    .eq('store_id', store.id);

  const existingIds = new Set((existingSections ?? []).map((s) => s.id));
  const incomingIds = new Set(sections.filter((s) => s.id).map((s) => s.id!));

  const toDelete = [...existingIds].filter((id) => !incomingIds.has(id));
  if (toDelete.length > 0) {
    await admin.from('sections').delete().in('id', toDelete);
  }

  for (const section of sections) {
    if (section.id) {
      await admin
        .from('sections')
        .update({
          name: section.name,
          slug: section.slug,
          position: section.position,
          parent_id: section.parent_id ?? null,
          sort_mode: section.sort_mode ?? null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', section.id)
        .eq('store_id', store.id);
    } else {
      await admin.from('sections').insert({
        store_id: store.id,
        name: section.name,
        slug: section.slug,
        position: section.position,
        parent_id: section.parent_id ?? null,
        sort_mode: section.sort_mode ?? null,
        is_active: true,
      });
    }
  }

  await admin
    .from('stores')
    .update({
      ...(topSellersPosition !== undefined ? { top_sellers_position: topSellersPosition } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq('id', store.id);

  revalidatePath('/dashboard', 'layout');
  return { ok: true, storeId: store.id };
}

// ---------------------------------------------------------------------------
// saveCatalogSortPreferences — orden por defecto del catálogo + agotados al final.
// El default solo alcanza a las secciones que heredan (sort_mode NULL); el
// toggle de stock se aplica a todas, porque no compite con el modo de orden.
// ---------------------------------------------------------------------------

export async function saveCatalogSortPreferences(formData: {
  default_product_sort: string;
  out_of_stock_last: boolean;
}): Promise<{ ok: true } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const parsed = z
    .object({
      default_product_sort: sortModeSchema,
      out_of_stock_last: z.boolean(),
    })
    .safeParse(formData);
  if (!parsed.success) return { error: 'El orden elegido no es válido.' };

  const admin = createAdminClient();
  const { error } = await admin
    .from('stores')
    .update({
      default_product_sort: parsed.data.default_product_sort,
      out_of_stock_last: parsed.data.out_of_stock_last,
      updated_at: new Date().toISOString(),
    })
    .eq('id', store.id);

  if (error) return { error: 'No se pudieron guardar las preferencias de orden.' };

  revalidatePath('/dashboard', 'layout');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// deleteStoreSection — DELETE a single section (FK cascade sets products' section_id to NULL).
// ---------------------------------------------------------------------------

export async function deleteStoreSection(sectionId: string): Promise<{ ok: true } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const admin = createAdminClient();
  const { error } = await admin
    .from('sections')
    .delete()
    .eq('id', sectionId)
    .eq('store_id', store.id);

  if (error) return { error: 'No se pudo borrar la sección.' };

  revalidatePath('/dashboard', 'layout');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// saveStoreProduct — UPSERT single product. Does NOT touch onboarding_step.
// ---------------------------------------------------------------------------

type ProductInput = {
  id?: string;
  name: string;
  description?: string | null;
  price_cents: number;
  stock?: number | null;
  section_id?: string | null;
  image_urls: string[];
  position: number;
  is_active?: boolean;
  min_quantity?: number;
  qty_step?: number;
  // undefined = not touched by this call (preserves the existing value on update);
  // null = explicitly "sin promo".
  promo_price_cents?: number | null;
  // undefined = not touched by this call (preserves the existing tiers on update);
  // [] = explicitly "sin tramos".
  price_tiers?: PriceTier[];
  // Costo de mercadería (add-product-cost-tracking, Pro únicamente).
  // undefined = not touched by this call (preserves the existing cost on update);
  // null = explicitly "sin costo cargado"; 0 es un valor válido (Decisión D3).
  cost_cents?: number | null;
  // Oferta NxM (add-multibuy-offers). undefined = not touched by this call
  // (preserves the existing offer on update); ambos null = explicitly "sin oferta".
  multibuy_buy?: number | null;
  multibuy_pay?: number | null;
};

/** Validates a product-level promo price against its regular price. Server is the source of truth (design Decisión 4). */
function validatePromoPrice(
  promo: number | null | undefined,
  regularCents: number
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (promo === undefined || promo === null) return { ok: true, value: null };
  if (promo < 0 || promo >= regularCents) {
    return { error: 'El precio promocional debe ser mayor o igual a 0 y menor al precio regular.', ok: false };
  }
  return { ok: true, value: promo };
}

/**
 * Valida el costo de mercadería (add-product-cost-tracking, Decisión D3):
 * null es "sin dato", 0 es "costo cero" — ambos válidos, sin relación de
 * orden con el precio de venta (vender a pérdida es legítimo).
 */
function validateCostCents(
  cost: number | null | undefined
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (cost === undefined || cost === null) return { ok: true, value: null };
  if (!Number.isInteger(cost) || cost < 0) {
    return { error: 'El costo debe ser un número entero mayor o igual a 0.', ok: false };
  }
  return { ok: true, value: cost };
}

/**
 * Reemplaza los tramos de precio por cantidad de un producto (delete + insert).
 * Se llama SOLO cuando el caller mandó `price_tiers` explícitamente, para que los
 * call-sites parciales (toggle activo, reorder) no borren los tramos existentes.
 */
async function syncProductPriceTiers(
  admin: ReturnType<typeof createAdminClient>,
  productId: string,
  tiers: PriceTier[]
): Promise<{ ok: true } | { error: string }> {
  const { error: deleteError } = await admin
    .from('product_price_tiers')
    .delete()
    .eq('product_id', productId);
  if (deleteError) return { error: 'No se pudieron actualizar los tramos por cantidad.' };

  if (tiers.length === 0) return { ok: true };

  const { error: insertError } = await admin.from('product_price_tiers').insert(
    tiers.map((t) => ({
      product_id: productId,
      min_quantity: t.min_quantity,
      unit_price_cents: t.unit_price_cents,
    }))
  );
  if (insertError) return { error: 'No se pudieron guardar los tramos por cantidad.' };

  return { ok: true };
}

/**
 * Lee los tramos de una lista de productos, agrupados por product_id.
 * Los productos sin tramos no aparecen en el mapa.
 */
export async function getProductPriceTiers(
  productIds: string[]
): Promise<Record<string, PriceTier[]>> {
  if (productIds.length === 0) return {};
  const admin = createAdminClient();
  const { data } = await admin
    .from('product_price_tiers')
    .select('product_id, min_quantity, unit_price_cents')
    .in('product_id', productIds)
    .order('min_quantity');

  const byProduct: Record<string, PriceTier[]> = {};
  for (const row of data ?? []) {
    (byProduct[row.product_id] ??= []).push({
      min_quantity: row.min_quantity,
      unit_price_cents: row.unit_price_cents,
    });
  }
  return byProduct;
}

export async function saveStoreProduct(
  product: ProductInput
): Promise<{ ok: true; productId: string } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const admin = createAdminClient();

  // Validate image count against plan limit (applies to both create and edit).
  const storePlan = (store as unknown as { plan: PlanId | null }).plan;
  const { maxImagesPerProduct, allowCostTracking } = getPlanLimits(storePlan);
  if (!isUnlimited(maxImagesPerProduct) && product.image_urls.length > maxImagesPerProduct) {
    return {
      error: `Tu plan permite hasta ${maxImagesPerProduct} imagen${maxImagesPerProduct === 1 ? '' : 'es'} por producto. Pasate a un plan superior para subir más.`,
    };
  }

  // El costo es Pro únicamente: el servidor rechaza la escritura sin confiar
  // en que la interfaz oculte el campo (add-product-cost-tracking, Decisión D6/D7).
  if (product.cost_cents !== undefined && !allowCostTracking) {
    return { error: 'Tu plan no incluye el costo de mercadería. Pasate a Pro para cargarlo.' };
  }

  if (product.id) {
    // promo_price_cents is only included in the update when the caller explicitly
    // sends it — callers that don't touch pricing (toggle active, reorder) must not
    // silently wipe out an existing promo.
    const promoUpdate: { promo_price_cents?: number | null } = {};
    if (product.promo_price_cents !== undefined) {
      const promoResult = validatePromoPrice(product.promo_price_cents, product.price_cents);
      if (!promoResult.ok) return { error: promoResult.error };
      promoUpdate.promo_price_cents = promoResult.value;
    }

    // Misma regla para la cantidad mínima y el paso: si el caller no los manda,
    // no se tocan. Con `?? 1` los call-sites parciales (toggle activo, reorden
    // del onboarding) los reseteaban a 1 sin que el dueño hiciera nada.
    const quantityUpdate: { min_quantity?: number; qty_step?: number } = {};
    if (product.min_quantity !== undefined) quantityUpdate.min_quantity = product.min_quantity;
    if (product.qty_step !== undefined) quantityUpdate.qty_step = product.qty_step;

    if (product.price_tiers !== undefined) {
      const tierIssues = validatePriceTiers(product.price_tiers, product.price_cents);
      if (tierIssues.length > 0) return { error: tierIssues[0].message };
    }

    // cost_cents sigue el mismo patrón que promo_price_cents: undefined = no
    // tocar, para que un guardado que no toca el costo no lo borre.
    const costUpdate: { cost_cents?: number | null } = {};
    if (product.cost_cents !== undefined) {
      const costResult = validateCostCents(product.cost_cents);
      if (!costResult.ok) return { error: costResult.error };
      costUpdate.cost_cents = costResult.value;
    }

    // La oferta NxM sigue el mismo patrón: undefined = no tocar.
    const multibuyUpdate: { multibuy_buy?: number | null; multibuy_pay?: number | null } = {};
    if (product.multibuy_buy !== undefined || product.multibuy_pay !== undefined) {
      const mbIssues = validateMultibuy(product.multibuy_buy, product.multibuy_pay);
      if (mbIssues.length > 0) return { error: mbIssues[0].message };
      multibuyUpdate.multibuy_buy = product.multibuy_buy ?? null;
      multibuyUpdate.multibuy_pay = product.multibuy_pay ?? null;
    }

    const { error } = await admin
      .from('products')
      .update({
        name: product.name,
        description: product.description ?? null,
        price_cents: product.price_cents,
        stock: product.stock ?? null,
        section_id: product.section_id ?? null,
        image_urls: product.image_urls,
        position: product.position,
        is_active: product.is_active ?? true,
        updated_at: new Date().toISOString(),
        ...quantityUpdate,
        ...promoUpdate,
        ...costUpdate,
        ...multibuyUpdate,
      })
      .eq('id', product.id)
      .eq('store_id', store.id);

    if (error) return { error: 'No se pudo actualizar el producto.' };

    if (product.price_tiers !== undefined) {
      const tierResult = await syncProductPriceTiers(admin, product.id, product.price_tiers);
      if ('error' in tierResult) return { error: tierResult.error };
    }

    revalidatePath('/dashboard', 'layout');
    return { ok: true, productId: product.id };
  }

  // Plan limit: only enforce on INSERT (no product.id means new product).
  const productLimit = getPlanLimits(storePlan).maxProducts;
  if (!isUnlimited(productLimit)) {
    const { count } = await admin
      .from('products')
      .select('id', { count: 'exact', head: true })
      .eq('store_id', store.id);
    if ((count ?? 0) >= productLimit) {
      return { error: `Llegaste al límite de tu plan (${productLimit} productos). Pasate a Pro para sumar productos ilimitados.` };
    }
  }

  const promoResult = validatePromoPrice(product.promo_price_cents, product.price_cents);
  if (!promoResult.ok) return { error: promoResult.error };

  const costResult = validateCostCents(product.cost_cents);
  if (!costResult.ok) return { error: costResult.error };

  if (product.price_tiers !== undefined) {
    const tierIssues = validatePriceTiers(product.price_tiers, product.price_cents);
    if (tierIssues.length > 0) return { error: tierIssues[0].message };
  }

  const mbIssues = validateMultibuy(product.multibuy_buy, product.multibuy_pay);
  if (mbIssues.length > 0) return { error: mbIssues[0].message };

  const { data: newProduct, error: insertError } = await admin
    .from('products')
    .insert({
      store_id: store.id,
      name: product.name,
      description: product.description ?? null,
      price_cents: product.price_cents,
      promo_price_cents: promoResult.value,
      cost_cents: costResult.value,
      multibuy_buy: product.multibuy_buy ?? null,
      multibuy_pay: product.multibuy_pay ?? null,
      stock: product.stock ?? null,
      section_id: product.section_id ?? null,
      image_urls: product.image_urls,
      position: product.position,
      is_active: true,
      currency: 'ARS',
      min_quantity: product.min_quantity ?? 1,
      qty_step: product.qty_step ?? 1,
    })
    .select('id')
    .single();

  if (insertError || !newProduct) {
    return { error: 'No se pudo crear el producto.' };
  }

  if (product.price_tiers !== undefined && product.price_tiers.length > 0) {
    const tierResult = await syncProductPriceTiers(admin, newProduct.id, product.price_tiers);
    if ('error' in tierResult) return { error: tierResult.error };
  }

  revalidatePath('/dashboard', 'layout');
  return { ok: true, productId: newProduct.id };
}

// ---------------------------------------------------------------------------
// countUncostedOrders / backfillProductCost — completar el costo de pedidos
// anteriores al guardar el costo de un producto (add-cost-backfill-on-save).
//
// Ambas operan sobre TODAS las líneas de `product_id`, sin importar si el
// costo se cargó en el producto o en una de sus variantes (D4): el costo
// efectivo de cada línea se resuelve con la misma regla que la creación de
// pedidos, `resolveEffectiveCost` (override de variante, si no el del
// producto). Filtrar por un `product_id` puntual ya excluye por construcción
// las líneas de un producto borrado del catálogo: al borrarse, `order_items
// .product_id` queda en NULL (ON DELETE SET NULL) y nunca matchea este id.
// ---------------------------------------------------------------------------

export type CountUncostedOrdersResult =
  | { ok: true; lineCount: number; orderCount: number }
  | { error: string };

export async function countUncostedOrders(productId: string): Promise<CountUncostedOrdersResult> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const { allowCostTracking } = getPlanLimits((store as unknown as { plan: PlanId | null }).plan);
  if (!allowCostTracking) return { error: 'Tu plan no incluye el costo de mercadería.' };

  const admin = createAdminClient();

  const { data: product } = await admin
    .from('products')
    .select('id')
    .eq('id', productId)
    .eq('store_id', store.id)
    .maybeSingle();
  if (!product) return { error: 'Producto no encontrado.' };

  const { data: rows, error } = await admin
    .from('order_items')
    .select('order_id')
    .eq('product_id', productId)
    .is('cost_at_purchase', null);
  if (error) return { error: 'No se pudieron contar los pedidos sin costo.' };

  const orderIds = new Set((rows ?? []).map((r) => r.order_id));
  return { ok: true, lineCount: rows?.length ?? 0, orderCount: orderIds.size };
}

export type BackfillProductCostResult = { ok: true; updated: number } | { error: string };

export async function backfillProductCost(productId: string): Promise<BackfillProductCostResult> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const { allowCostTracking } = getPlanLimits((store as unknown as { plan: PlanId | null }).plan);
  if (!allowCostTracking) return { error: 'Tu plan no incluye el costo de mercadería.' };

  const admin = createAdminClient();

  const { data: product } = await admin
    .from('products')
    .select('id, cost_cents')
    .eq('id', productId)
    .eq('store_id', store.id)
    .maybeSingle();
  if (!product) return { error: 'Producto no encontrado.' };

  const { data: variants } = await admin
    .from('product_variants')
    .select('id, cost_override')
    .eq('product_id', productId);
  const costOverrideByVariantId = new Map((variants ?? []).map((v) => [v.id, v.cost_override] as const));

  const { data: items, error } = await admin
    .from('order_items')
    .select('id, variant_id')
    .eq('product_id', productId)
    .is('cost_at_purchase', null);
  if (error) return { error: 'No se pudieron completar los pedidos.' };

  // D1, innegociable: solo se tocan líneas sin costo. Se agrupan por el costo
  // efectivo que les corresponde para actualizarlas en una sola tanda por
  // valor (una variante con override propio puede diferir del producto).
  const idsByCost = new Map<number, string[]>();
  for (const item of items ?? []) {
    const effectiveCost = resolveEffectiveCost(
      { cost_cents: product.cost_cents },
      item.variant_id ? { cost_override: costOverrideByVariantId.get(item.variant_id) ?? null } : null
    );
    if (effectiveCost == null) continue; // sin costo en ningún nivel: queda sin completar
    const ids = idsByCost.get(effectiveCost) ?? [];
    ids.push(item.id);
    idsByCost.set(effectiveCost, ids);
  }

  let updated = 0;
  for (const [cost, ids] of idsByCost) {
    // El `.is('cost_at_purchase', null)` se repite acá a propósito: es la
    // misma condición innegociable (D1) aplicada en el UPDATE, no solo en el
    // SELECT previo — nunca se pisa un costo ya congelado.
    const { data: updatedRows, error: updateError } = await admin
      .from('order_items')
      .update({ cost_at_purchase: cost, cost_is_estimated: true })
      .in('id', ids)
      .is('cost_at_purchase', null)
      .select('id');
    if (updateError) return { error: 'No se pudieron completar los pedidos.' };
    updated += updatedRows?.length ?? 0;
  }

  revalidatePath('/dashboard', 'layout');
  return { ok: true, updated };
}

// ---------------------------------------------------------------------------
// bulkCreateProducts — INSERT en lote de productos borrador desde un import
// de fotos (design.md, Decisiones 2, 5, 7 y 8). Plan Pro únicamente.
// ---------------------------------------------------------------------------

type BulkCreateItem = { name: string; imageUrl: string };
type BulkCreateDefaults = { sectionId?: string | null; priceCents?: number };

export async function bulkCreateProducts(
  items: BulkCreateItem[],
  defaults?: BulkCreateDefaults
): Promise<{ ok: true; created: number } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const storePlan = (store as unknown as { plan: PlanId | null }).plan;
  const { allowBulkProducts, maxProducts } = getPlanLimits(storePlan);
  if (!allowBulkProducts) {
    return { error: 'Tu plan no incluye alta masiva de productos. Pasate a Pro para habilitarla.' };
  }

  if (items.length === 0) {
    return { error: 'No hay fotos para crear productos.' };
  }
  if (items.length > MAX_PHOTOS_PER_ZIP) {
    return { error: `El lote no puede superar los ${MAX_PHOTOS_PER_ZIP} productos.` };
  }
  if (items.some((item) => !item.name?.trim() || !item.imageUrl?.trim())) {
    return { error: 'Cada producto necesita un nombre y una imagen.' };
  }

  const priceCents = defaults?.priceCents ?? 0;
  if (!Number.isInteger(priceCents) || priceCents < 0) {
    return { error: 'El precio debe ser un número entero mayor o igual a 0.' };
  }

  const admin = createAdminClient();

  // Sección por defecto del lote: si viene, debe pertenecer a esta tienda.
  const sectionId = defaults?.sectionId ?? null;
  if (sectionId) {
    const { data: section } = await admin
      .from('sections')
      .select('id')
      .eq('id', sectionId)
      .eq('store_id', store.id)
      .maybeSingle();
    if (!section) return { error: 'La sección elegida no pertenece a tu tienda.' };
  }

  // Límite de productos del plan: se valida contra el lote completo, no de a
  // uno (design.md, Decisión 8). Se rechaza el lote entero si no entra.
  if (!isUnlimited(maxProducts)) {
    const { count } = await admin
      .from('products')
      .select('id', { count: 'exact', head: true })
      .eq('store_id', store.id);
    const fit = checkBatchFits(count ?? 0, items.length, maxProducts);
    if (!fit.ok) return { error: fit.message };
  }

  const { data: maxPositionRow } = await admin
    .from('products')
    .select('position')
    .eq('store_id', store.id)
    .order('position', { ascending: false })
    .limit(1)
    .maybeSingle();

  let nextPosition = (maxPositionRow?.position ?? -1) + 1;

  const rows = items.map((item) => ({
    store_id: store.id,
    name: item.name,
    description: null,
    price_cents: priceCents,
    promo_price_cents: null,
    stock: null,
    section_id: sectionId,
    image_urls: [item.imageUrl],
    position: nextPosition++,
    is_active: false,
    currency: 'ARS',
  }));

  const { data: inserted, error } = await admin.from('products').insert(rows).select('id');

  if (error || !inserted) {
    console.warn('[bulkCreateProducts] insert failed:', error);
    return { error: 'No se pudieron crear los productos. Intentá de nuevo.' };
  }

  revalidatePath('/dashboard', 'layout');
  return { ok: true, created: inserted.length };
}

// ---------------------------------------------------------------------------
// bulkUpdateProducts — UPDATE en lote desde la grilla de edición masiva
// (design.md, Decisiones 6 y 7). Plan Pro únicamente.
// ---------------------------------------------------------------------------

type BulkUpdateRow = {
  id: string;
  name: string;
  description: string | null;
  price_cents: number;
  promo_price_cents: number | null;
  section_id: string | null;
  stock: number | null;
  is_active: boolean;
  // undefined = esta fila no tocó los tramos; [] = "sin tramos".
  price_tiers?: PriceTier[];
  // Costo de mercadería (add-product-cost-tracking, Pro únicamente). undefined =
  // esta fila no tocó el costo (la grilla oculta la columna a planes no-Pro);
  // null = "sin costo cargado"; 0 es un valor válido (Decisión D3). Ver 3.5.
  cost_cents?: number | null;
  // Oferta NxM (add-multibuy-offers). undefined = esta fila no la tocó; ambos
  // null = "sin oferta". Igual que el costo, viaja para todas las filas o ninguna.
  multibuy_buy?: number | null;
  multibuy_pay?: number | null;
};

export async function bulkUpdateProducts(
  rows: BulkUpdateRow[]
): Promise<{ ok: true; updated: number } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const storePlan = (store as unknown as { plan: PlanId | null }).plan;
  const { allowBulkProducts, allowCostTracking } = getPlanLimits(storePlan);
  if (!allowBulkProducts) {
    return { error: 'Tu plan no incluye edición masiva de productos. Pasate a Pro para habilitarla.' };
  }

  if (rows.length === 0) {
    return { error: 'No hay cambios para guardar.' };
  }

  // El costo es Pro únicamente (mismo gating que saveStoreProduct, D6/D7).
  // Además, dentro de un mismo lote viaja para TODAS las filas o para NINGUNA:
  // mandarlo parcial arriesgaría que el upsert en lote complete con NULL las
  // filas que no lo mandaron, borrando costos ya cargados.
  const rowsWithCost = rows.filter((r) => r.cost_cents !== undefined).length;
  if (rowsWithCost > 0 && rowsWithCost !== rows.length) {
    return { error: 'Error interno: el costo debe enviarse para todos los productos del lote o para ninguno.' };
  }
  if (rowsWithCost > 0 && !allowCostTracking) {
    return { error: 'Tu plan no incluye el costo de mercadería. Pasate a Pro para cargarlo.' };
  }

  // La oferta NxM sigue la misma regla de todo-o-nada por el upsert en lote.
  const rowsWithMultibuy = rows.filter(
    (r) => r.multibuy_buy !== undefined || r.multibuy_pay !== undefined
  ).length;
  if (rowsWithMultibuy > 0 && rowsWithMultibuy !== rows.length) {
    return { error: 'Error interno: la oferta NxM debe enviarse para todos los productos del lote o para ninguno.' };
  }

  const admin = createAdminClient();

  // Todos los ids recibidos deben pertenecer a la tienda del usuario, o se
  // rechaza la operación entera.
  const ids = rows.map((r) => r.id);
  const { data: owned } = await admin.from('products').select('id').eq('store_id', store.id).in('id', ids);
  const ownedIds = new Set((owned ?? []).map((p) => p.id));
  if (ids.some((id) => !ownedIds.has(id))) {
    return { error: 'Uno o más productos no pertenecen a tu tienda.' };
  }

  // Validar todo el lote antes de escribir nada.
  for (const row of rows) {
    const issues = validateProductFields({
      name: row.name,
      description: row.description,
      price_cents: row.price_cents,
      promo_price_cents: row.promo_price_cents,
      stock: row.stock,
      price_tiers: row.price_tiers,
      cost_cents: row.cost_cents,
      multibuy_buy: row.multibuy_buy,
      multibuy_pay: row.multibuy_pay,
    });
    if (issues.length > 0) return { error: issues[0].message };
  }

  // Un único UPDATE en lote (upsert por PK): éxito o fallo es todo-o-nada.
  const updateRows = rows.map((row) => ({
    id: row.id,
    store_id: store.id,
    name: row.name,
    description: row.description,
    price_cents: row.price_cents,
    promo_price_cents: row.promo_price_cents,
    section_id: row.section_id,
    stock: row.stock,
    is_active: row.is_active,
    updated_at: new Date().toISOString(),
    ...(row.cost_cents !== undefined ? { cost_cents: row.cost_cents } : {}),
    ...(rowsWithMultibuy > 0
      ? { multibuy_buy: row.multibuy_buy ?? null, multibuy_pay: row.multibuy_pay ?? null }
      : {}),
  }));

  const { error } = await admin.from('products').upsert(updateRows);

  if (error) {
    console.warn('[bulkUpdateProducts] upsert failed:', error);
    return { error: 'No se pudieron guardar los cambios. Intentá de nuevo.' };
  }

  // Tramos por cantidad: solo se tocan las filas que los mandaron explícitamente.
  // Delete + insert en lote (una query cada uno) para no hacer N round-trips.
  const rowsWithTiers = rows.filter((r) => r.price_tiers !== undefined);
  if (rowsWithTiers.length > 0) {
    const { error: deleteError } = await admin
      .from('product_price_tiers')
      .delete()
      .in('product_id', rowsWithTiers.map((r) => r.id));

    if (deleteError) {
      console.warn('[bulkUpdateProducts] tier delete failed:', deleteError);
      return { error: 'Se guardaron los precios pero no se pudieron actualizar los tramos por cantidad.' };
    }

    const tierRows = rowsWithTiers.flatMap((r) =>
      (r.price_tiers ?? []).map((t) => ({
        product_id: r.id,
        min_quantity: t.min_quantity,
        unit_price_cents: t.unit_price_cents,
      }))
    );

    if (tierRows.length > 0) {
      const { error: insertError } = await admin.from('product_price_tiers').insert(tierRows);
      if (insertError) {
        console.warn('[bulkUpdateProducts] tier insert failed:', insertError);
        return { error: 'Se guardaron los precios pero no se pudieron guardar los tramos por cantidad.' };
      }
    }
  }

  revalidatePath('/dashboard', 'layout');
  return { ok: true, updated: rows.length };
}

// ---------------------------------------------------------------------------
// reorderProducts — actualiza SOLO la posición de un grupo de productos.
// Se usa al arrastrar en el dashboard: a diferencia de saveStoreProduct (que
// reescribe la fila entera) toca un único campo, y revalida una sola vez en
// lugar de una por producto.
// ---------------------------------------------------------------------------

export async function reorderProducts(
  order: { id: string; position: number }[]
): Promise<{ ok: true } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };
  if (order.length === 0) return { ok: true };

  const admin = createAdminClient();

  // El .eq('store_id') de cada update hace de guarda de pertenencia: un id
  // ajeno simplemente no matchea ninguna fila.
  const results = await Promise.all(
    order.map(({ id, position }) =>
      admin.from('products').update({ position }).eq('id', id).eq('store_id', store.id)
    )
  );

  if (results.some((r) => r.error)) {
    console.warn('[reorderProducts] update failed');
    return { error: 'No se pudo guardar el nuevo orden.' };
  }

  revalidatePath('/dashboard', 'layout');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// deleteStoreProduct — DELETE row + remove image files from storage.
// ---------------------------------------------------------------------------

export async function deleteStoreProduct(
  productId: string
): Promise<{ ok: true } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const admin = createAdminClient();

  const { data: product } = await admin
    .from('products')
    .select('image_urls')
    .eq('id', productId)
    .eq('store_id', store.id)
    .maybeSingle();

  const { error } = await admin
    .from('products')
    .delete()
    .eq('id', productId)
    .eq('store_id', store.id);

  if (error) return { error: 'No se pudo borrar el producto.' };

  // Rows are gone: only remove files no other product/variant still uses.
  await removeUnreferencedProductImages(admin, product?.image_urls ?? [], {
    excludeProductIds: [productId],
    storeId: store.id,
  });

  revalidatePath('/dashboard', 'layout');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// bulkDeleteProducts — DELETE en lote desde la grilla de edición masiva.
// Misma semántica que deleteStoreProduct (borrado de fila + imágenes de
// Storage best-effort), aplicada a varios productos a la vez. Plan Pro
// únicamente.
// ---------------------------------------------------------------------------

export async function bulkDeleteProducts(
  ids: string[]
): Promise<{ ok: true; deleted: number } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const storePlan = (store as unknown as { plan: PlanId | null }).plan;
  const { allowBulkProducts } = getPlanLimits(storePlan);
  if (!allowBulkProducts) {
    return { error: 'Tu plan no incluye edición masiva de productos. Pasate a Pro para habilitarla.' };
  }

  if (ids.length === 0) {
    return { error: 'No hay productos seleccionados.' };
  }

  const admin = createAdminClient();

  // Todos los ids recibidos deben pertenecer a la tienda del usuario, o se
  // rechaza la operación entera sin borrar nada.
  const { data: owned } = await admin
    .from('products')
    .select('id, image_urls')
    .eq('store_id', store.id)
    .in('id', ids);
  const ownedById = new Map((owned ?? []).map((p) => [p.id, p]));
  if (ids.some((id) => !ownedById.has(id))) {
    return { error: 'Uno o más productos no pertenecen a tu tienda.' };
  }

  const { error } = await admin.from('products').delete().eq('store_id', store.id).in('id', ids);

  if (error) return { error: 'No se pudieron borrar los productos.' };

  // Rows are gone: only remove files no other product/variant still uses.
  await removeUnreferencedProductImages(
    admin,
    ids.flatMap((id) => ownedById.get(id)?.image_urls ?? []),
    { excludeProductIds: ids, storeId: store.id }
  );

  revalidatePath('/dashboard', 'layout');
  return { ok: true, deleted: ids.length };
}

// ---------------------------------------------------------------------------
// cleanupRemovedProductImages — called after a product edit is saved, with the
// URLs dropped (or uploaded and discarded) during the edit. Deletes only files
// inside the owner's store folder that nothing else references.
// ---------------------------------------------------------------------------

export async function cleanupRemovedProductImages(
  urls: string[]
): Promise<{ ok: true } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };
  if (!Array.isArray(urls) || urls.some((u) => typeof u !== 'string')) {
    return { error: 'Datos inválidos.' };
  }

  await removeUnreferencedProductImages(createAdminClient(), urls, { storeId: store.id });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// duplicateProduct — INSERT a copy of an existing product with "(copia N)" suffix.
// ---------------------------------------------------------------------------

export async function duplicateProduct(
  productId: string
): Promise<{ ok: true; product: { id: string; name: string; section_id: string | null; position: number; is_active: boolean; image_urls: string[]; price_cents: number; stock: number | null; description: string | null; store_id: string; currency: string | null; created_at: string; updated_at: string } } | { error: string }> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const admin = createAdminClient();

  // Fetch original product (must belong to owner's store)
  const { data: original } = await admin
    .from('products')
    .select('*')
    .eq('id', productId)
    .eq('store_id', store.id)
    .maybeSingle();

  if (!original) return { error: 'Producto no encontrado.' };

  // Plan limit: count existing products before inserting the duplicate.
  const storePlan = (store as unknown as { plan: PlanId | null }).plan;
  const productLimit = getPlanLimits(storePlan).maxProducts;
  if (!isUnlimited(productLimit)) {
    const { count } = await admin
      .from('products')
      .select('id', { count: 'exact', head: true })
      .eq('store_id', store.id);
    if ((count ?? 0) >= productLimit) {
      return { error: `Llegaste al límite de tu plan (${productLimit} productos). Pasate a Pro para sumar productos ilimitados.` };
    }
  }

  // Determine the base name (strip existing "(copia N)" suffix if present)
  const baseName = original.name.replace(/ \(copia(?: \d+)?\)$/, '');

  // Find existing copies to compute next suffix number
  const { data: siblings } = await admin
    .from('products')
    .select('name')
    .eq('store_id', store.id)
    .like('name', `${baseName} (copia%`);

  let copyNumber = 1;
  if (siblings && siblings.length > 0) {
    const numbers = siblings.map((s) => {
      const m = s.name.match(/ \(copia(?: (\d+))?\)$/);
      if (!m) return 0;
      return m[1] ? parseInt(m[1], 10) : 1;
    });
    copyNumber = Math.max(...numbers) + 1;
  }

  const newName = copyNumber === 1 ? `${baseName} (copia)` : `${baseName} (copia ${copyNumber})`;

  // Compute position: MAX(position) in same section + 1
  const { data: maxRow } = await admin
    .from('products')
    .select('position')
    .eq('store_id', store.id)
    .eq('section_id', original.section_id ?? '')
    .order('position', { ascending: false })
    .limit(1)
    .maybeSingle();

  // If section_id is null, query differently
  let newPosition: number;
  if (original.section_id === null) {
    const { data: maxRowNull } = await admin
      .from('products')
      .select('position')
      .eq('store_id', store.id)
      .is('section_id', null)
      .order('position', { ascending: false })
      .limit(1)
      .maybeSingle();
    newPosition = (maxRowNull?.position ?? -1) + 1;
  } else {
    newPosition = (maxRow?.position ?? -1) + 1;
  }

  const { data: newProduct, error: insertError } = await admin
    .from('products')
    .insert({
      store_id: store.id,
      name: newName,
      description: original.description,
      price_cents: original.price_cents,
      stock: original.stock,
      section_id: original.section_id,
      image_urls: original.image_urls,
      position: newPosition,
      is_active: false,
      currency: original.currency ?? 'ARS',
      min_quantity: original.min_quantity ?? 1,
      qty_step: original.qty_step ?? 1,
      multibuy_buy: original.multibuy_buy,
      multibuy_pay: original.multibuy_pay,
    })
    .select('*')
    .single();

  if (insertError || !newProduct) {
    return { error: 'No se pudo duplicar el producto.' };
  }

  // 3.5 Clone option types, values, variants and join rows atomically.
  // Images are referenced (same URL), not copied in Storage — see D8.
  const { data: originalTypes } = await admin
    .from('product_option_types')
    .select('id, name, position')
    .eq('product_id', productId)
    .order('position', { ascending: true });

  if (originalTypes && originalTypes.length > 0) {
    // Map originalTypeId → newTypeId
    const typeIdMap = new Map<string, string>();

    for (const ot of originalTypes) {
      const { data: newType, error: typeError } = await admin
        .from('product_option_types')
        .insert({ product_id: newProduct.id, name: ot.name, position: ot.position })
        .select('id')
        .single();

      if (typeError || !newType) {
        // Best effort — product was created; return it even if variant clone fails
        console.warn('[duplicateProduct] failed to clone option type:', typeError);
        revalidatePath('/dashboard', 'layout');
        return { ok: true, product: newProduct };
      }

      typeIdMap.set(ot.id, newType.id);
    }

    // Fetch values for all original types
    const { data: originalValues } = await admin
      .from('product_option_values')
      .select('id, option_type_id, value, position')
      .in('option_type_id', originalTypes.map((t) => t.id))
      .order('position', { ascending: true });

    // Map originalValueId → newValueId
    const valueIdMap = new Map<string, string>();

    for (const ov of originalValues ?? []) {
      const newTypeId = typeIdMap.get(ov.option_type_id);
      if (!newTypeId) continue;

      const { data: newValue, error: valueError } = await admin
        .from('product_option_values')
        .insert({ option_type_id: newTypeId, value: ov.value, position: ov.position })
        .select('id')
        .single();

      if (valueError || !newValue) {
        console.warn('[duplicateProduct] failed to clone option value:', valueError);
        continue;
      }

      valueIdMap.set(ov.id, newValue.id);
    }

    // Fetch original variants with their option value joins (exclude soft-deleted)
    const { data: originalVariants } = await admin
      .from('product_variants')
      .select('id, stock, price_override, image_url, position, product_variant_option_values(option_value_id)')
      .eq('product_id', productId)
      .is('deleted_at', null)
      .order('position', { ascending: true });

    for (const ov of originalVariants ?? []) {
      const { data: newVariant, error: variantError } = await admin
        .from('product_variants')
        .insert({
          product_id: newProduct.id,
          stock: ov.stock,
          price_override: ov.price_override,
          image_url: ov.image_url, // same URL — no physical copy per D8
          position: ov.position,
        })
        .select('id')
        .single();

      if (variantError || !newVariant) {
        console.warn('[duplicateProduct] failed to clone variant:', variantError);
        continue;
      }

      // Clone join rows, mapping old value ids to new value ids
      const joinRows = (ov.product_variant_option_values ?? [])
        .map((j: { option_value_id: string }) => {
          const newValueId = valueIdMap.get(j.option_value_id);
          if (!newValueId) return null;
          return { variant_id: newVariant.id, option_value_id: newValueId };
        })
        .filter((r): r is { variant_id: string; option_value_id: string } => r !== null);

      if (joinRows.length > 0) {
        await admin.from('product_variant_option_values').insert(joinRows);
      }
    }
  }

  revalidatePath('/dashboard', 'layout');
  return { ok: true, product: newProduct };
}

// ---------------------------------------------------------------------------
// saveStoreWhatsapp — UPDATE whatsapp_number. Does NOT touch onboarding_step.
// ---------------------------------------------------------------------------

export async function saveStoreWhatsapp(formData: {
  whatsapp_number: string;
}): Promise<SaveResult> {
  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  const parsed = whatsappSchema.safeParse(formData);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const admin = createAdminClient();
  const { error } = await admin
    .from('stores')
    .update({
      whatsapp_number: parsed.data.whatsapp_number,
      updated_at: new Date().toISOString(),
    })
    .eq('id', store.id);

  if (error) return { error: 'No se pudo guardar el número.' };

  revalidatePath('/dashboard', 'layout');
  return { ok: true, storeId: store.id };
}

// ---------------------------------------------------------------------------
// setCheckoutMode — UPDATE stores.checkout_mode (gated by MP connection).
// ---------------------------------------------------------------------------

export async function setCheckoutMode(
  mode: 'whatsapp' | 'mercadopago'
): Promise<{ ok: true } | { error: string }> {
  if (mode !== 'whatsapp' && mode !== 'mercadopago') {
    return { error: 'Modo de checkout inválido.' };
  }

  const { store } = await requireOwnerStore();
  if (!store) return { error: 'No se encontró la tienda.' };

  // Guard: blocked stores cannot change checkout mode
  if (getSubscriptionState(store, new Date()) === 'blocked') {
    return { error: 'Tu suscripción está pausada. Reactivala para cambiar el modo de cobro.' };
  }

  // Gate: the mercadopago mode requires a valid (non-revoked) connection.
  if (mode === 'mercadopago') {
    let status: { connected: boolean; revoked: boolean };
    try {
      status = await getStoreMpConnectionStatus(store.id);
    } catch {
      return { error: 'No se pudo verificar la conexión con Mercado Pago.' };
    }
    if (!status.connected || status.revoked) {
      return { error: 'Conectá tu cuenta de Mercado Pago antes de activar este modo.' };
    }
  }

  const admin = createAdminClient();
  const { error } = await admin
    .from('stores')
    .update({ checkout_mode: mode, updated_at: new Date().toISOString() })
    .eq('id', store.id);

  if (error) return { error: 'No se pudo cambiar el modo de checkout.' };

  revalidatePath('/dashboard', 'layout');
  revalidatePath('/[slug]', 'page');
  return { ok: true };
}
