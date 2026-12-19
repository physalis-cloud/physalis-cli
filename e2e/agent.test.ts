// Shell d'un agent IA qui n'est pas Claude Code (Hermes, Codex…) : il n'a pas
// les règles de refus de `physalis ai-rules`, c'est la CLI elle-même qui refuse
// tout ce qui afficherait une valeur. `physalis run` reste l'usage prévu.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { startFakeInstance, makeWorkspace, runCli, type FakeInstance, type Workspace } from "./helpers.ts";

const TOKEN = "sv_cli_e2e_agent_0123456789";
const API_KEY = "sk_live_e2e_agent_9f8e7d6c";

let instance: FakeInstance;
let ws: Workspace;
let ctx: string[];
const AGENT = { PHYSALIS_AGENT: "1", PHYSALIS_TOKEN: TOKEN };

before(async () => {
  instance = await startFakeInstance({ tokens: [TOKEN], secrets: { "demo/dev": { API_KEY } } });
  ws = makeWorkspace();
  mkdirSync(ws.dir, { recursive: true });
  ctx = ["--url", instance.url, "-p", "demo", "-e", "dev"];
});

after(async () => {
  await instance.close();
  ws.dispose();
});

for (const args of [["export"], ["export", "--format", "json"], ["secrets", "get", "API_KEY"], ["secrets", "--reveal"]]) {
  test(`agent : « physalis ${args.join(" ")} » est refusé sans rien lire`, async () => {
    const before = instance.requests.length;
    const res = await runCli(ws, [...args, ...ctx], AGENT);
    assert.equal(res.code, 2, res.stderr);
    assert.match(res.stderr, /agent IA/);
    assert.ok(!res.stdout.includes(API_KEY));
    assert.equal(instance.requests.length, before, "aucune lecture de secrets");
  });
}

test("agent : la liste des secrets ne montre aucun caractère des valeurs", async () => {
  const res = await runCli(ws, ["secrets", ...ctx], AGENT);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /^API_KEY {2}••••$/m);
  assert.ok(!res.stdout.includes("sk"), res.stdout);
});

test("agent : run injecte et masque la sortie d'office", async () => {
  const res = await runCli(ws, ["run", ...ctx, "--", process.execPath, "-e", "console.log('clé=' + process.env.API_KEY)"], AGENT);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /^clé=<masqué par Physalis>$/m);
});

test("humain : export reste disponible", async () => {
  const res = await runCli(ws, ["export", ...ctx], { PHYSALIS_TOKEN: TOKEN });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`^API_KEY=${API_KEY}$`, "m"));
});
