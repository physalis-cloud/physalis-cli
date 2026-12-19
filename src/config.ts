// Stockage des accès + résolution du contexte (url, token, project, env).
//
// Deux sortes d'accès, rangées PAR INSTANCE (URL) dans ~/.physalis/config.json :
//   - "cli"     : session CLI liée à l'utilisateur (`sv_cli_…`), obtenue par
//                 `physalis login` (flux d'appareil), valable 12 h, donne accès à
//                 tous les projets de l'utilisateur sur cette instance.
//   - "machine" : token `sv_…` créé dans l'UI, lié à UN projet et UN environnement.
//                 Reste le cas de la CI (PHYSALIS_TOKEN) et de `login --token`.
// Un compte vit dans une instance (un sous-domaine) : travailler pour deux clients
// = deux sessions, et le `url` de `.physalis.json` choisit la bonne.
//
// Modèle de menace : le fichier est en 0600 (protégé par le FS uniquement). Un
// token volé = lecture des secrets de sa portée → durée courte (session CLI) et
// révocation depuis l'UI. Un `sv_` n'expire PAS : il ne se coupe que révoqué.

import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { detectKeychain, keychainAccount, type Keychain } from "./keychain.js";

export type AccessKind = "cli" | "machine";

export type Instance = {
  /** Vide quand `store === "keychain"` : le jeton est alors dans le trousseau. */
  token: string;
  kind: AccessKind;
  /** Où vit le jeton d'un accès HUMAIN (phase 2f). Absent = dans ce fichier. */
  store?: "keychain";
  /** Expiration d'une session CLI, en secondes epoch. Absent pour un `sv_`. */
  expiresAt?: number;
  email?: string;
  project?: string;
  env?: string;
};

export type StoredConfig = {
  version: 2;
  defaultUrl?: string;
  instances: Record<string, Instance>;
  /** Sessions « agent IA » (phase 2d), rangées À PART des sessions humaines. */
  aiInstances?: Record<string, Instance>;
};

/**
 * Variables qu'un agent IA pose dans l'environnement des commandes qu'il lance,
 * chacune prouvée par le code source de l'agent (relevé du 2026-12-19). Une
 * variable vide, `0` ou `false` ne compte pas. Se tromper dans le sens « agent »
 * ne fait que restreindre la CLI ; d'où la règle : jamais une variable qu'un
 * terminal d'humain pourrait porter (`TERM_PROGRAM`, `CI`, un `AGENT` générique).
 */
export const AGENT_MARKERS: readonly { readonly name: string; readonly agent: string }[] = [
  { name: "PHYSALIS_AGENT", agent: "agent déclaré (PHYSALIS_AGENT)" },
  { name: "CLAUDECODE", agent: "Claude Code" },
  // Nom standard posé par Hermes Agent (`hermes-agent`) et OpenCode (`opencode`).
  { name: "AI_AGENT", agent: "" },
  { name: "HERMES_AGENT", agent: "Hermes Agent" },
  { name: "CODEX_THREAD_ID", agent: "Codex" },
  { name: "GEMINI_CLI", agent: "Gemini CLI" },
  { name: "OPENCODE", agent: "OpenCode" },
  { name: "GOOSE_TERMINAL", agent: "Goose" },
  // Terminal VS Code de Cline seulement (son exécution en arrière-plan ne pose rien).
  { name: "CLINE_ACTIVE", agent: "Cline" },
  // Confirmée par l'équipe de Cursor sur son forum, pas dans sa documentation.
  { name: "CURSOR_AGENT", agent: "Cursor" },
];

function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

/** L'agent dont la CLI voit la trace dans l'environnement, ou `null`. */
export function detectAgent(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const m of AGENT_MARKERS) {
    const v = env[m.name];
    if (isSet(v)) return m.agent || v;
  }
  return null;
}

/**
 * Shell d'un agent IA (voir `AGENT_MARKERS` ; `PHYSALIS_AGENT=1` pour un agent
 * que la CLI ne reconnaît pas). La CLI n'y utilise QUE la session IA, jamais
 * celle de l'humain, et refuse tout ce qui afficherait une valeur. Contournable
 * (`unset`) : c'est un garde-fou contre l'erreur, la barrière reste le
 * périmètre côté instance.
 */
export function isAgentShell(env: NodeJS.ProcessEnv = process.env): boolean {
  return detectAgent(env) !== null;
}

/** Forme v1 (≤ 0.1.2) : un seul token, à plat. Lue puis convertie. */
type LegacyConfig = {
  url?: string;
  token?: string;
  project?: string;
  env?: string;
};

export type ProjectFile = {
  url?: string;
  /** Toléré pour compatibilité ; déconseillé (le fichier finit souvent committé). */
  token?: string;
  project?: string;
  env?: string;
};

export type Context = {
  url: string;
  token: string;
  project: string;
  env: string;
};

