import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

/**
 * File storage on any S3-compatible server (RustFS on the VPS).
 *
 * Mirrors the slice of the Supabase Storage API that wapy uses
 * (`from(bucket).upload/remove/list/getPublicUrl`, returning `{ data, error }`),
 * so callers did not change when Storage left Supabase. Bucket names and object
 * paths are the same as in Supabase; public URLs are
 * `<S3_PUBLIC_URL>/<bucket>/<path>` (path-style, anonymous read).
 */
export type Bucket = 'product-images' | 'store-logos' | 'store-banners';

const DELETE_BATCH = 1000;

type Result<T> = { data: T; error: null } | { data: null; error: Error };

function config() {
  const env = {
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || 'us-east-1',
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    publicUrl: process.env.S3_PUBLIC_URL,
  };
  for (const [name, value] of [
    ['S3_ACCESS_KEY_ID', env.accessKeyId],
    ['S3_SECRET_ACCESS_KEY', env.secretAccessKey],
    ['S3_PUBLIC_URL', env.publicUrl],
  ] as const) {
    if (!value) throw new Error(`Storage is not configured: missing env var ${name}`);
  }
  return env as typeof env & { accessKeyId: string; secretAccessKey: string; publicUrl: string };
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function createS3Storage() {
  const cfg = config();
  const client = new S3Client({
    endpoint: cfg.endpoint || undefined,
    region: cfg.region,
    forcePathStyle: true,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });
  const publicBase = cfg.publicUrl.replace(/\/+$/, '');

  return {
    from(bucket: string) {
      return {
        /** Overwrites an existing object (S3 semantics), so `upsert` is accepted but not needed. */
        async upload(
          path: string,
          body: Buffer | Uint8Array,
          opts: { contentType?: string; upsert?: boolean } = {}
        ): Promise<Result<{ path: string }>> {
          try {
            await client.send(
              new PutObjectCommand({ Bucket: bucket, Key: path, Body: body, ContentType: opts.contentType })
            );
            return { data: { path }, error: null };
          } catch (e) {
            return { data: null, error: toError(e) };
          }
        },

        /** Deletes in batches of 1000 keys, the most S3 accepts per request. */
        async remove(paths: string[]): Promise<Result<{ name: string }[]>> {
          try {
            const failed: string[] = [];
            for (let i = 0; i < paths.length; i += DELETE_BATCH) {
              const batch = paths.slice(i, i + DELETE_BATCH);
              const res = await client.send(
                new DeleteObjectsCommand({
                  Bucket: bucket,
                  Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
                })
              );
              for (const f of res.Errors ?? []) failed.push(`${f.Key}: ${f.Message ?? f.Code}`);
            }
            if (failed.length > 0) return { data: null, error: new Error(`Could not delete ${failed.join(', ')}`) };
            return { data: paths.map((name) => ({ name })), error: null };
          } catch (e) {
            return { data: null, error: toError(e) };
          }
        },

        /** Direct children of a folder (not recursive), like Supabase's `list(folder)`. */
        async list(folder: string): Promise<Result<{ name: string }[]>> {
          const prefix = folder ? `${folder.replace(/\/+$/, '')}/` : '';
          try {
            const names: string[] = [];
            let token: string | undefined;
            do {
              const res = await client.send(
                new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, Delimiter: '/', ContinuationToken: token })
              );
              for (const obj of res.Contents ?? []) {
                if (obj.Key && obj.Key !== prefix) names.push(obj.Key.slice(prefix.length));
              }
              token = res.IsTruncated ? res.NextContinuationToken : undefined;
            } while (token);
            return { data: names.map((name) => ({ name })), error: null };
          } catch (e) {
            return { data: null, error: toError(e) };
          }
        },

        getPublicUrl(path: string): { data: { publicUrl: string } } {
          return { data: { publicUrl: `${publicBase}/${bucket}/${encodePath(path)}` } };
        },
      };
    },
  };
}

export type S3Storage = ReturnType<typeof createS3Storage>;

/**
 * Object path of a public URL inside `bucket`, or null if the URL is not from
 * that bucket. Works for RustFS URLs and for old Supabase URLs
 * (`.../storage/v1/object/public/<bucket>/<path>`).
 */
export function pathFromPublicUrl(url: string, bucket: Bucket): string | null {
  try {
    const match = new URL(url).pathname.match(new RegExp(`/${bucket}/(.+)$`));
    if (!match) return null;
    const path = decodeURIComponent(match[1]);
    return path.split('/').includes('..') ? null : path;
  } catch {
    return null;
  }
}
