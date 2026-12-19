// Backend HTTP de `physalis ssh-agent` : l'API de signature de l'instance
// (chantier agent-ssh, phase 3).
//
//   GET  {url}/api/agent/ssh/keys
//   POST {url}/api/agent/ssh/sign  { fingerprint, data, flags }
//
// Le jeton est RELU à chaque requête (`getToken`) : un nouveau `physalis login`
// est pris sans redémarrer l'agent. La liste des clés est gardée quelques
// secondes : `ssh` la demande à chaque connexion, et une clé ajoutée au coffre
// apparaît vite. La connexion HTTP est réutilisée (keep-alive de fetch) :
// ≈ 50 ms par signature.

import { createHash } from "node:crypto";
import type { Backend, Identity } from "./protocol.js";
import { USER_AGENT } from "../version.js";

export type Logger = (line: string) => void;

export function fingerprintOf(blob: Buffer): string {
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

export class HttpBackend implements Backend {
  private cache: { at: number; keys: Identity[] } | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly getToken: () => string | null,
    private readonly log: Logger = () => {},
    private readonly cacheMs = 10_000,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async call(path: string, init?: RequestInit): Promise<Response | null> {
    const token = this.getToken();
    if (!token) {
      this.log("aucune session : lance `physalis login`");
      return null;
    }
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers: { ...(init?.headers ?? {}), authorization: `Bearer ${token}`, "user-agent": USER_AGENT },
      });
      if (res.status === 401) this.log("session expirée ou coupée : relance `physalis login`");
      else if (res.status === 403) this.log(`refusé par l'instance (${path}) : ${await res.clone().text()}`);
      return res;
    } catch (err) {
      this.log(`instance injoignable (${(err as Error).message})`);
      return null;
    }
  }

  async listKeys(): Promise<Identity[]> {
    if (this.cache && Date.now() - this.cache.at < this.cacheMs) return this.cache.keys;
    const res = await this.call("/api/agent/ssh/keys");
    if (!res?.ok) {
      this.cache = null;
      return [];
    }
    const body = (await res.json()) as { keys: { name: string; publicKey: string }[] };
    const keys = body.keys.map((k) => ({ blob: Buffer.from(k.publicKey, "base64"), comment: k.name }));
    this.cache = { at: Date.now(), keys };
    return keys;
  }

  async sign(keyBlob: Buffer, data: Buffer, flags: number): Promise<Buffer | null> {
    const fingerprint = fingerprintOf(keyBlob);
    const res = await this.call("/api/agent/ssh/sign", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fingerprint, data: data.toString("base64"), flags }),
    });
    if (!res?.ok) {
      if (res && res.status !== 401 && res.status !== 403) {
        this.log(`signature refusée pour ${fingerprint} (HTTP ${res.status})`);
      }
      return null;
    }
    const { signature } = (await res.json()) as { signature: string };
    this.log(`signature faite avec ${fingerprint}`);
    return Buffer.from(signature, "base64");
  }
}
