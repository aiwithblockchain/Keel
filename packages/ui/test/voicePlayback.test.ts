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

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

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
  assert.match(chatScreen, /if \(downloading\) \{\s*return;\s*\}/);
  assert.match(chatScreen, /disabled=\{blocked\}/);
  assert.doesNotMatch(chatScreen, /disabled=\{downloading \|\| blocked\}/);
});

test("held voice preview guards repeat taps and resets buffering state", () => {
  const previewStop = slice(
    chatScreen,
    "function stopVoicePreview()",
    "function toggleVoicePreview()",
  );
  const previewToggle = slice(
    chatScreen,
    "function toggleVoicePreview()",
    "async function discardHeldVoice",
  );
  assert.match(chatScreen, /const \[voicePreviewPending, setVoicePreviewPending\] = useState\(false\);/);
  assert.match(chatScreen, /const voicePreviewPendingRef = useRef\(false\);/);
  const guardAt = previewToggle.indexOf("voicePreviewPendingRef.current");
  const playAt = previewToggle.indexOf("audio.play()");
  assert.ok(guardAt >= 0 && guardAt < playAt);
  assert.match(
    previewToggle,
    /if \(voiceSendPendingRef\.current \|\| voicePreviewPendingRef\.current\) \{\s*return;\s*\}/,
  );
  const pendingSet = previewToggle.indexOf("voicePreviewPendingRef.current = true;");
  assert.ok(pendingSet > guardAt && pendingSet < playAt);
  assert.match(
    previewToggle,
    /voicePreviewPendingRef\.current = true;\s*setVoicePreviewPending\(true\);\s*setVoicePreviewPlaying\(true\);/,
  );
  assert.equal((previewToggle.match(/audio\.play\(\)/g) ?? []).length, 1);
  assert.match(previewToggle, /audio\.onplaying = confirmPlaying;/);
  assert.match(
    previewToggle,
    /const confirmPlaying = \(\) => \{[\s\S]*?voicePreviewPendingRef\.current = false;[\s\S]*?setVoicePreviewPending\(false\);[\s\S]*?setVoicePreviewPlaying\(true\);/,
  );
  assert.match(previewToggle, /audio\.onerror = failPreview;/);
  assert.match(
    previewToggle,
    /const failPreview = \(\) => \{[\s\S]*?stopVoicePreview\(\);[\s\S]*?setSendError\(t\.chat\.voicePlaybackFailed\);/,
  );
  assert.match(previewToggle, /audio\.play\(\)\.then\(confirmPlaying, failPreview\)/);
  assert.match(previewToggle, /\} catch \{\s*failPreview\(\);\s*\}/);
  assert.match(
    previewStop,
    /voicePreviewPendingRef\.current = false;\s*setVoicePreviewPending\(false\);\s*setVoicePreviewPlaying\(false\);/,
  );
  assert.match(
    previewStop,
    /audio\.onplaying = null;\s*audio\.onended = null;\s*audio\.onerror = null;\s*audio\.pause\(\);/,
  );
  assert.match(previewStop, /voicePreviewAudio\.current = null;/);
  const cleanup = slice(
    chatScreen,
    "// A held voice draft may still be playing",
    "// Escape, initial focus",
  );
  assert.match(
    cleanup,
    /audio\.onplaying = null;\s*audio\.onended = null;\s*audio\.onerror = null;\s*audio\.pause\(\);/,
  );
  assert.match(cleanup, /voicePreviewPendingRef\.current = false;/);
  const draftUi = slice(chatScreen, "{heldVoice ? (", "{recording ? (");
  assert.match(draftUi, /disabled=\{voiceSendPending \|\| voicePreviewPending\}/);
  assert.match(draftUi, /aria-busy=\{voicePreviewPending \? true : undefined\}/);
  assert.match(
    draftUi,
    /\{voicePreviewPending \? \(\s*<span className="msg-voice-spin" aria-hidden="true" \/>/,
  );
});

test("sendHeldVoice is single-flight across the gate and keeps refused drafts", () => {
  const send = slice(
    chatScreen,
    "async function sendHeldVoice()",
    "async function sendImageDraft",
  );
  const discard = slice(
    chatScreen,
    "async function discardHeldVoice()",
    "async function sendHeldVoice()",
  );
  assert.match(chatScreen, /const \[voiceSendPending, setVoiceSendPending\] = useState\(false\);/);
  assert.match(chatScreen, /const voiceSendPendingRef = useRef\(false\);/);
  assert.match(
    send,
    /^async function sendHeldVoice\(\) \{\s*if \(!online\) \{\s*return;\s*\}\s*if \(voiceSendPendingRef\.current\) \{\s*return;\s*\}/,
  );
  assert.match(discard, /if \(voiceSendPendingRef\.current\) \{\s*return;\s*\}/);
  const pendingSet = send.indexOf("voiceSendPendingRef.current = true;");
  const gate = send.indexOf("await mediaGateAllows()");
  const clipAt = send.indexOf("const clip = heldVoice;");
  assert.ok(pendingSet >= 0 && pendingSet < gate);
  assert.ok(clipAt > pendingSet && clipAt < gate);
  assert.match(send, /voiceSendPendingRef\.current = true;\s*setVoiceSendPending\(true\);/);
  const refusal = slice(
    send,
    "if (!(await mediaGateAllows()))",
    "if (heldVoiceRef.current",
  );
  assert.match(refusal, /return;/);
  assert.doesNotMatch(refusal, /setHeldVoice|voiceSendFailed|enqueueVoice/);
  const afterGate = slice(
    send,
    "if (heldVoiceRef.current",
    "enqueueVoice(",
  );
  assert.match(
    afterGate,
    /if \(heldVoiceRef\.current !== clip \|\| !onlineRef\.current\) \{\s*return;\s*\}/,
  );
  assert.ok(send.indexOf("setHeldVoice(null)") > gate);
  assert.equal((send.match(/enqueueVoice\(/g) ?? []).length, 1);
  assert.match(
    send,
    /\} finally \{\s*voiceSendPendingRef\.current = false;\s*if \(mounted\.current\) \{\s*setVoiceSendPending\(false\);\s*\}\s*\}/,
  );
  assert.match(send, /setSendError\(t\.chat\.voiceSendFailed\)/);
  const draftUi = slice(chatScreen, "{heldVoice ? (", "{recording ? (");
  assert.match(draftUi, /disabled=\{locked \|\| !online \|\| voiceSendPending\}/);
  assert.match(draftUi, /aria-busy=\{voiceSendPending \? true : undefined\}/);
  assert.match(draftUi, /disabled=\{voiceSendPending\}/);
});
