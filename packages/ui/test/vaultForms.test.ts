import assert from "node:assert/strict";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";
import {
  validateDuressEnable,
  validatePasswordChange,
  vaultCommandError,
  vaultFormProblemMessage,
} from "../src/vaultForms.ts";

const t = STRINGS.en;

test("validatePasswordChange rejects a new password under 8 characters", () => {
  assert.equal(
    validatePasswordChange({
      currentPassword: "eight8888",
      newPassword: "seven77",
      confirmPassword: "seven77",
    }),
    "tooShort",
  );
});

test("validatePasswordChange rejects a confirmation mismatch", () => {
  assert.equal(
    validatePasswordChange({
      currentPassword: "eight8888",
      newPassword: "newpass88",
      confirmPassword: "newpass99",
    }),
    "mismatch",
  );
});

test("validatePasswordChange accepts a valid change", () => {
  assert.equal(
    validatePasswordChange({
      currentPassword: "eight8888",
      newPassword: "newpass88",
      confirmPassword: "newpass88",
    }),
    null,
  );
});

test("validateDuressEnable rejects a duress password equal to the normal one", () => {
  assert.equal(
    validateDuressEnable({
      password: "eight8888",
      duressPassword: "eight8888",
      confirmPassword: "eight8888",
    }),
    "sameAsPassword",
  );
});

test("validateDuressEnable rejects short or mismatched entries and accepts a valid one", () => {
  assert.equal(
    validateDuressEnable({
      password: "eight8888",
      duressPassword: "short",
      confirmPassword: "short",
    }),
    "tooShort",
  );
  assert.equal(
    validateDuressEnable({
      password: "eight8888",
      duressPassword: "duress88",
      confirmPassword: "duress99",
    }),
    "mismatch",
  );
  assert.equal(
    validateDuressEnable({
      password: "eight8888",
      duressPassword: "duress88",
      confirmPassword: "duress88",
    }),
    null,
  );
});

test("vaultCommandError maps AUTH_FAILED, INVALID_INPUT and everything else", () => {
  assert.equal(vaultCommandError({ code: "AUTH_FAILED" }, t), t.settings.wrongPassword);
  assert.equal(
    vaultCommandError({ code: "INVALID_INPUT" }, t),
    t.settings.invalidPassword,
  );
  assert.equal(vaultCommandError({ code: "INTERNAL" }, t), t.settings.actionFailed);
});

test("vaultFormProblemMessage maps each problem to its copy", () => {
  assert.equal(vaultFormProblemMessage("tooShort", t), t.settings.invalidPassword);
  assert.equal(vaultFormProblemMessage("mismatch", t), t.settings.passwordMismatch);
  assert.equal(
    vaultFormProblemMessage("sameAsPassword", t),
    t.settings.duressSameAsPassword,
  );
});

// P3-1: length is counted in Unicode scalars like the core's chars().count(),
// not UTF-16 units. Four emoji are 8 code units but only 4 characters.
test("password length counts scalars, not UTF-16 units", () => {
  const fourEmoji = "🔐🔑🧩🚀";
  const eightEmoji = "🔐🔑🧩🚀🌍🎯🔥💎";
  assert.equal(fourEmoji.length, 8, "the fixture is 8 UTF-16 units");
  assert.equal(Array.from(fourEmoji).length, 4);

  const change = (next: string) =>
    validatePasswordChange({
      currentPassword: "eight8888",
      newPassword: next,
      confirmPassword: next,
    });
  const duress = (next: string) =>
    validateDuressEnable({
      password: "eight8888",
      duressPassword: next,
      confirmPassword: next,
    });

  assert.equal(change(fourEmoji), "tooShort");
  assert.equal(change(eightEmoji), null);
  assert.equal(duress(fourEmoji), "tooShort");
  assert.equal(duress(eightEmoji), null);
});

