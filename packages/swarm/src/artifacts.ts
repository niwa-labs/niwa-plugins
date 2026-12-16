import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { ActionDbTransaction, ArtifactStore } from "@niwa-labs/niwa/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/niwa/plugin";
import { ARTIFACT_READ_MAX_BYTES, SwarmDeniedError, SwarmDomainError } from "./contracts.ts";
import { swarmArtifactsTable } from "./db.ts";

export type SwarmTx = ActionDbTransaction | PluginDbTransaction;

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function makeSwarmId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

export interface SwarmArtifactStore {
  putBytes(bytes: Uint8Array, mime: string): Promise<{ storeKey: string; digest: string; bytes: number }>;
  getBytes(storeKey: string): Promise<Uint8Array | null>;
}

/**
 * Wraps the host ArtifactStore (or an in-memory CAS map for isolated tests) with strict content digests.
 */
export function createSwarmArtifactBacking(hostArtifacts?: ArtifactStore): SwarmArtifactStore {
  const memory = new Map<string, Uint8Array>();
  return {
    async putBytes(bytes: Uint8Array, mime: string) {
      const digest = sha256Hex(bytes);
      if (hostArtifacts !== undefined) {
        const ref = hostArtifacts.put(bytes, mime);
        const storeKey = JSON.stringify({ digest: ref.digest, size: ref.size, type: ref.type });
        memory.set(storeKey, bytes);
        return { storeKey, digest, bytes: bytes.byteLength };
      }
      const storeKey = `mem:${digest}`;
      memory.set(storeKey, bytes);
      return { storeKey, digest, bytes: bytes.byteLength };
    },
    async getBytes(storeKey: string) {
      const cached = memory.get(storeKey);
      if (cached !== undefined) return cached;
      if (hostArtifacts !== undefined && storeKey.startsWith("{")) {
        try {
          const parsed = JSON.parse(storeKey) as { digest: string; size: number; type: string };
          return hostArtifacts.read(parsed);
        } catch {
          return null;
        }
      }
      return null;
    },
  };
}

/** Synchronous in-memory + DB artifact registration for inside SQLite transactions (e.g. posts/plans). */
export class SwarmArtifactRegistry {
  private readonly bytesByKey = new Map<string, Uint8Array>();
  private readonly hostArtifacts?: ArtifactStore;

  constructor(hostArtifacts?: ArtifactStore) {
    this.hostArtifacts = hostArtifacts;
  }

  /** Store UTF-8 text synchronously inside a DB transaction; also asynchronously mirrors to host artifacts. */
  storeTextInTx(
    tx: SwarmTx,
    params: {
      mission: string | null;
      owner: string;
      rootId: string;
      purpose: "goal" | "post" | "patch" | "evidence" | "capture" | "summary" | "handoff";
      text: string;
      mime?: string;
      now: number;
    },
  ): { ref: string; digest: string; bytes: number } {
    const encoded = new TextEncoder().encode(params.text);
    const digest = sha256Hex(encoded);
    const mime = params.mime ?? "text/plain; charset=utf-8";
    const storeKey = `sha256:${digest}`;
    const ref = `art_${digest.slice(0, 16)}_${randomBytes(4).toString("hex")}`;
    this.bytesByKey.set(storeKey, encoded);

    tx.insert(swarmArtifactsTable)
      .values({
        ref,
        m: params.mission,
        owner: params.owner,
        rootId: params.rootId,
        storeKey,
        digest,
        bytes: encoded.byteLength,
        mime,
        purpose: params.purpose,
        pins: 1,
        created: params.now,
        expires: null,
      })
      .run();

    if (this.hostArtifacts !== undefined) {
      try {
        this.hostArtifacts.put(encoded, mime);
      } catch {
        // Ignore if host artifact dir not yet initialized in pure DB tests
      }
    }

    return { ref, digest, bytes: encoded.byteLength };
  }