export type Flags = {
  url?: string;
  token?: string;
  project?: string;
  env?: string;
};

const PROJECT_FILE = ".physalis.json"; // à la doppler.yaml, cherché en remontant
export const CLI_TOKEN_PREFIX = "sv_cli_";

/** PHYSALIS_CONFIG_DIR permet un profil séparé (et isole les tests). */
export function configDir(): string {
  return process.env.PHYSALIS_CONFIG_DIR ?? join(homedir(), ".physalis");
}

export function configPath(): string {
  return join(configDir(), "config.json");
}

/** Une URL d'instance, sans slash final : c'est la clé de `instances`. */
export function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function kindOfToken(token: string): AccessKind {
  return token.startsWith(CLI_TOKEN_PREFIX) ? "cli" : "machine";
}

function emptyConfig(): StoredConfig {
  return { version: 2, instances: {} };
}

/** Convertit la forme v1 à plat. Un fichier illisible vaut une config vide. */
export function upgradeConfig(raw: unknown): StoredConfig {
  if (!raw || typeof raw !== "object") return emptyConfig();
  const obj = raw as Partial<StoredConfig> & LegacyConfig;
  if (obj.version === 2 && obj.instances && typeof obj.instances === "object") {
    return {
      version: 2,
      defaultUrl: obj.defaultUrl,
      instances: obj.instances,
      ...(obj.aiInstances && typeof obj.aiInstances === "object" ? { aiInstances: obj.aiInstances } : {}),
    };
  }
  const cfg = emptyConfig();
  if (obj.url && obj.token) {
    const url = normalizeUrl(obj.url);
    cfg.defaultUrl = url;
    cfg.instances[url] = {
      token: obj.token,
      kind: kindOfToken(obj.token),
      ...(obj.project ? { project: obj.project } : {}),
      ...(obj.env ? { env: obj.env } : {}),
    };
  }
  return cfg;
}

export function readStoredConfig(): StoredConfig {
  const file = configPath();
  if (!existsSync(file)) return emptyConfig();
  try {
    return upgradeConfig(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return emptyConfig();
  }
}

export function writeStoredConfig(cfg: StoredConfig): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  // 0600 : lisible par le seul propriétaire.
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}

// Le trousseau est résolu une fois, et remplaçable pour les tests.
let keychainOverride: Keychain | null | undefined;
export function useKeychain(k: Keychain | null | undefined): void {
  keychainOverride = k;
}
function keychain(): Keychain | null {
  return keychainOverride !== undefined ? keychainOverride : detectKeychain();
}

/**
 * Enregistre (ou remplace) l'accès d'une instance et en fait l'instance par
 * défaut. Un accès HUMAIN va dans le trousseau du système quand il y en a un :
 * le fichier n'en garde que la référence. Une session IA reste dans le fichier —
 * l'agent, qui tourne sous le même utilisateur, doit pouvoir la lire.
 * Rend l'endroit où le jeton a été rangé.
 */
export function saveInstance(
  url: string,
  instance: Instance,
  opts: { ai?: boolean } = {},
): "keychain" | "file" {
  const cfg = readStoredConfig();
  const key = normalizeUrl(url);
  let where: "keychain" | "file" = "file";
  let stored: Instance = { ...instance };
  delete stored.store;
  if (opts.ai) {
    cfg.aiInstances = { ...(cfg.aiInstances ?? {}), [key]: stored };
  } else {
    const kc = keychain();
    if (kc && kc.set(keychainAccount(key), instance.token)) {
      stored = { ...stored, token: "", store: "keychain" };
      where = "keychain";
    }
    cfg.instances[key] = stored;
  }
  cfg.defaultUrl = key;
  writeStoredConfig(cfg);
  return where;
}

/** Le jeton d'un accès stocké, où qu'il vive. null si le trousseau ne l'a plus. */
export function instanceToken(url: string, instance: Instance): string | null {
  if (instance.store !== "keychain") return instance.token || null;
  return keychain()?.get(keychainAccount(normalizeUrl(url))) ?? null;
}

/** Retire l'accès d'une instance. Rend l'accès retiré, pour révocation côté serveur. */
export function removeInstance(url: string, opts: { ai?: boolean } = {}): Instance | undefined {
  const cfg = readStoredConfig();
  const key = normalizeUrl(url);
  const bucket = opts.ai ? (cfg.aiInstances ?? {}) : cfg.instances;
  let removed = bucket[key];
  delete bucket[key];
  if (removed?.store === "keychain") {
    // Relire le jeton AVANT de l'effacer : `logout` en a besoin pour révoquer.
    removed = { ...removed, token: instanceToken(key, removed) ?? "" };
    keychain()?.delete(keychainAccount(key));
  }
  const known = new Set([...Object.keys(cfg.instances), ...Object.keys(cfg.aiInstances ?? {})]);
  if (cfg.defaultUrl && !known.has(cfg.defaultUrl)) {
    cfg.defaultUrl = [...known][0];
  }
  if (known.size === 0) {
    const file = configPath();
    if (existsSync(file)) rmSync(file);
  } else {
    writeStoredConfig(cfg);
  }
  return removed;
}

