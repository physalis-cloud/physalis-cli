// Protocole d'agent SSH (draft-miller-ssh-agent) — sous-ensemble v1 de
// `physalis ssh-agent` (chantier agent-ssh, phase 4).
//
// Chaque message : uint32 longueur · byte type · contenu. On répond à :
//   11 REQUEST_IDENTITIES → 12 IDENTITIES_ANSWER  (clés publiques du coffre)
//   13 SIGN_REQUEST       → 14 SIGN_RESPONSE      (signé PAR LE SERVEUR)
//   22 LOCK / 23 UNLOCK   → 6 SUCCESS / 5 FAILURE (verrou local)
// et 5 FAILURE à tout le reste — en particulier ADD_IDENTITY : on n'ajoute
// jamais de clé par l'agent, elles vivent dans le coffre.

import { createHash, timingSafeEqual } from "node:crypto";

export const MSG = {
  FAILURE: 5,
  SUCCESS: 6,
  REQUEST_IDENTITIES: 11,
  IDENTITIES_ANSWER: 12,
  SIGN_REQUEST: 13,
  SIGN_RESPONSE: 14,
  LOCK: 22,
  UNLOCK: 23,
} as const;

/** Plafond d'un message entrant : une demande de signature fait < 2 Ko. */
export const MAX_MESSAGE = 256 * 1024;

export type Identity = { blob: Buffer; comment: string };

/** Ce que l'agent délègue à Physalis (phase 3). */
export interface Backend {
  listKeys(): Promise<Identity[]>;
  /** Blob de signature SSH, ou null si refusé (session coupée, clé inconnue…). */
  sign(keyBlob: Buffer, data: Buffer, flags: number): Promise<Buffer | null>;
}

export function sshString(buf: Buffer | string): Buffer {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

export function frame(type: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(body.length + 1);
  head[4] = type;
  return Buffer.concat([head, body]);
}

export class Reader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}
  string(): Buffer {
    if (this.pos + 4 > this.buf.length) throw new Error("message tronqué");
    const len = this.buf.readUInt32BE(this.pos);
    if (this.pos + 4 + len > this.buf.length) throw new Error("message tronqué");
    const v = this.buf.subarray(this.pos + 4, this.pos + 4 + len);
    this.pos += 4 + len;
    return v;
  }
  uint32(): number {
    if (this.pos + 4 > this.buf.length) return 0;
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
}

/**
 * Découpe un flux d'octets en messages complets. Lève si un message annonce
 * une taille absurde (la connexion est alors fermée).
 */
export class FrameReader {
  private pending = Buffer.alloc(0);
  push(chunk: Buffer): { type: number; body: Buffer }[] {
    this.pending = Buffer.concat([this.pending, chunk]);
    const out: { type: number; body: Buffer }[] = [];
    while (this.pending.length >= 4) {
      const len = this.pending.readUInt32BE(0);
      if (len === 0 || len > MAX_MESSAGE) throw new Error("message hors limites");
      if (this.pending.length < 4 + len) break;
      out.push({ type: this.pending[4]!, body: this.pending.subarray(5, 4 + len) });
      this.pending = this.pending.subarray(4 + len);
    }
    return out;
  }
}

/** Verrou `ssh-add -x` / `-X` : tant qu'il est posé, aucune clé n'est visible ni utilisable. */
export class AgentLock {
  private hash: Buffer | null = null;
  get locked(): boolean {
    return this.hash !== null;
  }
  lock(passphrase: Buffer): boolean {
    if (this.hash) return false;
    this.hash = createHash("sha256").update(passphrase).digest();
    return true;
  }
  unlock(passphrase: Buffer): boolean {
    if (!this.hash) return false;
    const candidate = createHash("sha256").update(passphrase).digest();
    if (!timingSafeEqual(candidate, this.hash)) return false;
    this.hash = null;
    return true;
  }
}

/** Traite UN message ; rend la réponse complète (encadrée). Ne lève jamais. */
export async function handleMessage(
  type: number,
  body: Buffer,
  backend: Backend,
  lock: AgentLock,
): Promise<Buffer> {
  try {
    switch (type) {
      case MSG.REQUEST_IDENTITIES: {
        const keys = lock.locked ? [] : await backend.listKeys();
        const count = Buffer.alloc(4);
        count.writeUInt32BE(keys.length);
        return frame(
          MSG.IDENTITIES_ANSWER,
          Buffer.concat([count, ...keys.flatMap((k) => [sshString(k.blob), sshString(k.comment)])]),
        );
      }
      case MSG.SIGN_REQUEST: {
        if (lock.locked) return frame(MSG.FAILURE);
        const r = new Reader(body);
        const keyBlob = r.string();
        const data = r.string();
        const flags = r.uint32();
        const signature = await backend.sign(keyBlob, data, flags);
        return signature ? frame(MSG.SIGN_RESPONSE, sshString(signature)) : frame(MSG.FAILURE);
      }
      case MSG.LOCK:
        return frame(lock.lock(new Reader(body).string()) ? MSG.SUCCESS : MSG.FAILURE);
      case MSG.UNLOCK:
        return frame(lock.unlock(new Reader(body).string()) ? MSG.SUCCESS : MSG.FAILURE);
      default:
        return frame(MSG.FAILURE);
    }
  } catch {
    return frame(MSG.FAILURE);
  }
}
