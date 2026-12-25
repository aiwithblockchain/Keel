import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { TERMS_VERSION } from "@keel/contracts";

import { STRINGS } from "../src/i18n.ts";
import {
  INITIAL_CONSENT,
  TERMS_GATE_EXITS,
  canEnterFlow,
  consentNext,
  gateOpenAfterConsent,
  termsAlreadyAccepted,
  termsGateVisible,
} from "../src/terms.ts";

test("an older record gates; a current or missing one does not", () => {
  // Missing record (grandfathered upgrade path) and no status at all.
  assert.equal(termsGateVisible(undefined), false);
  assert.equal(termsGateVisible({ currentVersion: 2 }), false);
  // Equal, older and newer records.
  assert.equal(
    termsGateVisible({ currentVersion: 2, acceptedVersion: 2 }),
    false,
  );
  assert.equal(
    termsGateVisible({ currentVersion: 2, acceptedVersion: 1 }),
    true,
  );
  assert.equal(
    termsGateVisible({ currentVersion: 2, acceptedVersion: 3 }),
    false,
  );
});

test("the gate's only exits are accept and export-delete", () => {
  assert.deepEqual([...TERMS_GATE_EXITS], ["accept", "exportDelete"]);
});

test("the flow stays blocked until the write is recorded", () => {
  // Initially closed: create/import cannot start.
  assert.equal(canEnterFlow(INITIAL_CONSENT), false);
  // In flight: still closed (a tap must not race the write).
  const writing = consentNext(INITIAL_CONSENT, "start");
  assert.equal(writing.busy, true);
  assert.equal(writing.accepted, false);
  assert.equal(canEnterFlow(writing), false);
  // A second start while in flight changes nothing.
  assert.deepEqual(consentNext(writing, "start"), writing);
  // Recorded: the flow opens.
  const recorded = consentNext(writing, "ok");
  assert.equal(recorded.accepted, true);
  assert.equal(canEnterFlow(recorded), true);
});

test("a failed acceptance stays on the page and keeps the flow closed", () => {
  const failed = consentNext(consentNext(INITIAL_CONSENT, "start"), "failed");
  assert.equal(failed.accepted, false);
  assert.equal(failed.failed, true);
  assert.equal(failed.busy, false);
  assert.equal(canEnterFlow(failed), false);
  // Unchecking returns to the initial closed state.
  assert.deepEqual(
    consentNext(consentNext(writing(), "ok"), "reset"),
    INITIAL_CONSENT,
  );
  function writing() {
    return consentNext(INITIAL_CONSENT, "start");
  }
});

