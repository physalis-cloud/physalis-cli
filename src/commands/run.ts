// `physalis run -- <cmd...>` — LE héros.
// Récupère les secrets (project, env), les injecte en variables d'env du
// process enfant, exécute <cmd>, RIEN sur le disque. Propage les signaux et
// le code de sortie. Fail-closed : si le fetch échoue, on ne lance PAS <cmd>.

//
// `--accounts [--tag <t>]` (tâche Cockpit #861) : ajoute les comptes
// applicatifs du projet cochés « Lisible par la CLI », en
// `<COMPTE>_USERNAME` / `<COMPTE>_PASSWORD`. C'est la seule façon pour un
// agent IA d'utiliser ces comptes, et seulement si l'humain a coché
// « Comptes applicatifs » en approuvant sa session. Les mots de passe sont
// masqués avec les secrets. Un secret du même nom garde la priorité.

import { spawn } from "node:child_process";
import { constants } from "node:os";
import { isAgentShell, kindOfToken, resolveContext, type Flags } from "../config.js";
import { fetchAccounts, fetchSecrets } from "../client.js";
import { pipeMasked } from "../mask.js";
import { accountEnvVars } from "./accounts.js";

/**
 * Ajoute les variables des comptes aux secrets. Un nom déjà pris par un secret
 * n'est pas écrasé : il est rendu dans `conflicts` (noms seulement).
 */
export function mergeAccountVars(
  secrets: Record<string, string>,
  vars: [string, string][],
): { env: Record<string, string>; conflicts: string[] } {
  const env = { ...secrets };
  const conflicts: string[] = [];
  for (const [k, v] of vars) {
    if (k in secrets) conflicts.push(k);
    else env[k] = v;
  }
  return { env, conflicts };
}

/**
 * Masquer la sortie ? D'office dans le shell d'un agent IA (il LIT la sortie
 * de ses commandes) ; sur demande sinon (`--mask`), car les tubes font perdre
 * le terminal interactif : couleurs, invites, barres de progression.
 * `--no-mask` ne désactive rien chez un agent : on n'y retire pas un garde-fou.
 */
export function shouldMask(flags: { mask?: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isAgentShell(env)) return true;
  return flags.mask === true || env.PHYSALIS_MASK === "1";
}

export async function runCommand(
  flags: Flags & { mask?: boolean; accounts?: boolean; tag?: string },
  cmd: string[],
): Promise<number> {
  if (cmd.length === 0) {
    process.stderr.write(
      "usage : physalis run [--accounts [--tag <tag>]] [-p <project>] [-e <env>] -- <commande...>\n",
    );
    return 2;
  }
  if (flags.tag && !flags.accounts) {
    process.stderr.write("--tag ne sert qu'avec --accounts.\n");
    return 2;
  }

  const ctx = resolveContext(flags); // throw si contexte incomplet (fail-closed)
  if (flags.accounts && kindOfToken(ctx.token) !== "cli") {
    process.stderr.write(
      "`--accounts` demande une session `physalis login` : un token machine (sv_…) " +
        "ne lit pas les comptes applicatifs.\n",
    );
    return 2;
  }
  const secrets = await fetchSecrets(ctx); // throw si KO (fail-closed)

  let injected = secrets;
  let masked = Object.values(secrets);
  if (flags.accounts) {
    // Fail-closed aussi : des tests lancés sans les comptes échoueraient plus
    // loin, et moins clairement.
    const { accounts, notReadable } = await fetchAccounts({
      url: ctx.url,
      token: ctx.token,
      project: ctx.project,
      tag: flags.tag,
      purpose: "run",
    });
    const scope = flags.tag ? `${ctx.project} (tag « ${flags.tag} »)` : ctx.project;
    if (accounts.length === 0) {
      process.stderr.write(
        notReadable > 0
          ? `Aucun compte lisible par la CLI dans ${scope} : ${notReadable} compte(s) ne sont pas autorisés.\n` +
              "  Dans Physalis, onglet Accès du projet : « Accès CLI », coche les comptes, puis « Autoriser la CLI ».\n"
          : `Aucun compte applicatif dans ${scope}.\n`,
      );
      return 1;
    }
    const vars = accountEnvVars(accounts);
    const { env, conflicts } = mergeAccountVars(secrets, vars);
    if (conflicts.length) {
      process.stderr.write(
        `physalis run : ${conflicts.join(", ")} existe(nt) déjà en secret, le secret est gardé.\n`,
      );
    }
    injected = env;
    // Les mots de passe rejoignent le masquage ; les identifiants restent lisibles.
    masked = [...masked, ...accounts.map((a) => a.password)];
    process.stderr.write(
      `physalis run : ${accounts.length} compte(s) de ${scope} injecté(s)` +
        (notReadable > 0 ? ` (${notReadable} non autorisé(s))` : "") +
        ".\n",
    );
  }

  const [bin, ...args] = cmd;
  const mask = shouldMask(flags);
  const child = spawn(bin!, args, {
    stdio: mask ? ["inherit", "pipe", "pipe"] : "inherit",
    // Secrets injectés UNIQUEMENT dans l'env de l'enfant, en mémoire.
    env: { ...process.env, ...injected },
  });
  const values = masked;
  const drained = mask
    ? Promise.all([
        pipeMasked(child.stdout!, process.stdout, values),
        pipeMasked(child.stderr!, process.stderr, values),
      ])
    : Promise.resolve();

  // Forwarding des signaux → enfant (Ctrl-C, arrêt propre).
  const forward = (sig: NodeJS.Signals) => {
    if (!child.killed) child.kill(sig);
  };
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of signals) process.on(s, () => forward(s));

  return await new Promise<number>((resolve) => {
    child.on("error", (err) => {
      process.stderr.write(`physalis run: impossible de lancer « ${bin} » : ${err.message}\n`);
      resolve(127);
    });
    // `close` (et pas `exit`) : attendre que la sortie masquée soit vidée.
    child.on("close", async (code, signal) => {
      await drained;
      // Propage le code exact ; si tué par signal, convention 128+signo.
      if (signal) {
        const signo = (constants.signals as Record<string, number>)[signal] ?? 0;
        resolve(signo ? 128 + signo : 1);
      } else {
        resolve(code ?? 0);
      }
    });
  });
}
