import assert from "node:assert/strict";
import test from "node:test";

import {
  INITIAL_VOICE_ROUTING,
  canEnterPlaying,
  effectiveRoute,
  endPlayback,
  externalDisconnected,
  externalRouteLineKey,
  failPlayback,
  isActivePhase,
  isSpeakerMuted,
  mutedHintKey,
  pausePlayback,
  planRouteToggle,
  resolveRouteApply,
  resumePlayback,
  routeToggleLabelKey,
  routeTogglePressed,
  routeToggleTarget,
  shouldEnableProximity,
  showExternalRouteLine,
  showRouteToggle,
  startAttempt,
  suspendPlayback,
  switchMessage,
  toggleManualRoute,
  interruptionToPaused,
  type VoiceRouteEnv,
} from "../src/voiceRouting.ts";

function env(overrides: Partial<VoiceRouteEnv> = {}): VoiceRouteEnv {
  return {
    supported: true,
    formFactor: "handset",
    hasEarpiece: true,
    hasProximity: true,
    external: "none",
    nearEar: false,
    manualRoute: "default",
    phase: "playing",
    audible: true,
    ...overrides,
  };
}

test("handset default stays on the earpiece near and far", () => {
  for (const phase of ["starting", "playing"] as const) {
    assert.equal(effectiveRoute(env({ phase, nearEar: false })), "earpiece");
    assert.equal(effectiveRoute(env({ phase, nearEar: true })), "earpiece");
  }
});

test("manual speaker uses earpiece at the ear and speaker away from it", () => {
  const far = env({ manualRoute: "speaker", nearEar: false });
  const near = env({ manualRoute: "speaker", nearEar: true });
  assert.equal(effectiveRoute(far), "speaker");
  assert.equal(effectiveRoute(near), "earpiece");
  // Leaving the ear again restores the user's speaker choice.
  assert.equal(effectiveRoute({ ...near, nearEar: false }), "speaker");
});

test("external audio wins over form factor, manual route and proximity", () => {
  for (const external of ["wired", "bluetooth", "car"] as const) {
    for (const overrides of [
      { manualRoute: "speaker" as const, nearEar: true },
      { manualRoute: "default" as const, nearEar: false },
      { formFactor: "tablet" as const, hasEarpiece: false },
      { formFactor: "desktop-web" as const, hasEarpiece: false },
      { supported: false },
    ]) {
      assert.equal(
        effectiveRoute(env({ external, ...overrides })),
        "external",
        `${external} ${JSON.stringify(overrides)}`,
      );
    }
  }
});

test("devices without an earpiece or route support play on speaker", () => {
  for (const overrides of [
    { formFactor: "tablet" as const, hasEarpiece: false },
    { formFactor: "desktop-web" as const, hasEarpiece: false },
    { formFactor: "handset" as const, hasEarpiece: false },
    { supported: false },
  ]) {
    for (const manualRoute of ["default", "speaker"] as const) {
      assert.equal(
        effectiveRoute(env({ ...overrides, manualRoute })),
        "speaker",
        JSON.stringify({ overrides, manualRoute }),
      );
    }
  }
});

test("unsupported route control hides the toggle and proximity fallback", () => {
  const unsupported = env({ supported: false, phase: "starting" });
  assert.equal(effectiveRoute(unsupported), "speaker");
  assert.equal(showRouteToggle(unsupported), false);
  assert.equal(shouldEnableProximity(unsupported), false);
  const plan = planRouteToggle(unsupported, { manualRoute: "default" });
  assert.deepEqual(plan.state, { manualRoute: "default" });
  assert.equal(plan.apply, null);
  assert.equal(plan.hintKey, null);
});

test("no route is held outside starting and playing", () => {
  for (const phase of ["idle", "downloading", "paused", "ended", "failed"] as const) {
    assert.equal(isActivePhase(phase), false);
    assert.equal(effectiveRoute(env({ phase })), null);
    assert.equal(effectiveRoute(env({ phase, manualRoute: "speaker" })), null);
  }
  assert.equal(isActivePhase("starting"), true);
  assert.equal(isActivePhase("playing"), true);
});

test("route toggle visibility follows device, external device and phase", () => {
  assert.equal(showRouteToggle(env({ phase: "starting" })), true);
  assert.equal(showRouteToggle(env({ phase: "playing" })), true);
  for (const phase of ["idle", "downloading", "paused", "ended", "failed"] as const) {
    assert.equal(showRouteToggle(env({ phase })), false, phase);
  }
  assert.equal(showRouteToggle(env({ external: "wired" })), false);
  assert.equal(showRouteToggle(env({ external: "bluetooth" })), false);
  assert.equal(showRouteToggle(env({ external: "car" })), false);
  assert.equal(showRouteToggle(env({ formFactor: "tablet", hasEarpiece: false })), false);
  assert.equal(showRouteToggle(env({ formFactor: "desktop-web", hasEarpiece: false })), false);
  assert.equal(showRouteToggle(env({ hasEarpiece: false })), false);
  assert.equal(showRouteToggle(env({ supported: false })), false);
});

