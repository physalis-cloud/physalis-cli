import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:net";
import {
  AgentLock,
  FrameReader,
  MSG,
  frame,
  handleMessage,
  sshString,
  type Backend,
  type Identity,
} from "./protocol.js";
import { startAgentServer } from "./server.js";
import { HttpBackend, fingerprintOf } from "./backend.js";

const HAS_OPENSSH =
  !spawnSync("ssh-keygen", ["-?"], { stdio: "ignore" }).error &&
  !spawnSync("ssh-add", ["-h"], { stdio: "ignore" }).error;

/** Blob de clé publique SSH depuis une clé Node (ce que l'instance renvoie). */
function blobOf(key: KeyObject): Buffer {
  const jwk = createPublicKey(key).export({ format: "jwk" }) as { kty: string; x?: string; n?: string; e?: string };
  if (jwk.kty === "OKP") return Buffer.concat([sshString("ssh-ed25519"), sshString(Buffer.from(jwk.x!, "base64url"))]);
  const mpint = (b64: string) => {
    let b = Buffer.from(b64, "base64url");
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
    return sshString(b);
  };
  return Buffer.concat([sshString("ssh-rsa"), mpint(jwk.e!), mpint(jwk.n!)]);
}

/** Faux backend : signe avec de vraies clés, comme le fera l'instance. */
function fakeBackend(keys: { key: KeyObject; comment: string }[]): Backend & { signs: number } {
  const b = {
    signs: 0,
    async listKeys(): Promise<Identity[]> {
      return keys.map((k) => ({ blob: blobOf(k.key), comment: k.comment }));
    },
    async sign(keyBlob: Buffer, data: Buffer, flags: number): Promise<Buffer | null> {
      const k = keys.find((x) => blobOf(x.key).equals(keyBlob));
      if (!k) return null;
      b.signs++;
      if (k.key.asymmetricKeyType === "ed25519") {
        return Buffer.concat([sshString("ssh-ed25519"), sshString(sign(null, data, k.key))]);
      }
      if (!(flags & 6)) return null; // ssh-rsa (SHA-1) refusé, comme l'instance
      const [name, hash] = flags & 4 ? ["rsa-sha2-512", "sha512"] : ["rsa-sha2-256", "sha256"];
      return Buffer.concat([sshString(name), sshString(sign(hash, data, k.key))]);
    },
  };
  return b;
}

let dir = "";
let server: Server | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "physalis-agent-"));
});
afterEach(() => {
  server?.close();
  server = null;
});

// ─── Protocole ──────────────────────────────────────────────────────────────

test("FrameReader recompose un message coupé en morceaux, et en lit plusieurs d'un coup", () => {
  const r = new FrameReader();
  const a = frame(MSG.REQUEST_IDENTITIES);
  const b = frame(MSG.LOCK, sshString("x"));
  const all = Buffer.concat([a, b]);
  assert.deepEqual(r.push(all.subarray(0, 3)), []);
  const out = r.push(all.subarray(3));
  assert.deepEqual(out.map((m) => m.type), [MSG.REQUEST_IDENTITIES, MSG.LOCK]);
});

test("FrameReader refuse un message de taille absurde (connexion fermée)", () => {
  const evil = Buffer.alloc(5);
  evil.writeUInt32BE(0x7fffffff);
  assert.throws(() => new FrameReader().push(evil));
});

test("ADD_IDENTITY et les messages inconnus reçoivent FAILURE : on n'ajoute pas de clé par l'agent", async () => {
  const backend = fakeBackend([]);
  for (const type of [17, 18, 19, 25, 27, 99]) {
    const reply = await handleMessage(type, Buffer.alloc(0), backend, new AgentLock());
    assert.equal(reply[4], MSG.FAILURE, `type ${type}`);
  }
});

