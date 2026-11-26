import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
} from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const BLOB_HASH_RE = /^[0-9a-f]{64}$/;

export function blobPath(home: string, hash: string): string {
  if (!BLOB_HASH_RE.test(hash)) {
    throw new Error(`非法 blob 哈希: ${hash}`);
  }
  return path.join(home, 'blobs', hash.slice(0, 2), hash);
}

export function tempBlobPath(home: string): string {
  return path.join(home, 'blobs', 'tmp', `${process.pid}-${randomUUID()}.tmp`);
}

export interface BlobInstallResult {
  hash: string;
  size: number;
}

/**
 * Copy a regular user file into the content-addressed store.
 * The caller must hold the repository exclusive SQLite transaction.
 */
export async function installBlobFromFile(home: string, source: string): Promise<BlobInstallResult> {
  const st = statSync(source);
  if (!st.isFile()) {
    throw new Error(`不是普通文件: ${source}`);
  }

  const tmp = tempBlobPath(home);
  await mkdir(path.dirname(tmp), { recursive: true });
  const hash = createHash('sha256');
  let size = 0;

  await pipeline(
    createReadStream(source),
    async function* digestStream(readable: AsyncIterable<Buffer | string>) {
      for await (const chunk of readable) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        hash.update(buf);
        yield buf;
      }
    },
    createWriteStream(tmp, { mode: 0o440 }),
  );

  const digest = hash.digest('hex');
  const final = blobPath(home, digest);
  mkdirSync(path.dirname(final), { recursive: true });
  await rename(tmp, final);
  return { hash: digest, size };
}

export async function installBlobBuffer(home: string, data: Buffer | string): Promise<BlobInstallResult> {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const hash = createHash('sha256').update(buf).digest('hex');
  const final = blobPath(home, hash);
  if (!existsSync(final)) {
    const tmp = tempBlobPath(home);
    await mkdir(path.dirname(tmp), { recursive: true });
    await mkdir(path.dirname(final), { recursive: true });
    await writeFile(tmp, buf, { mode: 0o440 });
    await rename(tmp, final);
  }
  return { hash, size: buf.length };
}

export type BlobVerification =
  | { ok: true; hash: string; size: number; physicalPath: string }
  | {
      ok: false;
      hash: string;
      physicalPath: string;
      reason: 'missing' | 'not-regular' | 'hash-mismatch' | 'read-error';
      actualHash?: string;
      size?: number;
    };

export async function verifyBlob(home: string, expectedHash: string): Promise<BlobVerification> {
  const physicalPath = blobPath(home, expectedHash);
  let st;
  try {
    st = statSync(physicalPath);
  } catch {
    return { ok: false, hash: expectedHash, physicalPath, reason: 'missing' };
  }
  if (!st.isFile()) {
    return { ok: false, hash: expectedHash, physicalPath, reason: 'not-regular' };
  }

  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(physicalPath)) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      hash.update(buf);
    }
  } catch {
    return { ok: false, hash: expectedHash, physicalPath, reason: 'read-error', size };
  }
  const actualHash = hash.digest('hex');
  if (actualHash !== expectedHash) {
    return { ok: false, hash: expectedHash, physicalPath, reason: 'hash-mismatch', actualHash, size };
  }
  return { ok: true, hash: expectedHash, size, physicalPath };
}

export async function removeTempBlobs(home: string): Promise<number> {
  const tmpDir = path.join(home, 'blobs', 'tmp');
  let removed = 0;
  let entries: string[] = [];
  try {
    entries = await (await import('node:fs/promises')).readdir(tmpDir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    await rm(path.join(tmpDir, entry), { force: true, recursive: true });
    removed++;
  }
  return removed;
}
