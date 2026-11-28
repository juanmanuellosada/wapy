import { beforeEach, describe, expect, it, vi } from 'vitest';

const remove = vi.fn();
const getAuthUser = vi.fn();
let ownedStore: { id: string } | null = null;

vi.mock('@/lib/supabase/server', () => {
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({ data: ownedStore }),
  };
  return {
    getAuthUser: () => getAuthUser(),
    createServerClient: async () => ({ from: () => query }),
    createAdminClient: () => ({ storage: { from: () => ({ remove }) } }),
  };
});
vi.mock('@/lib/images/optimize', () => ({ optimizeImage: vi.fn() }));

import { deleteStoreLogoAction } from './upload-actions';

const LOGO = 'https://files.example.com/store-logos/store-1/logo.webp?t=123';

beforeEach(() => {
  remove.mockReset().mockResolvedValue({ data: [], error: null });
  getAuthUser.mockReset().mockResolvedValue({ id: 'user-1' });
  ownedStore = { id: 'store-1' };
});

describe('deleteStoreLogoAction', () => {
  it('deletes the logo file of a store the user owns', async () => {
    expect(await deleteStoreLogoAction('store-1', LOGO)).toEqual({ ok: true });
    expect(remove).toHaveBeenCalledWith(['store-1/logo.webp']);
  });

  it('rejects signed-out users without touching storage', async () => {
    getAuthUser.mockResolvedValue(null);
    expect(await deleteStoreLogoAction('store-1', LOGO)).toEqual({ ok: false, error: 'unauthorized' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('rejects stores the user does not own', async () => {
    ownedStore = null;
    expect(await deleteStoreLogoAction('store-1', LOGO)).toEqual({ ok: false, error: 'not_owner' });
    expect(remove).not.toHaveBeenCalled();
  });

  it("never deletes a file outside the store's own folder", async () => {
    const other = 'https://files.example.com/store-logos/store-2/logo.webp';
    expect(await deleteStoreLogoAction('store-1', other)).toEqual({ ok: false, error: 'invalid_url' });
    expect(remove).not.toHaveBeenCalled();
  });
});