test("verrou : plus aucune clé visible ni signature tant qu'il est posé", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const backend = fakeBackend([{ key: privateKey, comment: "k" }]);
  const lock = new AgentLock();
  assert.equal((await handleMessage(MSG.LOCK, sshString("phrase"), backend, lock))[4], MSG.SUCCESS);
  const ids = await handleMessage(MSG.REQUEST_IDENTITIES, Buffer.alloc(0), backend, lock);
  assert.equal(ids.readUInt32BE(5), 0, "aucune identité");
  const signReq = Buffer.concat([sshString(blobOf(privateKey)), sshString("data"), Buffer.alloc(4)]);
  assert.equal((await handleMessage(MSG.SIGN_REQUEST, signReq, backend, lock))[4], MSG.FAILURE);
  assert.equal((await handleMessage(MSG.UNLOCK, sshString("mauvaise"), backend, lock))[4], MSG.FAILURE);
  assert.equal((await handleMessage(MSG.UNLOCK, sshString("phrase"), backend, lock))[4], MSG.SUCCESS);
  assert.equal((await handleMessage(MSG.SIGN_REQUEST, signReq, backend, lock))[4], MSG.SIGN_RESPONSE);
});

test("un backend qui lève ne fait pas tomber l'agent : FAILURE", async () => {
  const backend: Backend = {
    listKeys: async () => {
      throw new Error("réseau");
    },
    sign: async () => null,
  };
  const reply = await handleMessage(MSG.REQUEST_IDENTITIES, Buffer.alloc(0), backend, new AgentLock());
  assert.equal(reply[4], MSG.FAILURE);
});

// ─── Socket ─────────────────────────────────────────────────────────────────

test("le socket est créé en 0600", async () => {
  const sock = join(dir, "agent.sock");
  server = await startAgentServer(sock, fakeBackend([]));
  assert.equal(statSync(sock).mode & 0o777, 0o600);
});

test("un deuxième agent sur le même socket est refusé ; un socket mort est remplacé", async () => {
  const sock = join(dir, "agent.sock");
  server = await startAgentServer(sock, fakeBackend([]));
  await assert.rejects(startAgentServer(sock, fakeBackend([])), /déjà/);
  server.close();
  server = null;
  writeFileSync(sock, ""); // reste d'un agent mort (un fichier où personne n'écoute)
  server = await startAgentServer(sock, fakeBackend([]));
});

// ─── OpenSSH comme client ───────────────────────────────────────────────────

/** Lance une commande OpenSSH de façon asynchrone (l'agent tourne dans ce processus). */
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, input?: Buffer): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (out += d));
    child.on("close", (code: number) => resolve({ code, out }));
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

test("OpenSSH : ssh-add -L liste les clés du coffre", { skip: !HAS_OPENSSH }, async () => {
  const sock = join(dir, "agent.sock");
  const { privateKey } = generateKeyPairSync("ed25519");
  server = await startAgentServer(sock, fakeBackend([{ key: privateKey, comment: "prod-servers" }]));
  // Asynchrone : l'agent tourne dans CE processus, un appel synchrone le bloquerait.
  const { code, out } = await run("ssh-add", ["-L"], { ...process.env, SSH_AUTH_SOCK: sock });
  assert.equal(code, 0, out);
  assert.equal(out.trim(), `ssh-ed25519 ${blobOf(privateKey).toString("base64")} prod-servers`);
});


