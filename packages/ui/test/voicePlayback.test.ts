import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);

const voiceStart = chatScreen.indexOf("function VoicePlayer(");
assert.notEqual(voiceStart, -1, "missing VoicePlayer");
const voice = chatScreen.slice(voiceStart);

test("an interrupted play() never reports a load failure", () => {
  // Interruption is recognised by name and returns before reportFailure().
  const guard = voice.indexOf("isInterruptedPlay(error)");
  const report = voice.indexOf("reportFailure();", guard);
  assert.notEqual(guard, -1, "missing AbortError guard");
  assert.ok(report > guard, "interruption check precedes reportFailure");
  const between = voice.slice(guard, report);
  assert.match(between, /return;/);
  assert.match(voice, /\.name === "AbortError"/);
  // play() rejections only enter through the guarded helper.
  assert.doesNotMatch(voice, /\.catch\(reportFailure\)/);
  assert.match(voice, /audio\.play\(\)\.then\(/);
});

test("taps while play() is pending are ignored, playing stays pausable", () => {
  const toggleStart = voice.indexOf("function toggle()");
  const toggle = voice.slice(toggleStart, voice.indexOf("return (", toggleStart));
  const playingBranch = toggle.indexOf('if (status === "playing")');
  const pendingGate = toggle.indexOf("if (playPending.current)");
  assert.notEqual(playingBranch, -1, "missing playing pause branch");
  assert.notEqual(pendingGate, -1, "missing pending-play guard");
  // Pausing wins over the pending guard: once playing, a tap always pauses.
  assert.ok(playingBranch < pendingGate);
  assert.match(toggle.slice(playingBranch, pendingGate), /audio\.pause\(\)/);
  assert.match(toggle.slice(pendingGate), /return;/);
  assert.match(voice, /playPending\.current = true;/);
  assert.match(voice, /onPlay=\{\(\) => \{[\s\S]*?playPending\.current = false;[\s\S]*?setStatus\("playing"\);/);
  // Recording blocks playback through the same disabled control.
  assert.match(voice, /disabled=\{starting \|\| blocked\}/);
  assert.match(voice, /t\.chat\.pause/);
});

test("auto play, ended replay and download gating stay intact", () => {
  assert.match(voice, /if \(!autoPlay\) \{[\s\S]*?startPlayback\(audio\);/);
  assert.match(voice, /status === "ended" \|\| audio\.ended/);
  assert.match(voice, /audio\.currentTime = 0;/);
  assert.match(voice, /status === "ended" \? \(?\s*"↻"/);
  assert.match(chatScreen, /aria-busy=\{downloading \? true : undefined\}/);
  assert.match(chatScreen, /disabled=\{downloading \|\| blocked\}/);
});
