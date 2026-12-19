// Version du paquet installé, et l'en-tête `User-Agent` qui la porte vers
// l'instance (page Compte → Sessions CLI : version de chaque session).

import { readFileSync } from "node:fs";

/** Lue dans le package.json, toujours livré avec dist/ (dist/version.js → ../package.json). */
export const CLI_VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;

export const USER_AGENT = `physalis-cli/${CLI_VERSION} (node ${process.versions.node}; ${process.platform})`;
