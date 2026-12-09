// `physalis accounts [--tag <t>] [--format json|env] [--output <fichier>]` —
// comptes applicatifs de l'onglet « Accès » d'un projet (tâche Cockpit #861).
//
// Le besoin : sur un nouveau poste, recréer le fichier local des comptes de
// test (un objet par compte : identifiant, mot de passe) sans recopier quoi que
// ce soit à la main.
//
// Seuls sortent les comptes cochés « Lisible par la CLI » dans l'onglet Accès
// (barrière côté instance). Les autres sont comptés, et la commande dit
// lesquels cocher plutôt que de rendre une liste vide muette.
//
// Session `physalis login` uniquement (pas de token machine `sv_`), pas dans le
// shell d'un agent IA. Sortie sur stdout par défaut ; avec `--output`, même
// garde-fou que `physalis pull` : fichier ignoré par git, écrit en 0600.

import { chmodSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  findProjectFile,
  isAgentShell,
  kindOfToken,
  readStoredConfig,
  resolveUrl,
  tokenForUrl,
  type Flags,
} from "../config.js";
import { fetchAccounts, type AppAccount } from "../client.js";
import { gitIgnoreStatus } from "./pull.js";

/** `Admin CR` → `ADMIN_CR` : préfixe de variable pour `--format env`. */
export function envPrefix(name: string): string {
  const base = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) return "ACCOUNT";
  return /^[0-9]/.test(base) ? `ACCOUNT_${base}` : base;
}

/** Valeur .env entre guillemets doubles, échappée (\\, \", \n). */
function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

/**
 * Les variables d'un lot de comptes, dans l'ordre : `<PRÉFIXE>_USERNAME`,
 * `<PRÉFIXE>_PASSWORD`. Partagé par `--format env` et `physalis run --accounts`.
 */
export function accountEnvVars(accounts: AppAccount[]): [string, string][] {
  const seen = new Map<string, number>();
  const vars: [string, string][] = [];
  for (const a of accounts) {
    let prefix = envPrefix(a.name);
    // Deux comptes au même nom normalisé : suffixe _2, _3… plutôt qu'écraser.
    const n = (seen.get(prefix) ?? 0) + 1;
    seen.set(prefix, n);
    if (n > 1) prefix = `${prefix}_${n}`;
    vars.push([`${prefix}_USERNAME`, a.username], [`${prefix}_PASSWORD`, a.password]);
  }
  return vars;
}

export function formatAccounts(accounts: AppAccount[], format: "json" | "env"): string {
  if (format === "json") {
    const out = accounts.map((a) => ({ name: a.name, username: a.username, password: a.password }));
    return JSON.stringify(out, null, 2) + "\n";
  }
  const lines = accountEnvVars(accounts).map(([k, v]) => `${k}=${quote(v)}`);
  return lines.length ? lines.join("\n") + "\n" : "";
}

export async function accountsCommand(
  flags: Flags & { tag?: string; format?: string; output?: string },
): Promise<number> {
  if (isAgentShell()) {
    process.stderr.write(
      "Refusé : `physalis accounts` n'est pas disponible pour un agent IA (mots de passe en clair).\n" +
        "  Pour lancer des tests avec ces comptes : `physalis run --accounts -- <commande>`\n" +
        "  (valeurs injectées en variables d'environnement, masquées dans la sortie).\n",
    );
    return 2;
  }
  const format = flags.format ?? "json";
  if (format !== "json" && format !== "env") {
    process.stderr.write("--format doit être `json` ou `env`.\n");
    return 2;
  }

  const url = resolveUrl(flags);
  if (!url) {
    process.stderr.write("Instance inconnue : --url, PHYSALIS_URL, .physalis.json ou `physalis login`.\n");
    return 2;
  }
  const token = flags.token ?? tokenForUrl(url);
  if (!token) {
    process.stderr.write(`Pas de session pour ${url} (ou session expirée). Lance \`physalis login\`.\n`);
    return 2;
  }
  if (kindOfToken(token) !== "cli") {
    process.stderr.write(
      "`physalis accounts` demande une session `physalis login` : un token machine (sv_…) " +
        "ne lit pas les comptes applicatifs.\n",
    );
    return 2;
  }
  const project =
    flags.project ??
    process.env.PHYSALIS_PROJECT ??
    findProjectFile()?.config.project ??
    readStoredConfig().instances[url]?.project;
  if (!project) {
    process.stderr.write("Projet inconnu : --project/-p, PHYSALIS_PROJECT ou .physalis.json.\n");
    return 2;
  }

  const target = flags.output
    ? isAbsolute(flags.output)
      ? flags.output
      : join(process.cwd(), flags.output)
    : null;
  if (target) {
    const ignore = gitIgnoreStatus(target);
    if (ignore === "not_ignored") {
      process.stderr.write(
        `Refusé : ${target} n'est pas ignoré par git, il finirait committé.\n` +
          "Ajoute-le à .gitignore, puis relance `physalis accounts`.\n",
      );
      return 2;
    }
    if (ignore === "no_git") {
      process.stderr.write("Refusé : git est introuvable, impossible de vérifier que le fichier est ignoré.\n");
      return 2;
    }
  }

  const { accounts, notReadable } = await fetchAccounts({ url, token, project, tag: flags.tag });
  const scope = flags.tag ? `${project} (tag « ${flags.tag} »)` : project;

  if (accounts.length === 0) {
    process.stderr.write(
      notReadable > 0
        ? `Aucun compte lisible par la CLI dans ${scope} : ${notReadable} compte(s) ne sont pas autorisés.\n` +
            "  Dans Physalis, onglet Accès du projet : « Accès CLI », coche les comptes, puis « Autoriser la CLI ».\n"
        : `Aucun compte applicatif dans ${scope}.\n`,
    );
    return 1;
  }

  const content = formatAccounts(accounts, format);
  if (target) {
    writeFileSync(target, content, { mode: 0o600 });
    // `mode` ne s'applique qu'à la création : un fichier existant garderait ses droits.
    chmodSync(target, 0o600);
    process.stderr.write(`✓ ${accounts.length} compte(s) de ${scope} écrits dans ${target} (0600).\n`);
  } else {
    process.stdout.write(content);
  }
  if (notReadable > 0) {
    process.stderr.write(
      `  ${notReadable} autre(s) compte(s) de ${scope} ne sont pas autorisés pour la CLI (onglet Accès → « Accès CLI »).\n`,
    );
  }
  return 0;
}
