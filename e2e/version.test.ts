// `physalis --version` : la première commande pour vérifier une installation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeWorkspace, runCli } from "./helpers.ts";

const VERSION = (JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string }).version;

for (const flag of ["--version", "-v", "version"]) {
  test(`« physalis ${flag} » affiche la version du paquet`, async () => {
    const ws = makeWorkspace();
    mkdirSync(ws.dir, { recursive: true });
    try {
      const res = await runCli(ws, [flag]);
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout, `${VERSION}\n`);
    } finally {
      ws.dispose();
    }
  });
}
