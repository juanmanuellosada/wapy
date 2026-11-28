import { beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.fn();
vi.mock('@aws-sdk/client-s3', () => {
  class Command {
    constructor(public input: Record<string, unknown>) {}
  }
  return {
    S3Client: class {
      send = send;
    },
    PutObjectCommand: class extends Command {},
    DeleteObjectsCommand: class extends Command {},
    ListObjectsV2Command: class extends Command {},
  };
});

import { createS3Storage, pathFromPublicUrl } from './s3';

beforeEach(() => {
  send.mockReset();
  process.env.S3_ENDPOINT = 'http://wapy-s3:9000';
  process.env.S3_REGION = 'us-east-1';
  process.env.S3_ACCESS_KEY_ID = 'key';
  process.env.S3_SECRET_ACCESS_KEY = 'secret';
  process.env.S3_PUBLIC_URL = 'https://files.example.com/';
});

describe('createS3Storage', () => {
  it('builds public URLs as <S3_PUBLIC_URL>/<bucket>/<path>', () => {
    const { data } = createS3Storage().from('product-images').getPublicUrl('store-1/a b.webp');
    expect(data.publicUrl).toBe('https://files.example.com/product-images/store-1/a%20b.webp');
  });

  it('uploads into the bucket named like the Supabase bucket', async () => {
    send.mockResolvedValueOnce({});
    const body = Buffer.from('img');
    const result = await createS3Storage()
      .from('store-logos')
      .upload('store-1/logo.webp', body, { upsert: true, contentType: 'image/webp' });

    expect(result).toEqual({ data: { path: 'store-1/logo.webp' }, error: null });
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'store-logos',
      Key: 'store-1/logo.webp',
      Body: body,
      ContentType: 'image/webp',
    });
  });

  it('returns the error instead of throwing when the upload fails', async () => {
    send.mockRejectedValueOnce(new Error('boom'));
    const { data, error } = await createS3Storage().from('store-banners').upload('s/banner.webp', Buffer.from('x'));
    expect(data).toBeNull();
    expect(error?.message).toBe('boom');
  });

  it('lists only the direct children of a folder, by name', async () => {
    send.mockResolvedValueOnce({ Contents: [{ Key: 'store-1/a.webp' }, { Key: 'store-1/b.webp' }] });
    const { data, error } = await createS3Storage().from('product-images').list('store-1');

    expect(error).toBeNull();
    expect(data).toEqual([{ name: 'a.webp' }, { name: 'b.webp' }]);
    expect(send.mock.calls[0][0].input).toMatchObject({ Bucket: 'product-images', Prefix: 'store-1/', Delimiter: '/' });
  });

  it('removes several paths in one request', async () => {
    send.mockResolvedValueOnce({ Errors: [] });
    const { error } = await createS3Storage().from('product-images').remove(['s/a.webp', 's/b.webp']);

    expect(error).toBeNull();
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'product-images',
      Delete: { Objects: [{ Key: 's/a.webp' }, { Key: 's/b.webp' }], Quiet: true },
    });
  });

  it('splits removals into batches of 1000 keys (S3 limit)', async () => {
    send.mockResolvedValue({ Errors: [] });
    const paths = Array.from({ length: 2001 }, (_, i) => `s/${i}.webp`);
    const { data, error } = await createS3Storage().from('product-images').remove(paths);

    expect(error).toBeNull();
    expect(data).toHaveLength(2001);
    expect(send.mock.calls.map((c) => c[0].input.Delete.Objects.length)).toEqual([1000, 1000, 1]);
  });

  it('reports per-object delete failures as an error', async () => {
    send.mockResolvedValueOnce({ Errors: [{ Key: 's/a.webp', Message: 'denied' }] });
    const { error } = await createS3Storage().from('product-images').remove(['s/a.webp']);
    expect(error?.message).toContain('denied');
  });

  it('fails clearly when S3 is not configured', () => {
    delete process.env.S3_PUBLIC_URL;
    expect(() => createS3Storage()).toThrow('S3_PUBLIC_URL');
  });
});

describe('pathFromPublicUrl', () => {
  it('extracts the object path of a bucket, ignoring the query string', () => {
    expect(pathFromPublicUrl('https://files.example.com/store-logos/s1/logo.webp?t=1', 'store-logos')).toBe('s1/logo.webp');
  });

  it('also understands old Supabase public URLs', () => {
    const url = 'https://x.supabase.co/storage/v1/object/public/store-logos/s1/logo.png';
    expect(pathFromPublicUrl(url, 'store-logos')).toBe('s1/logo.png');
  });

  it('rejects other buckets, traversal and garbage', () => {
    expect(pathFromPublicUrl('https://files.example.com/product-images/s1/a.webp', 'store-logos')).toBeNull();
    expect(pathFromPublicUrl('https://files.example.com/store-logos/s1%2F..%2Fs2/logo.webp', 'store-logos')).toBeNull();
    expect(pathFromPublicUrl('not a url', 'store-logos')).toBeNull();
  });
});
