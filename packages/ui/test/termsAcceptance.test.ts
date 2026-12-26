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

test("the contract version stays at 1 during development", () => {
  // 2026-12-26: development builds keep TERMS_VERSION=1; it will be raised
  // to 2 together with the next release acceptance.
  assert.equal(TERMS_VERSION, 1);
});

test("a future version bump re-gates older acceptance through the existing gate", () => {
  // The generic 1→2 re-acceptance logic stays covered even while the bundled
  // constant remains at 1.
  const legacy = { currentVersion: 2, acceptedVersion: 1 };
  assert.equal(termsGateVisible(legacy), true);
  assert.equal(termsAlreadyAccepted(legacy), false);

  const current = {
    currentVersion: 2,
    acceptedVersion: 2,
    acceptedAt: 1_700_000_000_000,
  };
  assert.equal(termsGateVisible(current), false);
  assert.equal(termsAlreadyAccepted(current), true);
});

test("the dev kernel enforces the bundled terms version constant", async () => {
  const { createDevCoreClient } = await import("../src/devCoreClient.ts");
  const core = createDevCoreClient();
  const before = await core.termsStatus();
  assert.equal(before.currentVersion, TERMS_VERSION);
  assert.equal(before.currentVersion, 1);
  assert.equal(before.acceptedVersion, undefined);
  await assert.rejects(
    core.termsAccept({ version: TERMS_VERSION + 1 }),
    (failure) => (failure as { code?: string }).code === "INVALID_INPUT",
  );
  const after = await core.termsAccept({ version: TERMS_VERSION });
  assert.equal(after.acceptedVersion, 1);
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

test("the gate traps focus through the shared dialog hook and cannot dismiss", () => {
  const gate = readFileSync(
    new URL("../src/TermsGate.tsx", import.meta.url),
    "utf8",
  );
  assert.match(gate, /useDialogFocus\(true, dialogRef/);
  // The system back button is swallowed while the gate is mounted.
  assert.match(gate, /usePlatform\(\)/);
  assert.match(
    gate,
    /useEffect\(\(\) => platform\.subscribeBackButton\(\(\) => true\), \[platform\]\)/,
  );
  assert.match(gate, /role="dialog"/);
  assert.match(gate, /aria-modal="true"/);
  assert.match(gate, /aria-label=\{t\.terms\.title\}/);
  // Both the dialog and the accept button expose busy state, and both exits
  // disable while the write is in flight.
  assert.equal(
    (gate.match(/aria-busy=\{busy \? "true" : "false"\}/g) ?? []).length,
    2,
  );
  assert.equal((gate.match(/disabled=\{busy\}/g) ?? []).length, 2);
  // The exit order stays Accept then Export/Delete through the shared map.
  assert.match(gate, /TERMS_GATE_EXITS\.map/);
  assert.ok(
    gate.indexOf('className="terms-primary"') <
      gate.indexOf('className="terms-secondary"'),
  );
  // Failed acceptance stays announced and refocuses Accept if focus was lost.
  assert.match(gate, /role="alert"/);
  assert.match(gate, /acceptRef\.current\.focus\(\)/);
  // Redesigned chrome reuses the shared brand and new version labels.
  assert.match(gate, /t\.brand/);
  assert.match(gate, /t\.terms\.versionAccepted/);
  assert.match(gate, /t\.terms\.versionCurrent/);
  assert.match(gate, /acceptedVersion \?\? 0/);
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
    assert.ok(t.terms.versionAccepted.length > 0);
    assert.ok(t.terms.versionCurrent.length > 0);
    assert.ok(t.terms.version(1, 2).length > 0);
    assert.ok(t.terms.accept.length > 0);
    assert.ok(t.terms.accepting.length > 0);
    assert.ok(t.terms.acceptFailed.length > 0);
    assert.ok(t.terms.exportDelete.length > 0);
  }
  assert.equal(STRINGS.en.terms.versionAccepted, "Accepted version");
  assert.equal(STRINGS.en.terms.versionCurrent, "Current version");
  assert.equal(STRINGS.en.terms.accept, "Accept and continue");
  assert.equal(STRINGS["zh-Hans"].terms.versionAccepted, "已接受版本");
  assert.equal(STRINGS["zh-Hans"].terms.versionCurrent, "当前版本");
  assert.equal(STRINGS["zh-Hans"].terms.accept, "接受并继续");
});