test("external route line shows only while active on an external device", () => {
  for (const external of ["wired", "bluetooth", "car"] as const) {
    assert.equal(showExternalRouteLine(env({ external, phase: "starting" })), true);
    assert.equal(showExternalRouteLine(env({ external, phase: "playing" })), true);
    for (const phase of ["idle", "downloading", "paused", "ended", "failed"] as const) {
      assert.equal(showExternalRouteLine(env({ external, phase })), false);
    }
  }
  assert.equal(showExternalRouteLine(env({ external: "none" })), false);
  // Supported route-capable devices without an earpiece show neither the
  // toggle nor the status line. Without route control the UI still reports
  // the real external device while active.
  for (const overrides of [
    { formFactor: "tablet" as const, hasEarpiece: false },
    { formFactor: "desktop-web" as const, hasEarpiece: false },
    { hasEarpiece: false },
  ]) {
    assert.equal(
      showExternalRouteLine(env({ external: "wired", ...overrides })),
      false,
      JSON.stringify(overrides),
    );
  }
  for (const overrides of [
    { supported: false, formFactor: "handset" as const, hasEarpiece: true },
    { supported: false, formFactor: "tablet" as const, hasEarpiece: false },
    { supported: false },
  ]) {
    assert.equal(
      showExternalRouteLine(env({ external: "wired", ...overrides })),
      true,
      JSON.stringify(overrides),
    );
    assert.equal(
      showExternalRouteLine(
        env({ external: "wired", phase: "idle", ...overrides }),
      ),
      false,
      JSON.stringify(overrides),
    );
    assert.equal(
      showExternalRouteLine(env({ external: "none", ...overrides })),
      false,
      JSON.stringify(overrides),
    );
  }
  assert.equal(externalRouteLineKey("wired"), "chat.playingThroughHeadphones");
  assert.equal(externalRouteLineKey("bluetooth"), "chat.playingThroughBluetooth");
  assert.equal(externalRouteLineKey("car"), "chat.playingThroughBluetooth");
  assert.equal(externalRouteLineKey("none"), null);
});

test("toggle presentation reflects the effective channel and action", () => {
  const earpiece = env({ manualRoute: "default" });
  assert.equal(routeTogglePressed(earpiece), false);
  assert.equal(routeToggleLabelKey(earpiece), "chat.playThroughSpeaker");
  assert.equal(routeToggleTarget(earpiece), "speaker");

  const speaker = env({ manualRoute: "speaker", nearEar: false });
  assert.equal(routeTogglePressed(speaker), true);
  assert.equal(routeToggleLabelKey(speaker), "chat.playThroughEarpiece");
  assert.equal(routeToggleTarget(speaker), "default");

  // Speaker preference heard through the earpiece at the ear: the button
  // presents the temporary earpiece channel; tapping keeps speaker stored.
  const nearEar = env({ manualRoute: "speaker", nearEar: true });
  assert.equal(routeTogglePressed(nearEar), false);
  assert.equal(routeToggleLabelKey(nearEar), "chat.playThroughSpeaker");
  assert.equal(routeToggleTarget(nearEar), "speaker");
});

test("proximity runs on a handset without external audio while active", () => {
  assert.equal(shouldEnableProximity(env({ phase: "starting" })), true);
  assert.equal(shouldEnableProximity(env({ phase: "playing" })), true);
  assert.equal(shouldEnableProximity(env({ external: "wired" })), false);
  assert.equal(shouldEnableProximity(env({ external: "bluetooth" })), false);
  assert.equal(shouldEnableProximity(env({ external: "car" })), false);
  assert.equal(shouldEnableProximity(env({ formFactor: "tablet", hasEarpiece: false })), false);
  assert.equal(shouldEnableProximity(env({ formFactor: "desktop-web", hasEarpiece: false })), false);
  assert.equal(shouldEnableProximity(env({ supported: false })), false);
  assert.equal(shouldEnableProximity(env({ hasEarpiece: false })), false);
  for (const phase of ["idle", "downloading", "paused", "ended", "failed"] as const) {
    assert.equal(shouldEnableProximity(env({ phase })), false, phase);
  }
});

test("manual speaker still enables proximity when a sensor exists", () => {
  for (const phase of ["starting", "playing"] as const) {
    assert.equal(
      shouldEnableProximity(
        env({ phase, manualRoute: "speaker", nearEar: false, hasProximity: true }),
      ),
      true,
    );
    assert.equal(
      shouldEnableProximity(
        env({ phase, manualRoute: "speaker", nearEar: true, hasProximity: true }),
      ),
      true,
    );
  }
});

