import { test } from "node:test";
import assert from "node:assert/strict";
import { envPrefix, formatAccounts } from "./accounts.js";

const acc = (name: string, username: string, password: string) => ({
  name,
  username,
  password,
  tags: [],
  url: null,
});

test("json : un objet par compte, name/username/password seulement", () => {
  const out = JSON.parse(formatAccounts([acc("Admin", "admin@x.fr", "p1"), acc("CR", "cr@x.fr", "p2")], "json"));
  assert.deepEqual(out, [
    { name: "Admin", username: "admin@x.fr", password: "p1" },
    { name: "CR", username: "cr@x.fr", password: "p2" },
  ]);
});

test("env : préfixe en majuscules sans accents, valeurs échappées", () => {
  assert.equal(envPrefix("Détenteur"), "DETENTEUR");
  assert.equal(envPrefix("Admin démo #2"), "ADMIN_DEMO_2");
  assert.equal(envPrefix("2FA user"), "ACCOUNT_2FA_USER");
  assert.equal(envPrefix("***"), "ACCOUNT");
  assert.equal(
    formatAccounts([acc("ODT", "odt@x.fr", 'a"b\\c')], "env"),
    'ODT_USERNAME="odt@x.fr"\nODT_PASSWORD="a\\"b\\\\c"\n',
  );
});

test("env : deux noms identiques une fois normalisés ne s'écrasent pas", () => {
  const out = formatAccounts([acc("Admin", "a", "1"), acc("admin", "b", "2")], "env");
  assert.match(out, /^ADMIN_USERNAME="a"$/m);
  assert.match(out, /^ADMIN_2_USERNAME="b"$/m);
});
