// `physalis ssh-agent start | stop | status` — agent SSH sans clé sur le disque
// (chantier agent-ssh, phase 4).
//
// L'agent répond au client `ssh` sur un socket Unix ; il ne détient AUCUNE clé :
// il liste les clés publiques du coffre et fait signer l'instance (phase 3).
// Le démon tourne détaché, avec un journal sans secret (agent.log) et un
// fichier PID. Windows : phase 5 (named pipe).

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDir, resolveUrl, tokenForUrl, type Flags } from "../config.js";
import { HttpBackend } from "../agent/backend.js";
import { startAgentServer } from "../agent/server.js";

/**
 * Un chemin de socket Unix est limité à 108 octets (Linux), 104 (macOS) :
 * au-delà, `listen` échoue en EINVAL. Si ~/.physalis est trop profond, le
 * socket va dans un dossier PRIVÉ court : $XDG_RUNTIME_DIR (/run/user/<uid>,
 * 0700 par le système), sinon un dossier 0700 de /tmp dont on vérifie le
 * propriétaire. Le suffixe, dérivé du dossier de config, sépare deux profils.
 */
export const SOCKET_PATH_MAX = 100;

export function socketPathFor(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
  uid: number = process.getuid?.() ?? 0,
): string {
  const direct = join(dir, "agent.sock");
  if (Buffer.byteLength(direct) <= SOCKET_PATH_MAX) return direct;
  const tag = createHash("sha256").update(dir).digest("hex").slice(0, 10);
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, `physalis-${tag}.sock`);
  return join(tmpdir(), `physalis-${uid}`, `agent-${tag}.sock`);
}

/** Le dossier du socket doit être à nous et fermé (0700) : sinon, refus. */
function ensurePrivateSocketDir(socket: string): void {
  const dir = socket.slice(0, socket.lastIndexOf("/"));
  if (dir === configDir() || dir === process.env.XDG_RUNTIME_DIR) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
    throw new Error(`dossier du socket non privé : ${dir} (attendu : à toi, en 0700)`);
  }
}

export function agentPaths() {
  const dir = configDir();
  return {
    socket: socketPathFor(dir),
    pid: join(dir, "agent.pid"),
    log: join(dir, "agent.log"),
  };
}

function readPid(): number | null {
  const { pid } = agentPaths();
  if (!existsSync(pid)) return null;
  const n = Number.parseInt(readFileSync(pid, "utf8"), 10);
  if (!Number.isInteger(n) || n <= 0) return null;
  try {
    process.kill(n, 0); // le processus existe-t-il encore ?
    return n;
  } catch {
    return null;
  }
}

function usage(socket: string): string {
  return (
    "Pour l'utiliser :\n" +
    `  export SSH_AUTH_SOCK=${socket}          # dans ce shell\n` +
    "ou, hôte par hôte, dans ~/.ssh/config (recommandé) :\n" +
    "  Host github.com prod-*\n" +
    `    IdentityAgent ${socket}\n`
  );
}

/** Le démon lui-même (lancé par `start`, ou à la main avec `run`). */
export async function agentRun(flags: Flags): Promise<number> {
  const url = resolveUrl(flags);
  if (!url) {
    process.stderr.write("ssh-agent : instance inconnue (--url, ou `physalis login` d'abord).\n");
    return 2;
  }
  const paths = agentPaths();
  const log = (line: string) => {
    try {
      appendFileSync(paths.log, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      // un journal impossible à écrire ne doit pas arrêter l'agent
    }
  };
  const backend = new HttpBackend(url, () => tokenForUrl(url), log);
  ensurePrivateSocketDir(paths.socket);
  const server = await startAgentServer(paths.socket, backend);
  writeFileSync(paths.pid, String(process.pid), { mode: 0o600 });
  log(`agent démarré pour ${url} sur ${paths.socket}`);

  const shutdown = () => {
    server.close();
    for (const f of [paths.socket, paths.pid]) {
      try {
        rmSync(f);
      } catch {
        // déjà parti
      }
    }
    log("agent arrêté");
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", shutdown);
  return await new Promise<number>(() => {}); // tourne jusqu'au signal
}

export async function agentStart(flags: Flags): Promise<number> {
  if (process.platform === "win32") {
    process.stderr.write("ssh-agent : Windows n'est pas encore pris en charge (named pipe, à venir).\n");
    return 2;
  }
  const url = resolveUrl(flags);
  if (!url) {
    process.stderr.write("ssh-agent : instance inconnue. Lance d'abord `physalis login`.\n");
    return 2;
  }
  if (!tokenForUrl(url)) {
    process.stderr.write(`ssh-agent : aucune session valide pour ${url}. Lance \`physalis login\`.\n`);
    return 2;
  }
  const paths = agentPaths();
  const running = readPid();
  if (running) {
    process.stderr.write(`L'agent tourne déjà (pid ${running}).\n${usage(paths.socket)}`);
    return 0;
  }

  // La sortie d'erreur du démon va dans le journal : un démarrage raté doit
  // laisser une trace (sinon « n'a pas démarré » sans dire pourquoi).
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const logFd = openSync(paths.log, "a", 0o600);
  const child = spawn(process.execPath, [process.argv[1]!, "ssh-agent", "run", "--url", url], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  });
  child.unref();

  // Attendre que le socket existe (le démon l'a créé et écoute).
  for (let i = 0; i < 50; i++) {
    if (existsSync(paths.socket) && readPid()) {
      process.stderr.write(`✓ Agent SSH démarré (pid ${readPid()}) pour ${url}.\n${usage(paths.socket)}`);
      return 0;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  process.stderr.write(`ssh-agent : le démon n'a pas démarré. Voir ${paths.log}.\n`);
  return 1;
}

export async function agentStop(): Promise<number> {
  const pid = readPid();
  if (!pid) {
    process.stderr.write("Aucun agent en cours.\n");
    return 0;
  }
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 30 && readPid(); i++) await new Promise((r) => setTimeout(r, 100));
  process.stderr.write(`✓ Agent arrêté (pid ${pid}).\n`);
  return 0;
}

export async function agentStatus(flags: Flags): Promise<number> {
  const paths = agentPaths();
  const pid = readPid();
  if (!pid) {
    process.stdout.write("agent   : arrêté (physalis ssh-agent start)\n");
    return 1;
  }
  const url = resolveUrl(flags);
  const keys = url ? await new HttpBackend(url, () => tokenForUrl(url), () => {}, 0).listKeys() : [];
  process.stdout.write(
    [
      `agent   : en cours (pid ${pid})`,
      `socket  : ${paths.socket}`,
      `journal : ${paths.log}`,
      `clés    : ${keys.length}${keys.length ? ` (${keys.map((k) => k.comment).join(", ")})` : ""}`,
      process.env.SSH_AUTH_SOCK === paths.socket
        ? "shell   : SSH_AUTH_SOCK pointe sur l'agent"
        : `shell   : SSH_AUTH_SOCK ne pointe PAS sur l'agent (export SSH_AUTH_SOCK=${paths.socket})`,
    ].join("\n") + "\n",
  );
  return 0;
}

export async function sshAgentCommand(sub: string | undefined, flags: Flags): Promise<number> {
  switch (sub ?? "start") {
    case "start":
      return agentStart(flags);
    case "run":
      return agentRun(flags);
    case "stop":
      return agentStop();
    case "status":
      return agentStatus(flags);
    default:
      process.stderr.write("usage : physalis ssh-agent [start|stop|status|run]\n");
      return 2;
  }
}
