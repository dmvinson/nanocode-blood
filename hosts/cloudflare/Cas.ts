// Content-Addressed Storage (CAS) over Cloudflare R2 or in-memory Map.
// Key layout: [prefix/]cas/<sha256-hex>
// Zero cloudflare:workers imports; erasable TS syntax (Node 24 native compatible).

import type { BlobPutResult, BlobStore } from "../ts/Contracts.ts";

const enc = new TextEncoder();

export interface R2HttpMetadataLike {
  contentType?: string;
}

export interface R2ObjectLike {
  key: string;
  size: number;
  httpMetadata?: R2HttpMetadataLike;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob | null,
    options?: { httpMetadata?: R2HttpMetadataLike; customMetadata?: Record<string, string> },
  ): Promise<R2ObjectLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
}

export interface CasOptions {
  prefix?: string;
}

function normalizePrefix(prefix?: string): string {
  if (!prefix) return "";
  const trimmed = prefix.replace(/^\/+|\/+$/g, "");
  return trimmed ? `${trimmed}/` : "";
}

export function normalizeDigest(digest: string): string {
  const cleaned = digest.trim().toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(cleaned)) {
    throw new Error(`invalid SHA-256 digest: "${digest}"`);
  }
  return cleaned;
}

function toUint8Array(data: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof data === "string") return enc.encode(data);
  if (data instanceof Uint8Array) return data.slice();
  return new Uint8Array(data).slice();
}

export async function sha256Hex(data: Uint8Array | ArrayBuffer | string): Promise<string> {
  const bytes = toUint8Array(data);
  const hashBuf = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  const arr = new Uint8Array(hashBuf);
  let hex = "";
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Cloudflare R2-backed content-addressed BlobStore storing immutable blobs at
 * [prefix/]cas/<sha256-hex>.
 */
export function r2Cas(bucket: R2BucketLike, options: CasOptions = {}): BlobStore {
  const pfx = normalizePrefix(options.prefix);
  const keyFor = (digest: string): string => `${pfx}cas/${normalizeDigest(digest)}`;

  return {
    keyFor,

    async put(data: Uint8Array | ArrayBuffer | string, contentType?: string): Promise<BlobPutResult> {
      const bytes = toUint8Array(data);
      const digest = await sha256Hex(bytes);
      const key = `${pfx}cas/${digest}`;
      const existing = await bucket.head(key);
      if (existing) {
        return { digest, key, size: bytes.byteLength, existed: true };
      }
      await bucket.put(
        key,
        bytes,
        contentType ? { httpMetadata: { contentType } } : undefined,
      );
      return { digest, key, size: bytes.byteLength, existed: false };
    },

    async get(digest: string): Promise<Uint8Array | null> {
      const key = keyFor(digest);
      const obj = await bucket.get(key);
      if (!obj) return null;
      return new Uint8Array(await obj.arrayBuffer());
    },

    async head(digest: string): Promise<{ size: number; contentType?: string } | null> {
      const key = keyFor(digest);
      const obj = await bucket.head(key);
      if (!obj) return null;
      return {
        size: obj.size,
        contentType: obj.httpMetadata?.contentType,
      };
    },

    async delete(digest: string): Promise<boolean> {
      const key = keyFor(digest);
      const existing = await bucket.head(key);
      if (!existing) return false;
      await bucket.delete(key);
      return true;
    },
  };
}

export interface MemoryCasStore extends BlobStore {
  size(): number;
  clear(): void;
  keys(): string[];
}

/**
 * In-memory content-addressed BlobStore for tests and standalone hosts.
 */
export function memoryCas(options: CasOptions = {}): MemoryCasStore {
  const pfx = normalizePrefix(options.prefix);
  const store = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  const keyFor = (digest: string): string => `${pfx}cas/${normalizeDigest(digest)}`;

  return {
    keyFor,

    async put(data: Uint8Array | ArrayBuffer | string, contentType?: string): Promise<BlobPutResult> {
      const bytes = toUint8Array(data);
      const digest = await sha256Hex(bytes);
      const key = `${pfx}cas/${digest}`;
      const existed = store.has(key);
      if (!existed) {
        store.set(key, { bytes: bytes.slice(), contentType });
      }
      return { digest, key, size: bytes.byteLength, existed };
    },

    async get(digest: string): Promise<Uint8Array | null> {
      const entry = store.get(keyFor(digest));
      return entry ? entry.bytes.slice() : null;
    },

    async head(digest: string): Promise<{ size: number; contentType?: string } | null> {
      const entry = store.get(keyFor(digest));
      if (!entry) return null;
      return { size: entry.bytes.byteLength, contentType: entry.contentType };
    },

    async delete(digest: string): Promise<boolean> {
      return store.delete(keyFor(digest));
    },

    size(): number {
      return store.size;
    },

    clear(): void {
      store.clear();
    },

    keys(): string[] {
      return Array.from(store.keys());
    },
  };
}
