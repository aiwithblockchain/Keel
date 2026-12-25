import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

const chatScreen = read("ChatScreen.tsx");
const keelApp = read("KeelApp.tsx");
const accountDeletion = read("AccountDeletionPage.tsx");
const styles = read("styles.css");

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

const voicePlayerStart = chatScreen.indexOf("function VoicePlayer(");
assert.notEqual(voicePlayerStart, -1, "missing VoicePlayer");
const incomingStart = chatScreen.indexOf("function IncomingVoice(");
assert.notEqual(incomingStart, -1, "missing IncomingVoice");
const voice = chatScreen.slice(voicePlayerStart);
const incoming = chatScreen.slice(incomingStart, voicePlayerStart);
const chatScreenComponent = chatScreen.slice(0, chatScreen.indexOf("function isDocumentVisible("));

test("ChatScreen owns one controller with lifecycle callbacks and cleanup", () => {
  assert.match(chatScreenComponent, /createVoiceRouteSession\(platform, \{/);
  assert.match(
    chatScreenComponent,
    /onPauseRequested: \(\) => \{[\s\S]*?owner\.pauseKeep\(\);/,
  );
  assert.match(
    chatScreenComponent,
    /onSuspended: \(\) => stopActiveVoiceRef\.current\(\)/,
  );
  assert.match(
    chatScreenComponent,
    /onHint: \(key\) => showVoiceHintRef\.current\(key\)/,
  );
  const lifecycle = slice(
    chatScreenComponent,
    "// Voice controller lifecycle:",
    "// Opening the contact page",
  );
  assert.match(lifecycle, /void session\.start\(\);/);
  assert.match(lifecycle, /stopActiveVoiceEverywhere\(\);/);
  assert.match(lifecycle, /session\.dispose\(\);/);
  // Screen-level transient hint clears itself and on any tap.
  assert.match(chatScreenComponent, /setTimeout\(\(\) => \{[\s\S]*?setVoiceHintKey\(null\);\s*\}, 2000\);/);
  assert.match(chatScreenComponent, /<VoiceUiContext\.Provider value=\{voiceUi\}>/);
});

test("background, locks and recording stop playback without auto-resume", () => {
  const appState = slice(
    chatScreenComponent,
    "platform.subscribeAppState((state) => {",
    "}, [platform, refreshMessages, refreshPeerProfile, probeReachability]);",
  );
  const activeBranch = slice(appState, 'if (state === "active") {', "} else {");
  assert.doesNotMatch(activeBranch, /beginAttempt|startPlayback|resumePlayback/);
  assert.match(appState, /\} else \{[\s\S]*?stopActiveVoiceRef\.current\(\);/);
  // Playback progress is wiped, not resumed.
  assert.match(voice, /stop: \(\) => \{[\s\S]*?audio\.currentTime = 0;[\s\S]*?setElapsed\(0\);[\s\S]*?setStatus\("idle"\);/);
  assert.match(
    chatScreenComponent,
    /core\.subscribeUiEvent\("app-locked", \(\) => \{\s*stopActiveVoiceRef\.current\(\);/,
  );
  assert.match(
    chatScreenComponent,
    /core\.subscribeUiEvent\("soft-locked", \(\) => \{\s*stopActiveVoiceRef\.current\(\);/,
  );
  const startVoice = slice(
    chatScreenComponent,
    "async function startVoice()",
    "async function finishVoice(",
  );
  const gate = startVoice.indexOf("await mediaGateAllows()");
  const stop = startVoice.indexOf("stopActiveVoice();");
  const record = startVoice.indexOf("await session.startRecording()");
  assert.ok(gate >= 0 && stop > gate, "stop runs after the media gate");
  assert.ok(record > stop, "stop runs before the microphone opens");
});

test("one active voice at a time across chat pages", () => {
  assert.match(chatScreen, /let activeVoiceOwner: ActiveVoiceOwner \| null = null;/);
  assert.match(
    chatScreen,
    /function stopActiveVoiceEverywhere\(exceptMessageId\?: string\): boolean \{[\s\S]*?owner\.stop\(\);\s*owner\.resetSession\(\);/,
  );
  const start = slice(voice, "function startPlayback(", "useEffect(() => {\n    if (!autoPlay)");
  const stopOthers = start.indexOf("voice.stopOthers(messageId);");
  const register = start.indexOf("registerActiveVoice();");
  const attempt = start.indexOf("voice.session.beginAttempt({ resume })");
  assert.ok(stopOthers >= 0 && register > stopOthers && attempt > register);
  // Leaving the thread (contact page, hidden tab) stops playback.
  assert.match(
    chatScreenComponent,
    /if \(contactOpen\) \{\s*stopActiveVoiceRef\.current\(\);/,
  );
  assert.match(
    chatScreenComponent,
    /if \(platform !== initialPlatformRef\.current\) \{\s*stopActiveVoiceRef\.current\(\);/,
  );
});

test("VoicePlayer routes attempts, keeps pause/resume and shows failure hints once", () => {
  const start = slice(voice, "function startPlayback(", "useEffect(() => {\n    if (!autoPlay)");
  assert.match(voice, /const result = await voice\.session\.beginAttempt\(\{ resume \}\);/);
  const okFalse = slice(start, "if (!result.ok) {", "audio.play().then(");
  assert.match(okFalse, /if \(resume\) \{[\s\S]*?setStatus\("paused"\);\s*\} else \{\s*setStatus\("idle"\);\s*voice\.clearActive\(messageId\);/);
  // Cold-start muted (resume=false) is covered by the inline muted status
  // line; a refused resume (resume=true) and routeFailed still toast once.
  assert.match(
    okFalse,
    /result\.hintKey !== "chat\.voiceMutedHint" \|\| resume/,
  );
  assert.match(
    okFalse,
    /if \([\s\S]*?result\.hintKey !== "chat\.voiceMutedHint" \|\| resume[\s\S]*?\) \{\s*voice\.showHint\(result\.hintKey\);/,
  );
  assert.match(okFalse, /return;/);
  assert.doesNotMatch(okFalse, /audio\.play/);
  // markPlaying runs on the successful play() promise, never duplicated in onPlay.
  const onPlay = slice(voice, "onPlay={() => {", "onPause={() => {");
  assert.doesNotMatch(onPlay, /markPlaying/);
  assert.match(
    voice,
    /audio\.play\(\)\.then\(\s*\(\) => \{[\s\S]*?voice\.session\.markPlaying\(\);/,
  );
  // Pausing calls the controller once from the tap; the audio onPause event
  // never calls session.pause a second time.
  const toggle = slice(voice, "function toggle()", "async function toggleRoute()");
  const playing = slice(toggle, 'if (status === "playing") {', "if (playPending.current)");
  assert.match(playing, /audio\.pause\(\);/);
  assert.match(playing, /voice\.session\.pause\(\);/);
  assert.match(playing, /setStatus\("paused"\);/);
  assert.match(toggle, /const resume = status === "paused";/);
  assert.match(toggle, /startPlayback\(audio, resume\);/);
  const onPause = slice(voice, "onPause={() => {", "onEnded={() => {");
  assert.doesNotMatch(onPause, /session\.pause/);
  // Route toggle returns its own hint key once; failures do not stop audio.
  assert.match(voice, /const result = await voice\.session\.toggleRoute\(\);/);
  assert.match(voice, /if \(result\.hintKey\) \{\s*voice\.showHint\(result\.hintKey\);/);
  assert.match(voice, /onClick=\{\(\) => void toggleRoute\(\)\}/);
  // Muted toggle is still toasted: the toggle path has no cold-start filter.
  const routeToggle = slice(voice, "async function toggleRoute()", "const activeLocal");
  assert.doesNotMatch(routeToggle, /voiceMutedHint/);
  assert.match(
    routeToggle,
    /if \(result\.hintKey\) \{\s*voice\.showHint\(result\.hintKey\);/,
  );
});

test("VoicePlayer treats only unexpected pauses as system interruption", () => {
  const onPause = slice(voice, "onPause={() => {", "onEnded={() => {");
  assert.match(
    onPause,
    /if \(expectedSelfPause\.current > 0\) \{[\s\S]*?expectedSelfPause\.current -= 1;[\s\S]*?\} else \{[\s\S]*?if \(audio && !audio\.ended && !audio\.error\) \{[\s\S]*?voice\.session\.handleAudioPaused\(\);/,
  );
  assert.doesNotMatch(onPause, /session\.pause/);
  assert.doesNotMatch(onPause, /setElapsed\(0\)|clearActive|switchMessage/);
  assert.match(
    onPause,
    /current === "playing" \|\| current === "starting"\s*\?\s*"paused"/,
  );
  // Every UI-initiated pause is marked before pausing the element.
  const stop = slice(voice, "stop: () => {", "pauseKeep: () => {");
  assert.match(stop, /markSelfPause\(audio\);\s*audio\.pause\(\);/);
  assert.match(
    voice,
    /pauseKeep: \(\) => \{[\s\S]*?markSelfPause\(audioRef\.current\);\s*audioRef\.current\?\.pause\(\);/,
  );
  const pauseKeep = slice(voice, "pauseKeep: () => {", "function startPlayback(");
  assert.doesNotMatch(pauseKeep, /setElapsed\(0\)/);
  assert.match(pauseKeep, /"paused"/);
  const toggle = slice(voice, "function toggle()", "async function toggleRoute()");
  const playing = slice(toggle, 'if (status === "playing") {', "if (playPending.current)");
  assert.match(playing, /markSelfPause\(audio\);\s*audio\.pause\(\);/);
  const cleanup = slice(
    voice,
    "useEffect(() => {\n    mountedRef.current = true;",
    "// One reporter for both",
  );
  assert.match(cleanup, /markSelfPause\(audio\);\s*audio\.pause\(\);/);
  // A pending play() rejected by a system pause takes the interruption path.
  const start = slice(voice, "function startPlayback(", "useEffect(() => {\n    if (!autoPlay)");
  const abortBranch = slice(start, "if (isInterruptedPlay(error)) {", "reportFailure();");
  assert.match(abortBranch, /voice\.session\.handleAudioPaused\(\);/);
  assert.doesNotMatch(abortBranch, /clearActive|setElapsed\(0\)/);
  assert.match(start, /expectedSelfPause\.current = 0;\s*audio\.play\(\)\.then\(/);
});

test("VoicePlayer rejects unauthorized play resumes and keeps paused progress", () => {
  const cleanup = slice(
    voice,
    "useEffect(() => {\n    mountedRef.current = true;",
    "// One reporter for both",
  );
  const report = slice(voice, "function reportFailure() {", "// pause() while play()");
  const stop = slice(voice, "stop: () => {", "pauseKeep: () => {");
  const pauseKeep = slice(voice, "pauseKeep: () => {", "function startPlayback(");
  const start = slice(voice, "function startPlayback(", "useEffect(() => {\n    if (!autoPlay)");
  const toggle = slice(voice, "function toggle()", "async function toggleRoute()");
  const playing = slice(toggle, 'if (status === "playing") {', "if (playPending.current)");
  const onPlay = slice(voice, "onPlay={() => {", "onPause={() => {");
  const onPause = slice(voice, "onPause={() => {", "onEnded={() => {");
  const onEnded = slice(voice, "onEnded={() => {", "onError={() => {");
  const abortBranch = slice(start, "if (isInterruptedPlay(error)) {", "reportFailure();");
  const syncCatch = slice(start, "} catch {", "})();");

  // Mounted muted before any playback; only an authorized start unmutes.
  assert.match(
    cleanup,
    /mountedRef\.current = true;\s*if \(audioRef\.current\) \{\s*audioRef\.current\.muted = true;/,
  );
  const unmutes = voice.match(/\.muted = false/g) ?? [];
  assert.equal(unmutes.length, 1);
  assert.match(
    start,
    /playAuthorized\.current = true;\s*pausedProgress\.current = null;\s*audio\.muted = false;\s*try \{/,
  );
  assert.doesNotMatch(onPlay, /\.muted = false/);

  // Authorization flips only after beginAttempt succeeds and the attempt is
  // still current; a synchronous play() throw resets and reports failure.
  const begin = start.indexOf("await voice.session.beginAttempt");
  const attemptCheck = start.indexOf("if (playAttempt.current !== attempt)");
  const notOk = start.indexOf("if (!result.ok) {");
  const authorized = start.indexOf("playAuthorized.current = true;");
  const unmute = start.indexOf("audio.muted = false;");
  const play = start.indexOf("audio.play()");
  assert.ok(
    begin >= 0 &&
      attemptCheck > begin &&
      notOk > attemptCheck &&
      authorized > notOk &&
      unmute > authorized &&
      play > unmute,
    "authorization runs immediately before play() after the result checks",
  );
  const notOkBlock = slice(start, "if (!result.ok) {", "playAuthorized.current = true;");
  assert.doesNotMatch(notOkBlock, /playAuthorized\.current = true|audio\.muted = false/);
  assert.match(
    start,
    /playAuthorized\.current = true;\s*pausedProgress\.current = null;\s*audio\.muted = false;\s*try \{[\s\S]*?expectedSelfPause\.current = 0;\s*audio\.play\(\)\.then\(/,
  );
  assert.match(
    syncCatch,
    /playAuthorized\.current = false;\s*audio\.muted = true;\s*reportFailure\(\);/,
  );

  // Every pause/failure/lifecycle path revokes authorization and mutes.
  for (const [name, part] of [
    ["cleanup", cleanup],
    ["reportFailure", report],
    ["stop", stop],
    ["pauseKeep", pauseKeep],
    ["toggle playing", playing],
    ["onPause", onPause],
    ["onPlay", onPlay],
    ["onEnded", onEnded],
    ["AbortError", abortBranch],
    ["sync catch", syncCatch],
  ] as const) {
    assert.match(part, /playAuthorized\.current = false/, name);
    assert.match(part, /muted = true;/, name);
  }
  assert.match(report, /playAuthorized\.current = false;\s*pausedProgress\.current = null;\s*if \(audioRef\.current\) \{\s*audioRef\.current\.muted = true;/);
  assert.match(onEnded, /playAuthorized\.current = false;\s*pausedProgress\.current = null;\s*if \(audioRef\.current\) \{\s*audioRef\.current\.muted = true;/);

  // Progress is recorded on every pause route and cleared on lifecycle exits.
  for (const [name, part] of [
    ["toggle playing", playing],
    ["pauseKeep", pauseKeep],
    ["onPause", onPause],
    ["AbortError", abortBranch],
  ] as const) {
    assert.match(part, /pausedProgress\.current = audio\.currentTime;/, name);
  }
  for (const [name, part] of [
    ["startPlayback", start],
    ["stop", stop],
    ["cleanup", cleanup],
    ["reportFailure", report],
    ["onEnded", onEnded],
  ] as const) {
    assert.match(part, /pausedProgress\.current = null;/, name);
  }
  assert.doesNotMatch(onPlay, /pausedProgress\.current = null/);
  assert.doesNotMatch(abortBranch, /pausedProgress\.current = null/);
  const stopZero = stop.indexOf("audio.currentTime = 0;");
  const stopNull = stop.indexOf("pausedProgress.current = null;");
  const cleanupZero = cleanup.indexOf("audio.currentTime = 0;");
  const cleanupNull = cleanup.indexOf("pausedProgress.current = null;");
  assert.ok(stopZero >= 0 && stopNull > stopZero);
  assert.ok(cleanupZero >= 0 && cleanupNull > cleanupZero);
  assert.match(playing, /playAuthorized\.current = false;\s*audio\.muted = true;\s*pausedProgress\.current = audio\.currentTime;\s*markSelfPause\(audio\);\s*audio\.pause\(\);/);
  assert.match(pauseKeep, /playAuthorized\.current = false;[\s\S]*?audio\.muted = true;[\s\S]*?pausedProgress\.current = audio\.currentTime;[\s\S]*?markSelfPause\(audioRef\.current\);\s*audioRef\.current\?\.pause\(\);/);

  // onPause guards external pauses and only consumes exact self pauses.
  assert.match(onPause, /if \(expectedSelfPause\.current > 0\) \{\s*expectedSelfPause\.current -= 1;\s*playAuthorized\.current = false;/);
  const externalPause = slice(
    onPause,
    "if (audio && !audio.ended && !audio.error) {",
    "voice.session.handleAudioPaused();",
  );
  assert.match(
    externalPause,
    /playAuthorized\.current = false;[\s\S]*?pausedProgress\.current = audio\.currentTime;[\s\S]*?audio\.muted = true;[\s\S]*?markSelfPause\(audio\);\s*audio\.pause\(\);/,
  );

  // Authorized onPlay surfaces playing; an unauthorized browser resume is
  // immediately muted, paused, progress-restored and routed as interruption.
  assert.match(onPlay, /if \(playAuthorized\.current\) \{\s*playPending\.current = false;\s*setStatus\("playing"\);\s*return;/);
  const unauthorizedPlay = onPlay.slice(onPlay.indexOf("playAuthorized.current = false;"));
  assert.match(
    unauthorizedPlay,
    /audio\.muted = true;\s*markSelfPause\(audio\);\s*audio\.pause\(\);\s*const pausedAt = pausedProgress\.current;\s*if \(\s*pausedAt !== null &&\s*Math\.abs\(audio\.currentTime - pausedAt\) > 0\.001\s*\) \{\s*audio\.currentTime = pausedAt;\s*if \(mountedRef\.current\) \{\s*setElapsed\(pausedAt \* 1000\);/,
  );
  assert.match(unauthorizedPlay, /voice\.session\.handleAudioPaused\(\);[\s\S]*?current === "playing" \|\| current === "starting"\s*\?\s*"paused"/);
  assert.doesNotMatch(unauthorizedPlay, /playPending\.current = false|setStatus\("playing"\)|markPlaying|clearActive|setElapsed\(0\)/);
  const pauseAt = unauthorizedPlay.indexOf("audio.pause();");
  const restoreAt = unauthorizedPlay.indexOf("audio.currentTime = pausedAt;");
  const pauseSessionAt = unauthorizedPlay.indexOf("voice.session.handleAudioPaused();");
  assert.ok(pauseAt >= 0 && restoreAt > pauseAt && pauseSessionAt > restoreAt);
});

test("reportFailure cancels pending attempts and ignores re-entry", () => {
  const report = slice(voice, "function reportFailure() {", "// pause() while play()");
  assert.match(report, /if \(failureReported\.current\) \{\s*return;/);
  assert.match(report, /failureReported\.current = true;/);
  const bump = report.indexOf("playAttempt.current += 1;");
  const pending = report.indexOf("playPending.current = false;");
  const failed = report.indexOf('setStatus("failed")');
  const sessionFail = report.indexOf("voice.session.fail()");
  assert.ok(
    bump >= 0 && pending > bump && failed > pending && sessionFail > failed,
    "failure bumps the generation before updating state",
  );
  assert.match(report, /voice\.clearActive\(messageId\);/);
  const start = slice(voice, "function startPlayback(", "useEffect(() => {\n    if (!autoPlay)");
  assert.match(start, /failureReported\.current = false;/);
});

test("voice chat keys strip the chat. prefix before indexing t.chat", () => {
  assert.match(chatScreen, /type VoiceChatKey =/);
  assert.match(chatScreen, /if \(!key \|\| !key\.startsWith\("chat\."\)\) \{\s*return "";/);
  assert.match(
    chatScreen,
    /const field = key\.slice\("chat\."\.length\) as keyof Strings\["chat"\];/,
  );
  assert.match(chatScreen, /typeof value === "string" \? value : ""/);
  assert.match(chatScreen, /\{voiceChatText\(t, voiceHintKey\)\}/);
  assert.match(
    voice,
    /statusText = voiceChatText\(t, voice\.snapshot\.externalLineKey\);/,
  );
  assert.match(
    voice,
    /statusText = voiceChatText\(t, voice\.snapshot\.mutedHintKey\);/,
  );
  assert.match(
    voice,
    /const routeLabel = voiceChatText\(t, voice\.snapshot\.toggleLabelKey\);/,
  );
  // No namespaced key is used to index t.chat directly.
  assert.doesNotMatch(chatScreen, /t\.chat\[voice/);
});

test("VoicePlayer renders the 32px toggle, status priority and inline SVG icons", () => {
  assert.match(
    voice,
    /\{toggleVisible \? \(\s*<button\s+className="voice-route"[\s\S]*?aria-pressed=\{speakerActive\}[\s\S]*?aria-label=\{routeLabel\}[\s\S]*?title=\{routeLabel\}/,
  );
  assert.match(styles, /\.voice-route \{[^}]*border: none;[^}]*background: transparent;/);
  assert.match(styles, /\.voice-route svg \{[^}]*width: 22px;[^}]*height: 22px;/);
  assert.match(voice, /const toggleVisible = activeLocal && !blocked && voice\.snapshot\.toggleVisible;/);
  assert.match(voice, /\{speakerActive \? <SpeakerIcon \/> : <EarpieceIcon \/>\}/);
  assert.match(chatScreen, /function EarpieceIcon\(\)[\s\S]*?fill="currentColor"/);
  assert.match(chatScreen, /function SpeakerIcon\(\)[\s\S]*?fill="currentColor"[\s\S]*?stroke="currentColor"/);
  // Status line: failed -> loading -> external -> muted.
  const statusBlock = slice(voice, "let statusText: string | null = null;", "const toggleVisible");
  const failed = statusBlock.indexOf('if (status === "failed")');
  const loading = statusBlock.indexOf("} else if (starting)");
  const external = statusBlock.indexOf("} else if (externalVisible");
  const muted = statusBlock.indexOf("} else if (mutedVisible");
  assert.ok(failed >= 0 && loading > failed && external > loading && muted > external);
  assert.match(statusBlock, /t\.chat\.voicePlaybackFailed/);
  assert.match(statusBlock, /t\.chat\.buffering/);
  assert.match(statusBlock, /voice\.snapshot\.externalLineKey/);
  assert.match(statusBlock, /voice\.snapshot\.mutedHintKey/);
  assert.match(voice, /voice\.snapshot\.mutedHintKey !== null &&\s*voice\.snapshot\.external === "none"/);
  assert.match(voice, /\{statusText \? \(\s*<span className="voice-status">\{statusText\}<\/span>\s*\) : null\}/);
});

test("ear shield renders from snapshot.shieldVisible", () => {
  assert.match(
    chatScreenComponent,
    /\{voiceSnap\.shieldVisible \? \(\s*<div className="ear-shield" aria-hidden="true" \/>\s*\) : null\}/,
  );
  assert.match(styles, /\.ear-shield \{[\s\S]*?position: fixed;[\s\S]*?pointer-events: none;/);
});

test("voice unread dot and persisted played state follow the bubble contract", () => {
  assert.match(
    chatScreenComponent,
    /isVoiceAttachment \? " msg-voice-wrap" : ""/,
  );
  const dot = slice(chatScreenComponent, "const showVoiceUnread =", "return (");
  assert.match(dot, /isVoiceAttachment/);
  assert.match(dot, /!mine/);
  assert.match(dot, /!voicePlayed/);
  assert.match(dot, /voiceDownload\?\.phase !== "failed"/);
  assert.match(
    chatScreenComponent,
    /\{showVoiceUnread \? \(\s*<span className="voice-unread" aria-hidden="true" \/>\s*\) : null\}/,
  );
  // Own messages, non-voice bubbles and failed downloads never show the dot.
  assert.match(
    chatScreenComponent,
    /const voicePlayed =\s*!isVoiceAttachment \|\| mine\s*\? true\s*:/,
  );
  // IncomingVoice marks played before starting the download.
  const click = slice(incoming, "const hint =", "disabled={blocked}");
  const mark = click.indexOf("onPlayed();");
  const download = click.indexOf("onDownload();");
  assert.match(click, /if \(!isOwn && !played\) \{\s*onPlayed\(\);/);
  assert.ok(mark >= 0 && download > mark, "played is persisted before onDownload");
  // VoicePlayer marks on the first start attempt.
  const start = slice(voice, "function startPlayback(", "registerActiveVoice();");
  assert.match(start, /markPlayedOnce\(\);/);
  assert.match(
    voice,
    /function markPlayedOnce\(\) \{\s*if \(isOwn \|\| played \|\| markedPlayed\.current\) \{\s*return;/,
  );
  // Unplayed aria label only for received, unplayed idle/ended clips.
  const aria = slice(voice, "const unplayed =", "return (");
  assert.match(aria, /!isOwn && !played && \(status === "idle" \|\| status === "ended"\)/);
  assert.match(aria, /t\.chat\.voiceUnplayedAria/);
  assert.match(styles, /\.voice-unread \{[\s\S]*?top: 5px;[\s\S]*?right: 6px;/);
});

test("prefetch and retry clicks keep play intent and autoPlay consumes it once", () => {
  const click = slice(incoming, "const hint =", "disabled={blocked}");
  const blockedGate = click.indexOf("if (blocked)");
  const wantPlayAt = click.indexOf("wantPlay.current = true;");
  const downloadingAt = click.indexOf("if (downloading)");
  const markAt = click.indexOf("onPlayed();");
  const downloadAt = click.indexOf("onDownload();");
  assert.ok(blockedGate >= 0 && wantPlayAt > blockedGate);
  assert.ok(
    downloadingAt > wantPlayAt,
    "play intent is recorded even while a prefetch is downloading",
  );
  assert.ok(markAt > wantPlayAt && markAt < downloadingAt);
  assert.ok(downloadingAt < downloadAt, "download is only requested when idle");
  assert.match(click, /if \(downloading\) \{\s*return;\s*\}/);
  assert.match(incoming, /aria-busy=\{downloading \? true : undefined\}/);
  assert.match(incoming, /disabled=\{blocked\}/);
  assert.doesNotMatch(incoming, /disabled=\{downloading \|\| blocked\}/);
  const retry = slice(incoming, 'if (state?.phase === "failed")', "const downloading =");
  assert.match(
    retry,
    /onClick=\{\(\) => \{\s*wantPlay\.current = true;[\s\S]*?onPlayed\(\);[\s\S]*?onRetry\(\);/,
  );
  const autoProp = slice(incoming, "<VoicePlayer", "onLoadError={onLoadError}");
  assert.match(autoProp, /autoPlay=\{wantPlay\.current\}/);
  assert.match(
    autoProp,
    /onAutoPlayConsumed=\{\(\) => \{\s*wantPlay\.current = false;\s*\}\}/,
  );
  const autoEffect = slice(voice, "useEffect(() => {\n    if (!autoPlay)", "function toggle()");
  assert.match(autoEffect, /onAutoPlayConsumed\?\.\(\);/);
  const pendingGate = autoEffect.indexOf("if (playPending.current)");
  const startAt = autoEffect.indexOf("startPlayback(audio);");
  assert.ok(pendingGate >= 0 && startAt > pendingGate);
  assert.match(autoEffect, /if \(playPending\.current\) \{\s*return;\s*\}/);
  // Double taps cannot open a second attempt: both entry paths gate on the
  // synchronous pending flag, and beginAttempt has one call site.
  assert.equal((voice.match(/beginAttempt\(\{ resume \}\)/g) ?? []).length, 1);
  const start = slice(voice, "function startPlayback(", "useEffect(() => {\n    if (!autoPlay)");
  const pendingSet = start.indexOf("playPending.current = true;");
  const begin = start.indexOf("await voice.session.beginAttempt");
  assert.ok(pendingSet >= 0 && pendingSet < begin);
  const okFalse = slice(start, "if (!result.ok) {", "audio.play().then(");
  assert.match(
    okFalse,
    /playPending\.current = false;[\s\S]*?setStatus\("idle"\);\s*voice\.clearActive\(messageId\);/,
  );
});

test("recording passes blocked to voice bubbles and ignores taps", () => {
  assert.match(chatScreenComponent, /const voiceBlocked = recording !== null \|\| recordStarting;/);
  assert.match(chatScreenComponent, /blocked=\{voiceBlocked\}/);
  assert.match(incoming, /if \(blocked\) \{\s*return;/);
  assert.match(incoming, /disabled=\{blocked\}/);
  assert.match(voice, /if \(starting \|\| blockedRef\.current\) \{\s*return;/);
  assert.match(voice, /disabled=\{starting \|\| blocked\}/);
});

test("logout and account deletion clear the local played-voice store", () => {
  assert.match(keelApp, /import \{ clearVoicePlayed \} from "\.\/voicePlayed\.ts";/);
  assert.match(
    keelApp,
    /if \(!payload\.loggedIn\) \{\s*abortOutbox\("logout"\);\s*clearVoicePlayed\(\);/,
  );
  assert.match(accountDeletion, /import \{ clearVoicePlayed \} from "\.\/voicePlayed\.ts";/);
  assert.match(
    accountDeletion,
    /if \(status\.phase === "done"\) \{\s*clearVoicePlayed\(\);\s*setPhase\("done"\);\s*onDone\(\);/,
  );
  assert.match(
    accountDeletion,
    /await core\.accountDelete\(\{ password, deleteServer: false \}\);\s*clearVoicePlayed\(\);/,
  );
});