for (const algo of ["ed25519", "rsa"] as const) {
  test(`OpenSSH : ssh-keygen -Y sign signe VIA L'AGENT (${algo}), et OpenSSH vérifie`, { skip: !HAS_OPENSSH, timeout: 60_000 }, async () => {
    const sock = join(dir, "agent.sock");
    const { privateKey } =
      algo === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("rsa", { modulusLength: 3072 });
    const backend = fakeBackend([{ key: privateKey, comment: "k" }]);
    server = await startAgentServer(sock, backend);

    // Seule la clé PUBLIQUE est sur le disque : ssh-keygen doit passer par l'agent.
    const pub = join(dir, "id.pub");
    const prefix = algo === "ed25519" ? "ssh-ed25519" : "ssh-rsa";
    writeFileSync(pub, `${prefix} ${blobOf(privateKey).toString("base64")} k\n`);
    const msg = join(dir, "message.txt");
    writeFileSync(msg, "commit à signer\n");

    const env = { ...process.env, SSH_AUTH_SOCK: sock };
    const signed = await run("ssh-keygen", ["-Y", "sign", "-f", pub, "-n", "git", msg], env);
    assert.equal(signed.code, 0, signed.out);
    assert.equal(backend.signs, 1, "la signature est passée par l'agent");

    const check = await run(
      "ssh-keygen",
      ["-Y", "check-novalidate", "-n", "git", "-s", `${msg}.sig`],
      env,
      readFileSync(msg),
    );
    assert.equal(check.code, 0, check.out);
  });
}

// ─── Backend HTTP ───────────────────────────────────────────────────────────

test("HttpBackend : jeton relu à chaque appel, liste mise en cache, 401 → aucune clé", async () => {
  let token: string | null = "sv_cli_a";
  const seen: string[] = [];
  let status = 200;
  const fake = (async (url: string, init?: RequestInit) => {
    seen.push(`${(init?.headers as Record<string, string>).authorization} ${url}`);
    return new Response(JSON.stringify({ keys: [{ name: "k", publicKey: Buffer.from("blob").toString("base64") }] }), { status });
  }) as typeof fetch;
  const b = new HttpBackend("https://x", () => token, () => {}, 60_000, fake);
  assert.equal((await b.listKeys()).length, 1);
  assert.equal((await b.listKeys()).length, 1);
  assert.equal(seen.length, 1, "deuxième liste servie par le cache");

  token = "sv_cli_b";
  const nocache = new HttpBackend("https://x", () => token, () => {}, 0, fake);
  await nocache.listKeys();
  assert.match(seen.at(-1)!, /Bearer sv_cli_b/);

  status = 401;
  assert.deepEqual(await nocache.listKeys(), []);
  token = null;
  assert.deepEqual(await nocache.listKeys(), []);
});

test("HttpBackend : la signature envoie l'empreinte du blob, pas la clé", async () => {
  let body: Record<string, unknown> = {};
  const fake = (async (_url: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ signature: Buffer.from("sig").toString("base64") }), { status: 200 });
  }) as typeof fetch;
  const b = new HttpBackend("https://x", () => "t", () => {}, 0, fake);
  const blob = Buffer.from("un blob de clé");
  const sig = await b.sign(blob, Buffer.from("data"), 4);
  assert.equal(sig?.toString(), "sig");
  assert.deepEqual(body, { fingerprint: fingerprintOf(blob), data: Buffer.from("data").toString("base64"), flags: 4 });
});

// ─── Chemin du socket ───────────────────────────────────────────────────────

import { socketPathFor, SOCKET_PATH_MAX } from "../commands/ssh-agent.js";

test("chemin court : le socket reste dans le dossier de config", () => {
  assert.equal(socketPathFor("/home/u/.physalis", {}), "/home/u/.physalis/agent.sock");
});

test("chemin trop long pour un socket Unix : XDG_RUNTIME_DIR, sinon /tmp/physalis-<uid>", () => {
  const deep = "/x/" + "d".repeat(120);
  const xdg = socketPathFor(deep, { XDG_RUNTIME_DIR: "/run/user/1000" }, 1000);
  assert.match(xdg, /^\/run\/user\/1000\/physalis-[0-9a-f]{10}\.sock$/);
  const tmp = socketPathFor(deep, {}, 1000);
  assert.match(tmp, /\/physalis-1000\/agent-[0-9a-f]{10}\.sock$/);
  assert.ok(Buffer.byteLength(xdg) <= SOCKET_PATH_MAX && Buffer.byteLength(tmp) <= SOCKET_PATH_MAX);
  // Deux profils distincts → deux sockets distincts.
  assert.notEqual(socketPathFor(deep + "a", {}, 1000), tmp);
});