  /** Register binary bytes (e.g. imported app file or verified image capture) with strict digest & image checks. */
  async importBytes(
    db: PluginDb,
    params: {
      mission: string | null;
      owner: string;
      rootId: string;
      purpose: "goal" | "post" | "patch" | "evidence" | "capture" | "summary" | "handoff";
      bytes: Uint8Array;
      expectedDigest: string;
      mime: string;
      now: number;
    },
  ): Promise<{ ref: string; digest: string; bytes: number }> {
    if (params.bytes.byteLength > MAX_UPLOAD_BYTES) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "artifact-too-large",
        message: `Artifact exceeds maximum size of ${MAX_UPLOAD_BYTES} bytes`,
      });
    }
    const actualDigest = sha256Hex(params.bytes);
    if (actualDigest !== params.expectedDigest) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "digest-mismatch",
        message: "Artifact content digest does not match expectedDigest",
      });
    }
    if (params.purpose === "capture") {
      verifyImageSignature(params.bytes, params.mime);
    }

    let storeKey = `sha256:${actualDigest}`;
    if (this.hostArtifacts !== undefined) {
      const hostRef = await this.hostArtifacts.put(params.bytes, params.mime);
      storeKey = JSON.stringify({ digest: hostRef.digest, size: hostRef.size, type: hostRef.type });
    }
    this.bytesByKey.set(storeKey, params.bytes);

    const ref = `art_${actualDigest.slice(0, 16)}_${randomBytes(4).toString("hex")}`;
    db.transaction((tx) => {
      tx.insert(swarmArtifactsTable)
        .values({
          ref,
          m: params.mission,
          owner: params.owner,
          rootId: params.rootId,
          storeKey,
          digest: actualDigest,
          bytes: params.bytes.byteLength,
          mime: params.mime,
          purpose: params.purpose,
          pins: 1,
          created: params.now,
          expires: null,
        })
        .run();
    });
    return { ref, digest: actualDigest, bytes: params.bytes.byteLength };
  }

  /** Register metadata-only imported ref when host app-file bridge already validated content. */
  registerExternalImportInTx(
    tx: SwarmTx,
    params: {
      mission: string | null;
      owner: string;
      rootId: string;
      appFileId: string;
      digest: string;
      bytes: number;
      mime: string;
      purpose: "goal" | "post" | "patch" | "evidence" | "capture" | "summary" | "handoff";
      rawBytes?: Uint8Array;
      now: number;
    },
  ): { ref: string; digest: string; bytes: number } {
    if (params.bytes > MAX_UPLOAD_BYTES) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "artifact-too-large",
        message: "Artifact exceeds 25 MiB upload limit",
      });
    }
    if (params.purpose === "capture") {
      if (!ALLOWED_IMAGE_MIMES.has(params.mime)) {
        throw new SwarmDomainError({
          status: "invalid",
          code: "unsupported-image-mime",
          message: "Only PNG, JPEG, and WebP images are permitted (SVG forbidden)",
        });
      }
      if (params.rawBytes !== undefined) {
        verifyImageSignature(params.rawBytes, params.mime);
      }
    }
    const storeKey = `appfile:${params.appFileId}:${params.digest}`;
    if (params.rawBytes !== undefined) {
      const computed = sha256Hex(params.rawBytes);
      if (computed !== params.digest) {
        throw new SwarmDomainError({
          status: "invalid",
          code: "digest-mismatch",
          message: "Imported artifact bytes do not match declared digest",
        });
      }
      this.bytesByKey.set(storeKey, params.rawBytes);
    }
    const ref = `art_${params.digest.slice(0, 16)}_${randomBytes(4).toString("hex")}`;
    tx.insert(swarmArtifactsTable)
      .values({
        ref,
        m: params.mission,
        owner: params.owner,
        rootId: params.rootId,
        storeKey,
        digest: params.digest,
        bytes: params.bytes,
        mime: params.mime,
        purpose: params.purpose,
        pins: 1,
        created: params.now,
        expires: null,
      })
      .run();
    return { ref, digest: params.digest, bytes: params.bytes };
  }

  /** Recheck artifact scope at dereference, including after fork (Section 3.8). */
  getScopedArtifact(
    db: PluginDb | SwarmTx,
    ref: string,
    expected: { mission?: string | null; owner?: string; rootId?: string },
  ) {
    const client = "client" in db ? db.client : db;
    const row = client
      .select()
      .from(swarmArtifactsTable)
      .where(eq(swarmArtifactsTable.ref, ref))
      .get();
    if (row === undefined) {
      throw new SwarmDeniedError("artifact-not-found", "Access denied");
    }
    if (expected.mission !== undefined && expected.mission !== null) {
      if (row.m !== null && row.m !== expected.mission) {
        throw new SwarmDeniedError("artifact-cross-mission", "Access denied");
      }
    }
    if (expected.rootId !== undefined && row.rootId !== expected.rootId) {
      throw new SwarmDeniedError("artifact-root-mismatch", "Access denied");
    }
    if (expected.owner !== undefined && row.m === null && row.owner !== expected.owner) {
      throw new SwarmDeniedError("artifact-owner-mismatch", "Access denied");
    }
    return row;
  }

  /** Attach a prelaunch artifact to a newly created mission verifying same owner and rootId. */
  attachPrelaunchArtifactInTx(
    tx: SwarmTx,
    ref: string,
    mission: string,
    owner: string,
    rootId: string,
  ): void {
    const row = this.getScopedArtifact(tx, ref, { owner, rootId });
    if (row.m !== null && row.m !== mission) {
      throw new SwarmDeniedError("artifact-already-bound", "Access denied");
    }
    if (row.m === null) {
      tx.update(swarmArtifactsTable)
        .set({ m: mission })
        .where(eq(swarmArtifactsTable.ref, ref))
        .run();
    }
  }

  async readTextChunk(
    db: PluginDb,
    params: {
      ref: string;
      mission?: string | null;
      owner?: string;
      rootId?: string;
      offset?: number;
      maxBytes?: number;
    },
  ): Promise<{ text: string; nextOffset?: number; digest: string }> {
    const row = this.getScopedArtifact(db, params.ref, {
      mission: params.mission,
      owner: params.owner,
      rootId: params.rootId,
    });
    const raw = await this.loadBytes(row.storeKey);
    if (raw === null) {
      throw new SwarmDomainError({
        status: "unavailable",
        code: "artifact-unavailable",
        message: "Artifact payload is unavailable or purged",
      });
    }
    const offset = Math.max(0, params.offset ?? 0);
    const maxBytes = Math.min(ARTIFACT_READ_MAX_BYTES, Math.max(1, params.maxBytes ?? ARTIFACT_READ_MAX_BYTES));
    if (offset >= raw.byteLength) {
      return { text: "", digest: row.digest };
    }
    let end = Math.min(raw.byteLength, offset + maxBytes);
    // Align end to a valid UTF-8 codepoint boundary (avoid splitting a multi-byte sequence).
    if (end < raw.byteLength) {
      while (end > offset && (raw[end]! & 0xc0) === 0x80) {
        end -= 1;
      }
      if (end === offset) {
        // Fallback if malformed UTF-8 exceeds maxBytes
        end = Math.min(raw.byteLength, offset + maxBytes);
      }
    }
    const slice = raw.subarray(offset, end);
    const text = new TextDecoder("utf-8", { fatal: false }).decode(slice);
    return {
      text,
      ...(end < raw.byteLength ? { nextOffset: end } : {}),
      digest: row.digest,
    };
  }

  readTextSync(storeKey: string): string | null {
    const raw = this.bytesByKey.get(storeKey);
    if (raw === undefined) return null;
    return new TextDecoder("utf-8", { fatal: false }).decode(raw);
  }

  private async loadBytes(storeKey: string): Promise<Uint8Array | null> {
    const cached = this.bytesByKey.get(storeKey);
    if (cached !== undefined) return cached;
    if (this.hostArtifacts !== undefined && storeKey.startsWith("{")) {
      try {
        const parsed = JSON.parse(storeKey) as { digest: string; size: number; type: string };
        return this.hostArtifacts.read(parsed);
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Verify image magic bytes (PNG/JPEG/WebP only; strictly rejects active SVG or spoofed headers). */
export function verifyImageSignature(bytes: Uint8Array, mime: string): void {
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "unsupported-image-mime",
      message: `Unsupported image mime "${mime}". Allowed: image/png, image/jpeg, image/webp`,
    });
  }
  if (bytes.byteLength < 12) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "invalid-image-signature",
      message: "Image payload is truncated or invalid",
    });
  }
  if (mime === "image/png") {
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < pngSig.length; i += 1) {
      if (bytes[i] !== pngSig[i]) {
        throw new SwarmDomainError({
          status: "invalid",
          code: "invalid-image-signature",
          message: "PNG magic signature mismatch",
        });
      }
    }
    return;
  }
  if (mime === "image/jpeg") {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "invalid-image-signature",
        message: "JPEG magic signature mismatch",
      });
    }
    return;
  }
  if (mime === "image/webp") {
    // RIFF....WEBP
    if (
      bytes[0] !== 0x52 ||
      bytes[1] !== 0x49 ||
      bytes[2] !== 0x46 ||
      bytes[3] !== 0x46 ||
      bytes[8] !== 0x57 ||
      bytes[9] !== 0x45 ||
      bytes[10] !== 0x42 ||
      bytes[11] !== 0x50
    ) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "invalid-image-signature",
        message: "WebP magic signature mismatch",
      });
    }
  }
}