test("a missing proximity sensor keeps proximity disabled", () => {
  assert.equal(shouldEnableProximity(env({ hasProximity: false })), false);
  assert.equal(
    shouldEnableProximity(
      env({ hasProximity: false, phase: "starting" }),
    ),
    false,
  );
  assert.equal(
    shouldEnableProximity(
      env({ hasProximity: false, manualRoute: "speaker" }),
    ),
    false,
  );
});

test("manual route transitions: start, toggle, pause, resume, and resets", () => {
  const speaker = { manualRoute: "speaker" as const };
  assert.deepEqual(INITIAL_VOICE_ROUTING, { manualRoute: "default" });
  // New attempts (idle unplayed/ended/failed) reset to the default earpiece.
  assert.deepEqual(startAttempt(speaker), { manualRoute: "default" });
  assert.deepEqual(toggleManualRoute(INITIAL_VOICE_ROUTING), { manualRoute: "speaker" });
  assert.deepEqual(toggleManualRoute(speaker), { manualRoute: "default" });
  // Pause keeps the per-message choice; resuming continues with it.
  assert.deepEqual(pausePlayback(speaker), { manualRoute: "speaker" });
  assert.deepEqual(resumePlayback(pausePlayback(speaker)), {
    manualRoute: "speaker",
  });
  assert.deepEqual(resumePlayback(INITIAL_VOICE_ROUTING), {
    manualRoute: "default",
  });
  assert.deepEqual(endPlayback(speaker), { manualRoute: "default" });
  assert.deepEqual(failPlayback(speaker), { manualRoute: "default" });
  assert.deepEqual(suspendPlayback(speaker), { manualRoute: "default" });
  assert.deepEqual(switchMessage(speaker), { manualRoute: "default" });
  // Phone call/other interruption: next resume starts from the default
  // earpiece, not the speaker chosen before the interruption.
  assert.deepEqual(interruptionToPaused(speaker), { manualRoute: "default" });
  assert.deepEqual(resumePlayback(interruptionToPaused(speaker)), {
    manualRoute: "default",
  });
  assert.deepEqual(externalDisconnected(speaker), { manualRoute: "default" });
});

test("a disconnected external device falls back to the earpiece", () => {
  const after = externalDisconnected({ manualRoute: "speaker" });
  assert.equal(
    effectiveRoute(env({ manualRoute: after.manualRoute, external: "none" })),
    "earpiece",
  );
});

test("failed route apply rolls back and returns the failure hint", () => {
  const before = { manualRoute: "default" as const };
  const next = toggleManualRoute(before);
  const failed = resolveRouteApply(before, next, false);
  assert.deepEqual(failed.state, { manualRoute: "default" });
  assert.equal(failed.hintKey, "chat.voiceRouteFailed");
  const applied = resolveRouteApply(before, next, true);
  assert.deepEqual(applied.state, { manualRoute: "speaker" });
  assert.equal(applied.hintKey, null);

  // Speaker -> earpiece failure keeps the speaker choice.
  const speaker = { manualRoute: "speaker" as const };
  const back = toggleManualRoute(speaker);
  const failedBack = resolveRouteApply(speaker, back, false);
  assert.deepEqual(failedBack.state, { manualRoute: "speaker" });
  assert.equal(failedBack.hintKey, "chat.voiceRouteFailed");
});

