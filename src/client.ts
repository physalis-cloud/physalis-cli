// Client API mince sur le contrat REST self-host. ZÉRO logique métier —
// des wrappers typés sur `GET /api/secrets/{project}/{env}` et
// `GET /api/cli/accounts` (Bearer).
// Le contrat doit rester stable : on ne couple à aucun endpoint interne.

import type { Context } from "./config.js";
import { USER_AGENT } from "./version.js";

export class PhysalisApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PhysalisApiError";
  }
}

/**
 * Récupère les secrets `(project, env)` en clair (clé → valeur).
 * Fail-closed : toute réponse non-200 lève une PhysalisApiError explicite.
 */
export async function fetchSecrets(
  ctx: Context,
  opts: { purpose?: "pull" } = {},
): Promise<Record<string, string>> {
  // `purpose=pull` : les valeurs finiront dans un fichier. L'instance le trace
  // comme un export et le refuse hors environnement de dev.
  const query = opts.purpose ? `?purpose=${opts.purpose}` : "";
  const url = `${ctx.url}/api/secrets/${encodeURIComponent(ctx.project)}/${encodeURIComponent(ctx.env)}${query}`;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { authorization: `Bearer ${ctx.token}`, "user-agent": USER_AGENT },
    });
  } catch (err) {
    throw new PhysalisApiError(
      `Connexion impossible à ${ctx.url} (${(err as Error).message})`,
      0,
    );
  }

  if (res.status === 401) {
    throw new PhysalisApiError(
      "Token invalide ou expiré (401). Relance `physalis login` ou vérifie PHYSALIS_TOKEN.",
      401,
    );
  }
  if (res.status === 403) {
    const body = (await res.clone().json().catch(() => null)) as { reason?: string } | null;
    if (body?.reason === "pull_non_dev_environment") {
      throw new PhysalisApiError(
        `Refusé : « ${ctx.env} » n'est pas un environnement de développement. ` +
          "`physalis pull` n'écrit pas de .env en clair pour cet environnement ; utilise `physalis run`.",
        403,
      );
    }
    throw new PhysalisApiError(
      `Accès refusé (403) à ${ctx.project}/${ctx.env} — ton compte n'a pas accès à ce projet, ou le token machine n'a pas cette portée.`,
      403,
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new PhysalisApiError(
      `Erreur API ${res.status} sur ${ctx.project}/${ctx.env}${body ? ` : ${body.slice(0, 200)}` : ""}`,
      res.status,
    );
  }

  const data = (await res.json().catch(() => null)) as
    | { secrets?: Record<string, string> }
    | null;
  if (!data || typeof data.secrets !== "object" || data.secrets === null) {
    throw new PhysalisApiError("Réponse API inattendue (pas de champ `secrets`).", res.status);
  }
  return data.secrets;
}

export type AppAccount = {
  name: string;
  username: string;
  password: string;
  tags: string[];
  url: string | null;
};

/**
 * Comptes applicatifs (onglet « Accès ») d'un projet, cochés « Lisible par la
 * CLI » — `GET /api/cli/accounts`. Session `physalis login` uniquement : un
 * token machine `sv_` n'y a pas accès. `notReadable` = comptes du projet (et
 * du tag) que personne n'a autorisés pour la CLI : jamais rendus, comptés.
 */
export async function fetchAccounts(opts: {
  url: string;
  token: string;
  project: string;
  tag?: string;
  /** `run` : comptes injectés dans `physalis run --accounts`, seul usage ouvert à un agent IA. */
  purpose?: "run";
}): Promise<{ accounts: AppAccount[]; notReadable: number }> {
  const qs = new URLSearchParams({
    project: opts.project,
    ...(opts.tag ? { tag: opts.tag } : {}),
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
  });
  let res: Response;
  try {
    res = await fetch(`${opts.url}/api/cli/accounts?${qs}`, {
      headers: { authorization: `Bearer ${opts.token}`, "user-agent": USER_AGENT },
    });
  } catch (err) {
    throw new PhysalisApiError(`Connexion impossible à ${opts.url} (${(err as Error).message})`, 0);
  }

  if (res.status === 401) {
    throw new PhysalisApiError("Session invalide ou expirée (401). Relance `physalis login`.", 401);
  }
  if (res.status === 403) {
    const body = (await res.clone().json().catch(() => null)) as { reason?: string } | null;
    if (body?.reason === "ai_accounts_not_granted") {
      throw new PhysalisApiError(
        `Refusé : cette session agent IA n'a pas reçu les comptes applicatifs de ${opts.project}.\n` +
          "  Depuis TON terminal : `physalis logout --ai && physalis login --ai`, puis coche\n" +
          "  « Comptes applicatifs » sous ce projet dans le navigateur.",
        403,
      );
    }
    if (body?.reason === "ai_accounts_read") {
      throw new PhysalisApiError(
        "Refusé : un agent IA ne lit pas les comptes applicatifs en clair.\n" +
          "  Utilise `physalis run --accounts -- <commande>` (valeurs masquées dans la sortie).",
        403,
      );
    }
    throw new PhysalisApiError(
      `Accès refusé (403) au projet ${opts.project} — ton compte n'a pas accès à ce projet.`,
      403,
    );
  }
  if (res.status === 404) {
    throw new PhysalisApiError(
      `Projet introuvable (404) : ${opts.project}. Vérifie --project, ou que l'instance expose \`/api/cli/accounts\` (Physalis à jour).`,
      404,
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new PhysalisApiError(
      `Erreur API ${res.status} sur ${opts.project}${body ? ` : ${body.slice(0, 200)}` : ""}`,
      res.status,
    );
  }
  const data = (await res.json().catch(() => null)) as
    | { accounts?: AppAccount[]; notReadable?: number }
    | null;
  if (!data || !Array.isArray(data.accounts)) {
    throw new PhysalisApiError("Réponse API inattendue (pas de champ `accounts`).", res.status);
  }
  return { accounts: data.accounts, notReadable: data.notReadable ?? 0 };
}