/**
 * Cherche `.physalis.json` du dossier courant jusqu'à la racine, comme git
 * cherche `.git` : `physalis run` marche depuis n'importe quel sous-dossier.
 */
export function findProjectFile(
  startDir: string = process.cwd(),
): { path: string; config: ProjectFile } | null {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, PROJECT_FILE);
    if (existsSync(candidate)) {
      try {
        return {
          path: candidate,
          config: JSON.parse(readFileSync(candidate, "utf8")) as ProjectFile,
        };
      } catch {
        throw new Error(`${candidate} n'est pas un JSON valide.`);
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Instance ciblée sans exiger project/env (login, logout, whoami). */
export function resolveUrl(flags: Flags): string | undefined {
  const projectFile = findProjectFile()?.config ?? {};
  const url =
    flags.url ??
    process.env.PHYSALIS_URL ??
    projectFile.url ??
    readStoredConfig().defaultUrl;
  return url ? normalizeUrl(url) : undefined;
}

/**
 * Résout le contexte effectif. Priorité (du plus fort au plus faible) :
 *   flags CLI  →  variables d'env  →  .physalis.json  →  accès stocké de l'instance.
 * PHYSALIS_TOKEN prime sur l'accès stocké (cas CI).
 * Lève une erreur lisible si un champ manque ou si la session CLI a expiré.
 */
export function resolveContext(flags: Flags, now: number = Date.now()): Context {
  const stored = readStoredConfig();
  const projectFile = findProjectFile()?.config ?? {};
  const env = process.env;

  const rawUrl = flags.url ?? env.PHYSALIS_URL ?? projectFile.url ?? stored.defaultUrl;
  const url = rawUrl ? normalizeUrl(rawUrl) : undefined;
  const agent = isAgentShell(env);
  const instance = url ? (agent ? stored.aiInstances?.[url] : stored.instances[url]) : undefined;

  const explicitToken = flags.token ?? env.PHYSALIS_TOKEN ?? projectFile.token;
  let token = explicitToken;
  if (!token && instance && url) {
    const fromStore = instanceToken(url, instance);
    if (!fromStore && instance.store === "keychain") {
      throw new Error(
        `Session introuvable dans le trousseau du système pour ${url}. Relance \`physalis login\`.`,
      );
    }
    token = fromStore ?? undefined;
  }

  if (agent && !token && url) {
    throw new Error(
      `Aucune session agent IA pour ${url}. Depuis TON terminal (pas celui de l'agent) : ` +
        "`physalis login --ai`, puis coche dans le navigateur ce que l'agent peut lire.",
    );
  }

  if (
    !explicitToken &&
    instance?.kind === "cli" &&
    instance.expiresAt !== undefined &&
    instance.expiresAt * 1000 <= now
  ) {
    throw new Error(`Session expirée sur ${url}. Relance \`physalis login\`.`);
  }

  const project = flags.project ?? env.PHYSALIS_PROJECT ?? projectFile.project ?? instance?.project;
  const envName = flags.env ?? env.PHYSALIS_ENV ?? projectFile.env ?? instance?.env;

  const missing: string[] = [];
  if (!url) missing.push("url (--url, PHYSALIS_URL, .physalis.json ou `physalis login`)");
  if (!token) missing.push("accès (`physalis login`, ou PHYSALIS_TOKEN)");
  if (!project) missing.push("project (--project/-p, PHYSALIS_PROJECT ou .physalis.json)");
  if (!envName) missing.push("env (--env/-e, PHYSALIS_ENV ou .physalis.json)");
  if (missing.length) {
    throw new Error(`Contexte incomplet — manque :\n  - ${missing.join("\n  - ")}`);
  }

  return { url: url!, token: token!, project: project!, env: envName! };
}

/**
 * Le jeton courant d'une instance, relu à chaque appel (l'agent SSH tourne
 * longtemps : un nouveau `physalis login` doit être pris sans redémarrage).
 * Dans le shell d'un agent IA : la session IA seulement. null si aucune
 * session, ou session expirée. PHYSALIS_TOKEN prime, comme partout.
 */
export function tokenForUrl(url: string, now: number = Date.now()): string | null {
  if (process.env.PHYSALIS_TOKEN) return process.env.PHYSALIS_TOKEN;
  const cfg = readStoredConfig();
  const key = normalizeUrl(url);
  const instance = isAgentShell() ? cfg.aiInstances?.[key] : cfg.instances[key];
  if (!instance) return null;
  if (instance.kind === "cli" && instance.expiresAt !== undefined && instance.expiresAt * 1000 <= now) {
    return null;
  }
  return instanceToken(key, instance);
}
