import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeAccountVars } from "./run.js";
import { accountEnvVars } from "./accounts.js";

const acc = (name: string, username: string, password: string) => ({
  name,
  username,
  password,
  tags: [],
  url: null,
});

test("run --accounts : <COMPTE>_USERNAME / <COMPTE>_PASSWORD ajoutés aux secrets", () => {
  const vars = accountEnvVars([acc("Admin CR", "cr@x.fr", "pw-cr-123"), acc("Détenteur", "d@x.fr", "pw-d-456")]);
  const { env, conflicts } = mergeAccountVars({ API_KEY: "k" }, vars);
  assert.deepEqual(env, {
    API_KEY: "k",
    ADMIN_CR_USERNAME: "cr@x.fr",
    ADMIN_CR_PASSWORD: "pw-cr-123",
    DETENTEUR_USERNAME: "d@x.fr",
    DETENTEUR_PASSWORD: "pw-d-456",
  });
  assert.deepEqual(conflicts, []);
});

test("run --accounts : un secret du même nom garde la priorité, le conflit est signalé", () => {
  const vars = accountEnvVars([acc("Admin", "a@x.fr", "pw-admin-1")]);
  const { env, conflicts } = mergeAccountVars({ ADMIN_PASSWORD: "secret" }, vars);
  assert.equal(env.ADMIN_PASSWORD, "secret");
  assert.equal(env.ADMIN_USERNAME, "a@x.fr");
  assert.deepEqual(conflicts, ["ADMIN_PASSWORD"]);
});
