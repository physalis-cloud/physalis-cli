// `physalis secrets`        → liste les CLÉS (valeurs masquées sauf --reveal)
// `physalis secrets get KEY` → une valeur brute (scripting)
//
// Dans le shell d'un agent IA, aucune valeur ne sort : ni `--reveal`, ni `get`,
// ni les deux premiers et derniers caractères de la liste. L'agent UTILISE les
// secrets par `physalis run`, il ne les lit pas. Les règles de refus de
// `physalis ai-rules` ne valent que pour les agents qui les comprennent : ce
// refus-ci vaut pour tous.

import { isAgentShell, resolveContext, type Flags } from "../config.js";
import { fetchSecrets } from "../client.js";

export async function secretsListCommand(
  flags: Flags & { reveal?: boolean },
): Promise<number> {
  const agent = isAgentShell();
  if (agent && flags.reveal) {
    process.stderr.write(
      "Refusé : `physalis secrets --reveal` n'est pas disponible pour un agent IA. " +
        "Utilise `physalis run -- <commande>`.\n",
    );
    return 2;
  }
  const ctx = resolveContext(flags);
  const secrets = await fetchSecrets(ctx);
  const keys = Object.keys(secrets).sort();

  if (keys.length === 0) {
    process.stderr.write(`(aucun secret dans ${ctx.project}/${ctx.env})\n`);
    return 0;
  }

  for (const k of keys) {
    if (flags.reveal) {
      process.stdout.write(`${k}=${secrets[k]}\n`);
    } else if (agent) {
      process.stdout.write(`${k}  ••••\n`);
    } else {
      const v = secrets[k] ?? "";
      const masked = v.length <= 4 ? "••••" : `${v.slice(0, 2)}••••${v.slice(-2)}`;
      process.stdout.write(`${k}  ${masked}\n`);
    }
  }
  return 0;
}

export async function secretsGetCommand(
  flags: Flags,
  key: string | undefined,
): Promise<number> {
  if (!key) {
    process.stderr.write("usage : physalis secrets get <KEY>\n");
    return 2;
  }
  if (isAgentShell()) {
    process.stderr.write(
      "Refusé : `physalis secrets get` n'est pas disponible pour un agent IA (valeur en clair). " +
        "Utilise `physalis run -- <commande>`.\n",
    );
    return 2;
  }
  const ctx = resolveContext(flags);
  const secrets = await fetchSecrets(ctx);
  if (!(key in secrets)) {
    process.stderr.write(`Clé « ${key} » introuvable dans ${ctx.project}/${ctx.env}.\n`);
    return 1;
  }
  // Valeur brute sur stdout (pour `$(physalis secrets get X)`), sans newline parasite.
  process.stdout.write(secrets[key]!);
  return 0;
}
