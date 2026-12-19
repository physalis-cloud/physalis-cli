// Avis de nouvelle version, à la manière de npm et gh.
//
// Au plus une fois par jour, la CLI demande à npm la dernière version publiée
// et garde la réponse dans `~/.physalis/update-check.json`. L'avis s'affiche à
// la fin de la commande, sur la sortie d'erreur, d'après ce fichier. La
// vérification part en parallèle de la commande ; le jour où elle est due, la
// fin de la commande l'attend au plus 1,5 s, les autres jours pas du tout.
//
// Silencieux : hors terminal (tube, script, démon), en CI, dans le shell d'un
// agent IA (ce n'est pas à lui de mettre à jour l'outil), et avec
// PHYSALIS_NO_UPDATE_CHECK=1. Aucune donnée n'est envoyée à npm en dehors de
// la requête elle-même (pas de jeton, pas de projet).

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { configDir, isAgentShell } from "./config.js";
import { CLI_VERSION, USER_AGENT } from "./version.js";

const REGISTRY_URL = "https://registry.npmjs.org/physalis-cli/latest";
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;
/** Attente maximale à la fin de la commande, une fois par jour au plus. */
const FINAL_WAIT_MS = 1500;

type Cache = { checkedAt: number; latest: string };

/** Compare deux versions `x.y.z` (suffixe de pré-version ignoré). */
export function isNewer(candidate: string, current: string): boolean {
  const parse = (v: string) => v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

export function updateCheckEnabled(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = process.stderr.isTTY === true,
): boolean {
  if (!isTTY) return false;
  if (env.PHYSALIS_NO_UPDATE_CHECK === "1") return false;
  if (env.CI && env.CI !== "0" && env.CI.toLowerCase() !== "false") return false;
  return !isAgentShell(env);
}

function cachePath(): string {
  return join(configDir(), "update-check.json");
}

export function readCache(): Cache | null {
  try {
    const c = JSON.parse(readFileSync(cachePath(), "utf8")) as Partial<Cache>;
    return typeof c.checkedAt === "number" && typeof c.latest === "string" ? (c as Cache) : null;
  } catch {
    return null;
  }
}

function writeCache(c: Cache): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(cachePath(), JSON.stringify(c) + "\n", { mode: 0o600 });
}

async function refresh(previous: Cache | null): Promise<void> {
  // La tentative est notée AVANT l'appel : hors ligne, ou si la commande se
  // termine avant la réponse, on ne réessaie que le lendemain, au lieu de
  // retarder chaque commande.
  writeCache({ checkedAt: Date.now(), latest: previous?.latest ?? CLI_VERSION });
  const res = await fetch(REGISTRY_URL, {
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return;
  const { version } = (await res.json()) as { version?: unknown };
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) return;
  writeCache({ checkedAt: Date.now(), latest: version });
}

/** Le texte de l'avis, ou `null` si la version installée est à jour. */
export function updateNotice(latest: string, current: string = CLI_VERSION): string | null {
  if (!isNewer(latest, current)) return null;
  return (
    `\nphysalis ${latest} est disponible (tu as ${current}). ` +
    "Mise à jour : npm i -g physalis-cli@latest\n"
  );
}

/**
 * À lancer au début d'une commande. Rend la fonction à appeler à la fin : elle
 * laisse à la vérification en cours un court délai, puis affiche l'avis.
 */
export function startUpdateCheck(): () => Promise<void> {
  if (!updateCheckEnabled()) return async () => {};
  const cached = readCache();
  const stale = !cached || Date.now() - cached.checkedAt > CHECK_EVERY_MS;
  // Une erreur (hors ligne, npm injoignable) ne doit rien changer à la commande.
  const pending = stale ? refresh(cached).catch(() => {}) : Promise.resolve();
  return async () => {
    if (stale) await Promise.race([pending, new Promise((r) => setTimeout(r, FINAL_WAIT_MS).unref())]);
    const latest = readCache()?.latest;
    const notice = latest ? updateNotice(latest) : null;
    if (notice) process.stderr.write(notice);
  };
}