test("muted speaker output blocks entry to playing and shows the hint", () => {
  const mutedSpeaker = env({ manualRoute: "speaker", audible: false });
  assert.equal(isSpeakerMuted(mutedSpeaker), true);
  assert.equal(canEnterPlaying(mutedSpeaker), false);
  assert.equal(mutedHintKey(mutedSpeaker), "chat.voiceMutedHint");
  // Silent mode never blocks private earpiece or external audio.
  assert.equal(isSpeakerMuted(env({ audible: false })), false);
  assert.equal(canEnterPlaying(env({ audible: false })), true);
  assert.equal(mutedHintKey(env({ audible: false })), null);
  assert.equal(
    isSpeakerMuted(env({ external: "wired", audible: false })),
    false,
  );
  // At the ear, manual speaker is temporarily earpiece: no mute hint; leaving
  // the ear restores speaker and the hint reappears.
  assert.equal(
    isSpeakerMuted(env({ manualRoute: "speaker", nearEar: true, audible: false })),
    false,
  );
  assert.equal(
    isSpeakerMuted(env({ manualRoute: "speaker", nearEar: false, audible: false })),
    true,
  );
  assert.equal(
    isSpeakerMuted(env({ manualRoute: "speaker", audible: true })),
    false,
  );
  // Handset paused/idle never shows the hint (even with speaker stored).
  assert.equal(
    isSpeakerMuted(env({ manualRoute: "speaker", phase: "paused", audible: false })),
    false,
  );
  assert.equal(
    mutedHintKey(env({ manualRoute: "speaker", phase: "paused", audible: false })),
    null,
  );
  assert.equal(isSpeakerMuted(env({ phase: "idle", audible: false })), false);
  // Cold-start speaker-only devices (tablet/desktop/no earpiece) show the hint
  // while idle; active speaker-only devices keep showing it.
  assert.equal(
    isSpeakerMuted(
      env({ formFactor: "tablet", hasEarpiece: false, phase: "idle", audible: false }),
    ),
    true,
  );
  assert.equal(
    mutedHintKey(
      env({ formFactor: "desktop-web", hasEarpiece: false, phase: "idle", audible: false }),
    ),
    "chat.voiceMutedHint",
  );
  assert.equal(
    isSpeakerMuted(
      env({ formFactor: "tablet", hasEarpiece: false, phase: "idle", audible: true }),
    ),
    false,
  );
  // Without route control the device is speaker-only even when it reports a
  // handset form factor and earpiece, so the idle cold-start hint still shows.
  assert.equal(
    isSpeakerMuted(
      env({
        supported: false,
        formFactor: "handset",
        hasEarpiece: true,
        phase: "idle",
        audible: false,
      }),
    ),
    true,
  );
  assert.equal(
    isSpeakerMuted(
      env({
        supported: false,
        formFactor: "handset",
        hasEarpiece: true,
        phase: "idle",
        external: "wired",
        audible: false,
      }),
    ),
    false,
  );
  assert.equal(
    isSpeakerMuted(
      env({
        supported: false,
        formFactor: "handset",
        hasEarpiece: true,
        phase: "idle",
        audible: true,
      }),
    ),
    false,
  );
  assert.equal(
    isSpeakerMuted(
      env({
        supported: false,
        formFactor: "handset",
        hasEarpiece: true,
        phase: "playing",
        audible: false,
      }),
    ),
    true,
  );
});

test("tapping the toggle toward a muted speaker is blocked with the hint", () => {
  const mutedEarpiece = env({ audible: false });
  const blocked = planRouteToggle(mutedEarpiece, { manualRoute: "default" });
  assert.deepEqual(blocked.state, { manualRoute: "default" });
  assert.equal(blocked.apply, null);
  assert.equal(blocked.hintKey, "chat.voiceMutedHint");

  // Audible earpiece -> speaker applies.
  const toSpeaker = planRouteToggle(env({ audible: true }), {
    manualRoute: "default",
  });
  assert.deepEqual(toSpeaker.state, { manualRoute: "speaker" });
  assert.equal(toSpeaker.apply, "speaker");
  assert.equal(toSpeaker.hintKey, null);

  // Speaker -> earpiece always applies and clears the hint, even when muted.
  const toEarpiece = planRouteToggle(
    env({ manualRoute: "speaker", audible: false }),
    { manualRoute: "speaker" },
  );
  assert.deepEqual(toEarpiece.state, { manualRoute: "default" });
  assert.equal(toEarpiece.apply, "earpiece");
  assert.equal(toEarpiece.hintKey, null);

  // Speaker stored while temporarily earpiece at the ear: no-op.
  const atEar = planRouteToggle(
    env({ manualRoute: "speaker", nearEar: true, audible: true }),
    { manualRoute: "speaker" },
  );
  assert.deepEqual(atEar.state, { manualRoute: "speaker" });
  assert.equal(atEar.apply, null);
  assert.equal(atEar.hintKey, null);

  // At the ear with default stored: unreachable tap, stays a no-op.
  const defaultAtEar = planRouteToggle(
    env({ manualRoute: "default", nearEar: true, audible: true }),
    { manualRoute: "default" },
  );
  assert.deepEqual(defaultAtEar.state, { manualRoute: "default" });
  assert.equal(defaultAtEar.apply, null);
  assert.equal(defaultAtEar.hintKey, null);
});

test("planRouteToggle is a no-op when the toggle is hidden", () => {
  for (const hidden of [
    env({ external: "wired" }),
    env({ external: "bluetooth" }),
    env({ external: "car" }),
    env({ formFactor: "tablet", hasEarpiece: false }),
    env({ formFactor: "desktop-web", hasEarpiece: false }),
    env({ hasEarpiece: false }),
    env({ supported: false }),
    env({ phase: "idle" }),
    env({ phase: "paused" }),
    env({ phase: "ended" }),
    env({ phase: "failed" }),
    env({ phase: "downloading" }),
  ]) {
    const state = { manualRoute: "speaker" as const };
    const plan = planRouteToggle(hidden, state);
    assert.deepEqual(plan.state, { manualRoute: "speaker" });
    assert.equal(plan.apply, null);
    assert.equal(plan.hintKey, null);
  }
});
