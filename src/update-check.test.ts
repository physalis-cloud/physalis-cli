import { test } from "node:test";
import assert from "node:assert/strict";
import { isNewer, updateCheckEnabled, updateNotice } from "./update-check.js";

test("isNewer compare les versions chiffre par chiffre, pas comme du texte", () => {
  assert.equal(isNewer("0.5.1", "0.5.0"), true);
  assert.equal(isNewer("0.10.0", "0.9.9"), true);
  assert.equal(isNewer("1.0.0", "0.99.99"), true);
  assert.equal(isNewer("0.5.0", "0.5.0"), false);
  assert.equal(isNewer("0.4.9", "0.5.0"), false);
  assert.equal(isNewer("0.6.0-beta.1", "0.5.0"), true);
});

test("l'avis ne sort que si une version plus récente existe", () => {
  assert.equal(updateNotice("0.5.0", "0.5.0"), null);
  assert.equal(updateNotice("0.4.0", "0.5.0"), null);
  assert.match(updateNotice("0.6.0", "0.5.0") ?? "", /physalis 0\.6\.0 est disponible \(tu as 0\.5\.0\).*npm i -g physalis-cli@latest/);
});

test("vérification seulement dans un terminal d'humain, hors CI", () => {
  assert.equal(updateCheckEnabled({}, true), true);
  assert.equal(updateCheckEnabled({}, false), false, "tube, script, démon");
  assert.equal(updateCheckEnabled({ CI: "true" }, true), false);
  assert.equal(updateCheckEnabled({ CI: "false" }, true), true);
  assert.equal(updateCheckEnabled({ PHYSALIS_NO_UPDATE_CHECK: "1" }, true), false);
  assert.equal(updateCheckEnabled({ HERMES_AGENT: "true" }, true), false, "agent IA");
  assert.equal(updateCheckEnabled({ CLAUDECODE: "1" }, true), false, "agent IA");
});