test("a successful acceptance closes the consent gate modal", () => {
  // The modal follows the record: once accepted it is closed, whether it was
  // recorded through the gate button or the checkbox underneath.
  assert.equal(gateOpenAfterConsent(true, true), false);
  assert.equal(gateOpenAfterConsent(false, true), false);
  // While not accepted it keeps whatever the page decided.
  assert.equal(gateOpenAfterConsent(true, false), true);
  assert.equal(gateOpenAfterConsent(false, false), false);
  // Wiring: Onboarding applies the rule on every consent change.
  const onboarding = readFileSync(
    new URL("../src/Onboarding.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    onboarding,
    /setGateOpen\(\(open\) => gateOpenAfterConsent\(open, consent\.accepted\)\)/,
  );
});

test("a current installation record presets the onboarding checkbox", () => {
  // Only a real, current record counts: missing, grandfathered and older
  // records keep the box unchecked.
  assert.equal(termsAlreadyAccepted(undefined), false);
  assert.equal(termsAlreadyAccepted(null), false);
  assert.equal(termsAlreadyAccepted({ currentVersion: 2 }), false);
  assert.equal(
    termsAlreadyAccepted({ currentVersion: 2, acceptedVersion: 1 }),
    false,
  );
  assert.equal(
    termsAlreadyAccepted({ currentVersion: 2, acceptedVersion: 2 }),
    true,
  );
  assert.equal(
    termsAlreadyAccepted({ currentVersion: 2, acceptedVersion: 3 }),
    true,
  );
  // Wiring: the root hands the record down, and the page presets through the
  // same tested consent machine the checkbox reads.
  const app = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  assert.match(app, /termsStatus=\{termsRecord\}/);
  const onboarding = readFileSync(
    new URL("../src/Onboarding.tsx", import.meta.url),
    "utf8",
  );
  assert.match(onboarding, /termsAlreadyAccepted\(termsStatus\)/);
  assert.match(
    onboarding,
    /if \(presetAccepted\) \{\s*dispatchConsent\("ok"\);\s*\}/,
  );
});

test("the contract version is the bundled report-simplification version", () => {
  assert.equal(TERMS_VERSION, 2);
});

test("an installation that accepted v1 is gated after the v2 bump until it re-accepts", async () => {
  // The bundled bump from v1 to v2 must re-prompt existing installs through
  // the existing gate and leave the app usable once v2 is accepted.
  const legacy = { currentVersion: TERMS_VERSION, acceptedVersion: 1 };
  assert.equal(termsGateVisible(legacy), true);
  assert.equal(termsAlreadyAccepted(legacy), false);

  const current = {
    currentVersion: TERMS_VERSION,
    acceptedVersion: TERMS_VERSION,
    acceptedAt: 1_700_000_000_000,
  };
  assert.equal(termsGateVisible(current), false);
  assert.equal(termsAlreadyAccepted(current), true);

  // The dev kernel mirrors the same accept path: v1 is rejected, v2 lands.
  const { createDevCoreClient } = await import("../src/devCoreClient.ts");
  const core = createDevCoreClient();
  const before = await core.termsStatus();
  assert.equal(before.currentVersion, 2);
  assert.equal(before.acceptedVersion, undefined);
  await assert.rejects(
    core.termsAccept({ version: 1 }),
    (failure) => (failure as { code?: string }).code === "INVALID_INPUT",
  );
  const after = await core.termsAccept({ version: TERMS_VERSION });
  assert.equal(after.acceptedVersion, 2);
  assert.equal(termsGateVisible(after), false);
  assert.equal(termsAlreadyAccepted(after), true);
});

test("the onboarding checkbox drives the tested consent machine", () => {
  // Wiring only: the behavior itself is covered by the consent state tests.
  const onboarding = readFileSync(
    new URL("../src/Onboarding.tsx", import.meta.url),
    "utf8",
  );
  assert.match(onboarding, /useReducer\(consentNext, INITIAL_CONSENT\)/);
  assert.match(onboarding, /canEnterFlow\(consent\)/);
  // A second tap joins the in-flight write instead of stalling.
  assert.match(onboarding, /acceptanceRun\.current/);
  assert.match(onboarding, /await acceptTerms\(\{ version: TERMS_VERSION \}\)/);
  // The gate traps focus through the shared dialog hook and cannot dismiss.
  const gate = readFileSync(
    new URL("../src/TermsGate.tsx", import.meta.url),
    "utf8",
  );
  assert.match(gate, /useDialogFocus\(true, dialogRef/);
});

test("the gate lifts only after the accepted record lands", () => {
  const app = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  const acceptAt = app.indexOf("await core.termsAccept");
  assert.ok(acceptAt > 0, "the gate calls the kernel accept");
  const setAt = app.indexOf("setTermsRecord(", acceptAt);
  assert.ok(
    setAt > acceptAt,
    "the gate record is lifted only after the awaited accept",
  );
  // The refusal exit mounts the existing deletion page, not a fake action.
  assert.match(app, /<AccountDeletionPage/);
  assert.match(app, /backRef=\{termsDeleteBackRef\}/);
  assert.match(app, /onExportAndDelete=\{\(\) => setTermsDeleteOpen\(true\)\}/);
  // Erasure goes through the same reset the tabs path uses.
  assert.match(app, /onDone=\{resetAfterErase\}/);
  assert.match(app, /onAccountDeleted=\{resetAfterErase\}/);
});

test("the 17+ and CSAM notices stay where they were", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    assert.ok(STRINGS[locale].onboarding.age.length > 0);
    const community = STRINGS[locale].onboarding.docs.community;
    assert.ok(
      community.blocks.some(
        (block) =>
          (block.kind === "paragraph" || block.kind === "heading") &&
          /CSAM/.test(block.text),
      ),
    );
  }
});

test("every new label exists in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    assert.ok(t.onboarding.consent.acceptFailed.length > 0);
    assert.ok(t.onboarding.importStep.emptyError.length > 0);
    assert.ok(t.terms.title.length > 0);
    assert.ok(t.terms.body.length > 0);
    assert.ok(t.terms.version(1, 2).length > 0);
    assert.ok(t.terms.accept.length > 0);
    assert.ok(t.terms.accepting.length > 0);
    assert.ok(t.terms.acceptFailed.length > 0);
    assert.ok(t.terms.exportDelete.length > 0);
  }
});
