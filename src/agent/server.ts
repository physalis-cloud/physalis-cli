// Serveur du socket d'agent (chantier agent-ssh, phase 4).
//
// Socket Unix en 0600 dans un dossier 0700 : seul l'utilisateur peut s'y
// connecter. C'est la limite assumée de tout agent SSH (§2 du plan) : un
// programme qui tourne SOUS CET UTILISATEUR peut demander une signature — il ne
// peut pas EMPORTER la clé, qui n'est pas sur le poste, et chaque signature est
// journalisée par l'instance.

import { createServer, createConnection, type Server } from "node:net";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { AgentLock, FrameReader, handleMessage, type Backend } from "./protocol.js";

/** Un socket présent mais où personne n'écoute : reste d'un agent mort. */
async function isStale(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = createConnection(socketPath);
    c.once("connect", () => {
      c.destroy();
      resolve(false);
    });
    c.once("error", () => resolve(true));
  });
}

export async function startAgentServer(socketPath: string, backend: Backend): Promise<Server> {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  if (existsSync(socketPath)) {
    if (!(await isStale(socketPath))) {
      throw new Error(`un agent écoute déjà sur ${socketPath} (physalis ssh-agent status)`);
    }
    rmSync(socketPath);
  }

  const lock = new AgentLock();
  const server = createServer((conn) => {
    const reader = new FrameReader();
    // Les réponses partent dans l'ORDRE des demandes, même si une signature
    // (réseau) est plus lente qu'une liste : on chaîne.
    let queue: Promise<void> = Promise.resolve();
    conn.on("data", (chunk: Buffer) => {
      let messages;
      try {
        messages = reader.push(chunk);
      } catch {
        conn.destroy();
        return;
      }
      for (const m of messages) {
        queue = queue.then(async () => {
          const reply = await handleMessage(m.type, m.body, backend, lock);
          if (!conn.destroyed) conn.write(reply);
        });
      }
    });
    conn.on("error", () => conn.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Créé en 0600 d'emblée (umask), puis re-vérifié : pas de fenêtre où un
    // autre utilisateur pourrait se connecter.
    const previous = process.umask(0o177);
    server.listen(socketPath, () => {
      process.umask(previous);
      resolve();
    });
  });
  chmodSync(socketPath, 0o600);
  return server;
}
