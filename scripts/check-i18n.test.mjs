import test from "node:test";
import assert from "node:assert/strict";
import { localeErrors } from "./check-i18n.mjs";

test("translations may reorder keys and use non-ASCII text", () => {
  const ref = { title: "Title", save: "Save" };
  assert.deepEqual(localeErrors(ref, { save: "Guardar", title: "Título" }), []);
});

test("missing, blank and non-string values are reported before extra keys", () => {
  const ref = { missing: "Missing", blank: "Blank", invalid: "Invalid", ok: "OK" };
  const data = { z: "Z", blank: " \t\n", invalid: null, ok: "OK", a: "A" };
  assert.deepEqual(localeErrors(ref, data), [
    'missing or empty key "blank"',
    'missing or empty key "invalid"',
    'missing or empty key "missing"',
    'extra unknown key "a"',
    'extra unknown key "z"',
  ]);
});

test("the reference locale itself must contain non-empty strings", () => {
  const ref = { empty: "", number: 1 };
  assert.deepEqual(localeErrors(ref, ref), [
    'missing or empty key "empty"',
    'missing or empty key "number"',
  ]);
});
