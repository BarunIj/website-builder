import {
  createPublicKey,
  createPrivateKey,
  generateKeyPairSync,
  sign,
  verify,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type {
  FeatureStateRow,
  ProdDb,
} from "../../src/server/prod/db_repositories";
import { sha256Checksum } from "../../src/server/prod/runtime_primitives";

type Bound = Pick<
  FeatureStateRow,
  "id" | "tenantId" | "idempotencyKey" | "version" | "status"
>;
type Payload = Record<string, unknown>;
function material(
  { id, tenantId, idempotencyKey, version, status }: Bound,
  payload: Payload,
) {
  return Buffer.from(
    sha256Checksum({ id, tenantId, idempotencyKey, version, status, payload }),
    "hex",
  );
}
export class PreviewPolicy {
  private readonly publicKey: KeyObject;
  private readonly cache = new Map<string, boolean>();
  constructor(
    private readonly key = generateKeyPairSync("ed25519").privateKey,
  ) {
    if (key.asymmetricKeyType !== "ed25519")
      throw new Error("An Ed25519 key is required");
    this.publicKey = createPublicKey(key);
  }
  static load(path: string) {
    try {
      return new PreviewPolicy(createPrivateKey(readFileSync(path)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const key = generateKeyPairSync("ed25519").privateKey;
      writeFileSync(path, key.export({ type: "pkcs8", format: "pem" }), {
        flag: "wx",
        mode: 0o600,
      });
      return new PreviewPolicy(key);
    }
  }
  issue(binding: Bound, details: Payload, previousChecksum?: string) {
    const payload = {
      ...details,
      ...(previousChecksum ? { previousChecksum } : {}),
    };
    delete (payload as Payload).signature;
    const signature = sign(null, material(binding, payload), this.key).toString(
      "base64url",
    );
    return { ...payload, signature };
  }
  verify(row: FeatureStateRow) {
    try {
      const { signature, ...payload } = JSON.parse(row.payloadJson);
      if (
        typeof signature !== "string" ||
        !/^[a-zA-Z0-9_-]{86}$/.test(signature)
      )
        return false;
      const { id, tenantId, idempotencyKey, status, version } = row;
      if (version !== 1 && !payload.previousChecksum) return false;
      if (
        sha256Checksum({
          id,
          tenantId,
          idempotencyKey,
          status,
          payload: { ...payload, signature },
          version,
          ...(version > 1
            ? { previousChecksum: payload.previousChecksum }
            : {}),
        }) !== row.auditChecksum
      )
        return false;
      const key = row.auditChecksum;
      if (this.cache.has(key)) return true;
      if (
        !verify(
          null,
          material(row, payload),
          this.publicKey,
          Buffer.from(signature, "base64url"),
        )
      )
        return false;
      if (this.cache.size >= 512) this.cache.clear();
      this.cache.set(key, true);
      return true;
    } catch {
      return false;
    }
  }
  newID() {
    return randomUUID();
  }
}
const byDatabase = new WeakMap<object, PreviewPolicy>();
export function policyFor(db: ProdDb) {
  let policy = byDatabase.get(db);
  if (!policy) {
    policy = db.$client.memory
      ? new PreviewPolicy()
      : PreviewPolicy.load(db.$client.name + ".preview.pem");
    byDatabase.set(db, policy);
  }
  return policy;
}
