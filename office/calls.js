// Backoffice browser calls (docs/plans/backoffice/PHASE-4-calls.md, PHASE-4b-calls.md). Part (a): the app's call
// rules, ported. Part (b): the call driver, the Testing tab and the live-call screen.
// Classic script, no imports: the page loads it with SRI and Deno imports the same file
// (supabase/functions/backoffice/calls_test.ts). It reads its vectors and constants from the Swift sources, so a
// change on one side alone fails there.
//   HangUpRule, HangUpTurn, parseCodeEnding, callTimeChanged  == Tally/Features/Calls/CodeEnding.swift
//   WrapNudge, Timing                                        == Tally/Features/Calls/CallSession.swift
(function (root) {
  "use strict";

  const FAREWELL = String.raw`talk tomorrow|catch you\b|speak tomorrow|(?:speak|talk) (?:to|with) you\b|good ?night\b(?!'s)|`
    + String.raw`(?:^|[.!?,]\s*)night\b[!.]|\bbye\b|goodbye|talk soon|see you\b|\bsee ya\b|take care\b(?! of (?!yourself))|`
    + String.raw`have a (?:good|great|nice|lovely|wonderful)|until (?:tomorrow|next)`;
  const CLOSING = String.raw`anything (?:else|to add or change)`;
  // The patterns stay the Swift strings (parity). Compiled, `\b` becomes ICU's Unicode word boundary: JS's `\b`
  // counts only ASCII letters, so "éBye" would match `\bbye\b` here and not in the app.
  const W = String.raw`[\p{L}\p{M}\p{N}_]`;
  const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
  const icu = (pattern) => new RegExp(pattern.replaceAll(String.raw`\b`, B), "iu");
  const farewellRe = icu(FAREWELL);
  const closingRe = icu(CLOSING);

  const asks = (text) => text.includes("?");
  const isClosingQuestion = (text) => closingRe.test(text) && asks(text);
  const isFarewell = (text) => farewellRe.test(text);

  const HangUpRule = {
    toolName: "hang_up",
    maxRefusals: 2,
    thenLine: "Talk to you then. Bye!",
    refuseQuestion: "Not yet: they haven't answered. Don't answer for them; stay silent until they speak.",
    refuseBeforeClosing: "Not yet: ask \"Anything else?\" first and wait for their answer. "
      + "Don't say goodbye; call hang_up again after they answer.",
    unknownTool: "This tool is not available.",
    farewellPattern: FAREWELL,
    closingPattern: CLOSING,
    asks,
    isClosingQuestion,
    isFarewell,

    // Outcomes and reasons are the Swift raw values. The app always passes requireClosing false
    // (CallSession.swift decideHangUp); the argument exists for the vectors.
    decide({ turnText, refusals, goodbye = "", callTimeChanged = false, closingAnswered = true, requireClosing = false }) {
      const forced = refusals >= HangUpRule.maxRefusals;
      const decision = (outcome, extra) => ({ outcome, line: null, result: null, reason: null, forced, ...extra });
      if (!forced && asks(turnText)) {
        return decision("refuse", { result: HangUpRule.refuseQuestion, reason: "question", forced: false });
      }
      if (!forced && requireClosing && !closingAnswered) {
        return decision("refuse", { result: HangUpRule.refuseBeforeClosing, reason: "before_closing", forced: false });
      }
      if (isFarewell(turnText)) return decision("accept_silent");
      const trimmed = goodbye.trim();
      return decision("accept", { line: callTimeChanged ? HangUpRule.thenLine : (trimmed || "Take care. Bye!") });
    },
  };

  // Swift trims `.whitespaces` here (not newlines): Unicode spaces and tab.
  const trimSpaces = (s) => s.replace(/^[\p{Zs}\t]+|[\p{Zs}\t]+$/gu, "");

  // What the rule reads off the line: the coach's words since the caller's last line, refusals per turn.
  class HangUpTurn {
    sinceCaller = "";
    turnRefusals = 0;
    totalRefusals = 0;
    closingAnswered = false;

    coachSaid(line) { this.sinceCaller = trimSpaces(this.sinceCaller + " " + line); }

    callerSaid() {
      if (isClosingQuestion(this.sinceCaller)) this.closingAnswered = true;
      this.sinceCaller = "";
      this.turnRefusals = 0;
    }

    refused() {
      this.turnRefusals += 1;
      this.totalRefusals += 1;
    }
  }

  // The server's `code_ending` (call-start's 200 or clips mode): https clip URLs only.
  function parseCodeEnding(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const url = (key) => {
      const s = raw[key];
      // URL(string:) keeps the scheme's case and Swift compares it to "https"; new URL would lowercase it.
      if (typeof s !== "string" || !s.startsWith("https:")) return null;
      try {
        return new URL(s).protocol === "https:" ? s : null;
      } catch {
        return null;
      }
    };
    return { on: raw.on === true || raw.on === 1, goodbyeClip: url("goodbye_clip_url"), thenClip: url("then_clip_url") };
  }

  // hang_up's optional argument: true or "true".
  function callTimeChanged(parameters) {
    const v = parameters && typeof parameters === "object" ? parameters.call_time_changed : undefined;
    if (typeof v === "boolean") return v;
    // JSONSerialization hands Swift JSON 1 and 0 as NSNumber, which `as Bool` accepts.
    if (v === 1 || v === 0) return v === 1;
    return typeof v === "string" && v.toLowerCase() === "true";
  }

  const WrapNudge = {
    daily: "Time's up: in your next reply ask nothing new — repeat back what they just answered, say one goodbye line that names the next call time, then call end_call.",
    dailyCode: "Time's up: in your next reply ask nothing new — repeat back what they just answered, then call hang_up. Don't say goodbye.",
    setup: "Time's up: in your next reply ask nothing new — say one goodbye line that names their first call, then call close_call, then end_call.",
    // Only the setup coach's variables carry `schedule_line`.
    text(variables, codeEnding = false) {
      if (variables && variables.schedule_line != null) return WrapNudge.setup;
      return codeEnding ? WrapNudge.dailyCode : WrapNudge.daily;
    },
  };

  // Seconds, as CallSession's statics. In the browser the agent's clock starts at the connect (sdkReadyMs null).
  const Timing = {
    connectSeconds: 20,
    wrapNudgeAgentSeconds: 150,
    wrapNudgeFloorSeconds: 60,
    capAgentSeconds: 185,
    capFloorSeconds: 150,
    hangUpSettleSeconds: 0.3,
    coachQuietCapSeconds: 5,
    clipWaitSeconds: 1.5,
    silentHangUpPauseSeconds: 1,
    coachEndedHoldSeconds: 5,

    agentClockDelay(agentSeconds, floor, sdkReadyMs, elapsed) {
      const fireAt = Math.max(floor, (sdkReadyMs ?? 0) / 1000 + agentSeconds);
      return Math.max(0, fireAt - elapsed);
    },
    wrapNudgeDelay(sdkReadyMs, elapsed) {
      return Timing.agentClockDelay(Timing.wrapNudgeAgentSeconds, Timing.wrapNudgeFloorSeconds, sdkReadyMs, elapsed);
    },
    // Floored to whole ms, as Swift's capDelay.
    capDelay(sdkReadyMs, elapsed) {
      const d = Timing.agentClockDelay(Timing.capAgentSeconds, Timing.capFloorSeconds, sdkReadyMs, elapsed);
      return Math.floor(d * 1000) / 1000;
    },
  };

  // ---------- (b) the call, driven like the app's CallSession (PHASE-4b-calls.md) ----------

  // The vendored @elevenlabs/client 1.26.0 (the release that matches the app's Swift SDK 3.4.0), injected at the first
  // call only. The page loads this file with SRI, so the pin here keeps the whole chain pinned.
  const VENDOR = Object.freeze({
    src: "vendor/elevenlabs-client-1.26.0.js",
    integrity: "sha384-GAgUf1yx/dGreo/QTqLRVycB5sMQdsPKOmbMWlKec+fjMXzz+OXy4c6EfjB7Anb7",
    worklet: "vendor/rawAudioProcessor.js",
  });
  // call-event's `hangup_src` and `bye_clip` codes (CallTimingMarks in the app).
  const HANGUP = Object.freeze({ sdk: 1, endCall: 2, cap: 3, user: 5, dropped: 6, code: 7 });
  const BYE = Object.freeze({ played: 1, none: 2, failed: 3, silent: 4 });

  // GoTrue keeps one sign-in link per user, so two requests for one test user at once can spoil each other's session
  // mint (CONTRACT.md phase 4): each user's requests go one after the other. An idle user's request goes out at once,
  // so a sign-out's `ended` leaves before the token is wiped.
  function userQueue(post) {
    const tails = new Map();
    return (body) => {
      const key = String(body.user_id || "");
      const prev = tails.get(key);
      const run = prev ? prev.then(() => post(body)) : post(body);
      const tail = run.then(() => {}, () => {});
      tails.set(key, tail);
      tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
      return run;
    };
  }

  const micBlocked = (e) => !!e && (e.name === "NotAllowedError" || e.name === "SecurityError" || /permission/i.test(String(e.message)));

  // One call. deps: {userId, mode, post (queued), loadSdk() → Promise<ElevenLabsClient>, clock: {now() ms,
  // after(sec, fn) → cancel}, clips: {fetch: url → Promise<bytes>, play: bytes → Promise<bool>, stop}, online() → bool,
  // onChange(state)}. The screen reads `state`; every change calls onChange.
  function createCall(deps) {
    const { userId, mode, post, clock, clips } = deps;
    const s = { phase: "starting", mode, callId: null, error: null, micBlocked: false, lines: [], muted: false,
                speaking: false, ending: false, connectedAt: null, duration: null, result: null, timings: {} };
    let conv = null, selfEnded = false, finished = false, settle = null;
    let codeEnding = null, goodbye = "", nudgeText = null, nudgeSent = false, clipsAsked = false, playing = false;
    let pending = [], callerSpokeWhilePending = false, heldEnd = null;
    const timers = [], quiet = [], clipTasks = {};
    const turn = new HangUpTurn();
    const changed = () => deps.onChange(s);
    const after = (sec, fn) => { const c = clock.after(sec, fn); timers.push(c); return c; };
    const cancelTimers = () => timers.splice(0).forEach((c) => c());
    const pause = (sec, value) => new Promise((resolve) => after(sec, () => resolve(value)));
    const sinceConnect = () => Math.round((clock.now() - s.connectedAt) / 1000);
    // call-event's marks are ms from the answer, as the app's CallTimingMarks records them; duration_sec is seconds.
    const msSinceConnect = () => Math.round(clock.now() - s.connectedAt);
    const send = (body) => post(Object.assign({ user_id: userId }, body)).catch(() => null);
    const event = (name, extra) => send(Object.assign({ op: "call_event", call_id: s.callId, event: name }, extra));

    function toolResult(id, result, isError) {
      // 1.26.0 has no public tool-result call; this is the message the Swift SDK's sendToolResult sends.
      if (!conv) return;
      Promise.resolve(conv.connection.sendMessage({ type: "client_tool_result", tool_call_id: id, result, is_error: isError })).catch(() => {});
    }
    // Fired off, never awaited: the goodbye must not wait on LiveKit's disconnect (T44).
    function endSelf() {
      if (!conv || selfEnded) return;
      selfEnded = true;
      Promise.resolve(conv.endSession()).catch(() => {});
    }

    async function start() {
      const sdk = deps.loadSdk();
      sdk.catch(() => {});
      const r = await send({ op: "call_start", mode });
      const j = (r && r.json) || {};
      if (s.phase === "cancelled") { if (typeof j.call_id === "string") { s.callId = j.call_id; event("failed"); } return; }
      if (!r || r.status !== 200 || typeof j.conversation_token !== "string") {
        return failStart(typeof j.error === "string" ? j.error : "The server couldn't start the call.", j.call_id);
      }
      const vars = j.dynamic_variables && typeof j.dynamic_variables === "object" ? j.dynamic_variables : {};
      s.callId = j.call_id;
      codeEnding = parseCodeEnding(j.code_ending) || { on: false, goodbyeClip: null, thenClip: null };
      goodbye = typeof vars.goodbye_line_v6 === "string" ? vars.goodbye_line_v6 : "";
      nudgeText = WrapNudge.text(vars, codeEnding.on);
      s.phase = "connecting";
      changed();
      after(Timing.connectSeconds, () => connectFailed("The coach didn't come on the line in time.", false));
      const voiceId = j.overrides && j.overrides.tts && j.overrides.tts.voice_id;
      try {
        const lib = await sdk;
        if (s.phase !== "connecting") return;
        await lib.VoiceConversation.startSession({
          conversationToken: j.conversation_token, connectionType: "webrtc", dynamicVariables: vars,
          overrides: typeof voiceId === "string" ? { tts: { voiceId } } : undefined,
          workletPaths: { rawAudioProcessor: VENDOR.worklet },
          onConversationCreated: created, onDisconnect: farSide, onMessage: message, onModeChange: modeChanged,
          onUnhandledClientToolCall: tool,
        });
      } catch (e) {
        return connectFailed(micBlocked(e) ? "Microphone is blocked." : "Couldn't connect to the coach.", micBlocked(e));
      }
      if (s.phase === "connecting") connected();
    }

    function created(c) {
      conv = c;
      if (s.phase !== "connecting") endSelf();   // timed out or cancelled while it was starting
    }

    function failStart(text, callId) {
      s.phase = "failed";
      s.error = text;
      if (typeof callId === "string") { s.callId = callId; event("failed"); }
      changed();
    }

    function connectFailed(text, mic) {
      if (s.phase !== "connecting") return;
      cancelTimers();
      s.phase = "failed";
      s.error = text;
      s.micBlocked = mic;
      endSelf();
      event("failed");
      changed();
    }

    function connected() {
      cancelTimers();
      s.phase = "live";
      s.connectedAt = clock.now();
      changed();
      event("connected");
      after(Timing.capDelay(null, 0), () => { endSelf(); finish(HANGUP.cap, false); });
      after(Timing.wrapNudgeDelay(null, 0), nudge);
      loadClips();
      requestMissingClips();
    }

    function nudge() {
      if (nudgeSent || s.ending || s.phase !== "live") return;
      nudgeSent = true;
      try {
        conv.sendContextualUpdate(nudgeText);
        s.timings.wrap_nudge = msSinceConnect();
      } catch { /* not retried: the agent's own cap ends the call, as in the app */ }
    }

    function loadClips() {
      if (!codeEnding.on) return;
      for (const [kind, url] of [["goodbye", codeEnding.goodbyeClip], ["then", codeEnding.thenClip]]) {
        if (url && !clipTasks[kind]) clipTasks[kind] = clips.fetch(url).catch(() => null);
      }
    }

    async function requestMissingClips() {
      if (!codeEnding.on || (codeEnding.goodbyeClip && codeEnding.thenClip) || clipsAsked) return;
      clipsAsked = true;
      const r = await send({ op: "call_clips", call_id: s.callId });
      if (!r || r.status !== 200 || !r.json || finished) return;
      const more = parseCodeEnding(r.json.code_ending) || {};
      codeEnding = { on: true, goodbyeClip: codeEnding.goodbyeClip || more.goodbyeClip, thenClip: codeEnding.thenClip || more.thenClip };
      loadClips();
    }

    function modeChanged(m) {
      s.speaking = !!m && m.mode === "speaking";
      if (!s.speaking) quiet.splice(0).forEach((f) => f());
      changed();
    }

    function message(m) {
      if (finished || !m) return;
      const coach = m.source === "ai", text = String(m.message);
      s.lines.push({ who: coach ? "coach" : "you", text, t: s.connectedAt === null ? 0 : (clock.now() - s.connectedAt) / 1000 });
      if (s.phase === "live" && !s.ending) {
        if (coach) {
          turn.coachSaid(text);
          if (pending.length) armSettle();
        } else if (pending.length) {
          callerSpokeWhilePending = true;   // a hang_up is decided on the turn it was called in
        } else {
          turn.callerSaid();
        }
      }
      changed();
    }

    // Every client tool gets an answer unless the call ends: an unknown one at once, a hang_up once the coach's words
    // have settled.
    function tool(call) {
      if (!call) return;
      if (call.tool_name !== HangUpRule.toolName) {
        if (call.expects_response === true) toolResult(call.tool_call_id, HangUpRule.unknownTool, true);
        return;
      }
      if (s.ending || finished) return;
      if (s.phase !== "live") { toolResult(call.tool_call_id, HangUpRule.refuseQuestion, false); return; }
      pending.push(call);
      armSettle();
    }

    function armSettle() {
      if (settle) settle();
      settle = after(Timing.hangUpSettleSeconds, decide);
    }

    function decide() {
      settle = null;
      if (s.ending || finished || !pending.length || s.phase !== "live") return;
      const call = pending[0], changedTime = callTimeChanged(call.parameters);
      const d = HangUpRule.decide({ turnText: turn.sinceCaller, refusals: turn.turnRefusals, goodbye,
                                    callTimeChanged: changedTime, closingAnswered: turn.closingAnswered, requireClosing: false });
      if (d.outcome === "refuse") {
        pending.shift();
        turn.refused();
        toolResult(call.tool_call_id, d.result || HangUpRule.refuseQuestion, false);
        if (pending.length) armSettle();
        else if (callerSpokeWhilePending) { callerSpokeWhilePending = false; turn.callerSaid(); }
        return;
      }
      pending = [];
      callerSpokeWhilePending = false;
      accept(d.outcome === "accept" ? (changedTime ? "then" : "goodbye") : null);
    }

    // Mic off for good, the coach's last words play out (capped), the session ends so the coach can never talk over
    // the goodbye, the clip plays, then the call ends as the coach's hang-up.
    async function accept(kind) {
      s.timings.hang_up_at = msSinceConnect();
      s.timings.hang_up_refused = turn.totalRefusals;
      s.ending = true;
      s.muted = true;
      conv.setMicMuted(true);
      changed();
      if (s.speaking) await new Promise((resolve) => { quiet.push(resolve); after(Timing.coachQuietCapSeconds, resolve); });
      if (finished) return;
      endSelf();
      const outcome = await goodbyeClip(kind);
      if (finished) return;
      s.timings.bye_clip = outcome;
      finish(HANGUP.code, true);
    }

    async function goodbyeClip(kind) {
      if (!kind) { await pause(Timing.silentHangUpPauseSeconds); return BYE.silent; }
      if (!clipTasks[kind]) { await pause(Timing.silentHangUpPauseSeconds); return BYE.none; }
      const data = await Promise.race([clipTasks[kind], pause(Timing.clipWaitSeconds, null)]);
      if (data && !finished) {
        playing = true;
        const ok = await clips.play(data);
        playing = false;
        if (ok) return BYE.played;
      }
      if (!finished) await pause(Timing.silentHangUpPauseSeconds);
      return BYE.failed;
    }

    function farSide(details) {
      if (selfEnded || finished) return;
      if (s.phase === "connecting") return connectFailed("The call ended before it connected.", false);
      if (s.phase !== "live") return;
      if ((details && details.reason === "error") || !deps.online()) return finish(HANGUP.dropped, false);
      const endCall = !!(details && details.context && details.context.type === "end_call");
      finish(endCall ? HANGUP.endCall : HANGUP.sdk, true);
    }

    // Every end of a connected call sends one `ended`. The coach's ends are held 5 s so the setup coach's close_call
    // lands first (CallSession.coachHungUp). A 502 carrying GoTrue's 429 gets one retry.
    function finish(src, hold) {
      if (finished) return;
      finished = true;
      cancelTimers();
      quiet.splice(0).forEach((f) => f());
      if (playing) clips.stop();
      s.timings.hangup_src = src;
      s.duration = src === HANGUP.cap ? Math.min(sinceConnect(), Timing.capAgentSeconds) : sinceConnect();
      s.phase = src === HANGUP.dropped ? "dropped" : "ended";
      s.ending = false;
      s.speaking = false;
      changed();
      const body = { duration_sec: s.duration, timings: Object.assign({}, s.timings) };
      const go = async () => {
        let r = await event("ended", body);
        if (r && r.status === 502 && r.json && r.json.upstream_status === 429) r = await event("ended", body);
        s.result = r ? { status: r.status, body: r.json } : { status: 0, body: null };
        changed();
      };
      if (!hold) { go(); return; }
      const cancel = clock.after(Timing.coachEndedHoldSeconds, () => { heldEnd = null; go(); });
      heldEnd = { cancel, go };
    }

    // Sign-out: a held `ended` goes now, while the session still holds.
    function flush() {
      if (!heldEnd) return;
      const h = heldEnd;
      heldEnd = null;
      h.cancel();
      h.go();
    }

    function hangUp() {
      if (s.phase === "starting" || s.phase === "connecting") {
        const sent = s.phase === "connecting";
        cancelTimers();
        s.phase = "cancelled";
        endSelf();
        if (sent) event("failed");
        changed();
        return;
      }
      if (s.phase !== "live") return;
      endSelf();
      finish(HANGUP.user, false);
    }

    function setMuted(on) {
      if (s.phase !== "live" || s.ending) return;
      s.muted = !!on;
      conv.setMicMuted(s.muted);
      changed();
    }

    const inputVolume = () => (conv && s.phase === "live" && !s.muted ? Number(conv.getInputVolume()) || 0 : 0);
    return { state: s, start, hangUp, setMuted, inputVolume, flush };
  }

  // ---------- (b) the Testing tab and the live-call screen (docs/design/backoffice screens 06–08 and 11) ----------

  const PERSONAS = [["doer", "Doer", "Hits almost everything"], ["skipper", "Skipper", "Misses most days"],
                    ["mixed", "Mixed", "Good weeks and bad"], ["fuzzy", "Fuzzy tasks", "Vague goals, no times"],
                    ["single", "Single task", "One non-negotiable"]];
  const PERSONA = Object.fromEntries(PERSONAS.map((p) => [p[0], p[1]]));
  const DAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]];   // Postgres dow
  const ICON = {
    wand: ["M5 19 17 7M14 4l1 2 2 1-2 1-1 2-1-2-2-1 2-1zM19 12l.6 1.4L21 14l-1.4.6L19 16l-.6-1.4L17 14l1.4-.6z"],
    plus: ["M12 5v14M5 12h14"],
    trash: ["M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"],
    flask: ["M9 3h6M10 3v6l-5.5 9.5A1.6 1.6 0 0 0 5.9 21h12.2a1.6 1.6 0 0 0 1.4-2.5L14 9V3", "M7.5 15h9"],
    phone: ["M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A16 16 0 0 1 4 5a1 1 0 0 1 1-1z"],
    mic: ["M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z", "M5 11a7 7 0 0 0 14 0M12 18v3"],
    alert: ["M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z", "M12 7.5v5.5M12 16.5v.01"],
  };
  const MODE = { setup: "Onboarding call", daily: "Daily call" };
  const NOT_READY = "Simulate or finish the onboarding call first";
  const ACTIVE = ["starting", "connecting", "live"];
  const CAP_SHOWN = 180;   // the bar's "about 3:00"; the call itself ends at Timing.capAgentSeconds

  // o: {root, post (the page's testPost), fetch (native, for the clips), ui: {el, svgEl, mmss, when, hhmm, callDays},
  // document, window, timers: {setTimeout, clearTimeout, setInterval, clearInterval}, navigate(tab), openUser(id, label)}.
  // Returns {show("testing" | "live"), reset()}.
  function mountTesting(o) {
    const { el, svgEl, mmss } = o.ui;
    const doc = o.document, win = o.window;
    // Called bare: a browser's timer functions throw "Illegal invocation" when called on another object.
    const { setTimeout, clearTimeout, setInterval, clearInterval } = o.timers;
    const post = userQueue(o.post);
    const clock = { now: () => Date.now(), after: (sec, fn) => { const id = setTimeout(fn, sec * 1000); return () => clearTimeout(id); } };
    let gen = 0, screen = "testing", users = null, notice = null, rowError = null, armedDelete = null;
    let call = null, callUser = null, tick = null, sdk = null, mic = "Microphone", live = null, csp = [];

    const icon = (name) => {
      const s = svgEl("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.8",
                               "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
      ICON[name].forEach((d) => s.append(svgEl("path", { d })));
      return s;
    };
    const btn = (text, cls, onClick, ic) => {
      const b = el("button", "btn" + (cls ? " " + cls : ""));
      b.type = "button";
      if (ic) b.append(icon(ic));
      if (text) b.append(text);
      b.addEventListener("click", onClick);
      return b;
    };
    const state = (ic, title, text, actions, bad, extra) => {
      const s = el("div", "state"), i = el("div", bad ? "ic bad" : "ic");
      i.append(icon(ic));
      s.append(i, el("b", null, title));
      if (text) s.append(el("span", null, text));
      if (extra) s.append(extra);
      if (actions) { const r = el("div", "row"); r.append(...actions); s.append(r); }
      const c = el("div", "card");
      c.append(s);
      return c;
    };
    const top = (title, ...rest) => { const t = el("div", "top"); t.append(el("h1", null, title), ...rest); return t; };
    const view = el("div", "stack"), modalHost = el("div");
    o.root.replaceChildren(view, modalHost);
    const show = (...nodes) => view.replaceChildren(...nodes);
    const fail = (r) => (r && r.json && typeof r.json.error === "string" ? r.json.error : "The server had a problem. Try again.");
    const callActive = () => !!call && ACTIVE.includes(call.state.phase);

    // A blocked request or source is the page's CSP at work: shown on the call screen (read on the first live call).
    doc.addEventListener("securitypolicyviolation", (e) => {
      csp.push(String(e.effectiveDirective || e.violatedDirective) + " " + String(e.blockedURI));
      if (screen === "live") render();
    });
    win.addEventListener("beforeunload", (e) => { if (callActive()) { e.preventDefault(); e.returnValue = ""; } });

    // ----- Testing (06)
    async function load() {
      const g = gen;
      if (!users) show(state("flask", "Loading test users…"));
      const r = await post({ op: "test_users" }).catch(() => null);
      if (g !== gen || screen !== "testing") return;
      if (!r || r.status !== 200 || !r.json || !Array.isArray(r.json.users)) {
        users = null;
        show(top("Testing"), state("alert", "Couldn't load test users", fail(r), [btn("Try again", "sm", load)], true));
        return;
      }
      users = r.json.users.filter((u) => u && typeof u === "object" && typeof u.user_id === "string");
      render();
    }

    // Daily call needs a set-up user with a call time (review C2); `tasks_today`, once the server sends it, must be > 0.
    const ready = (u) => !!(u.setup_completed_at && u.call_time) && u.tasks_today !== 0;

    function rowActions(u) {
      const acts = el("div", "row acts");
      if (!u.setup_completed_at) acts.append(btn(MODE.setup, "sm", () => startCall(u, "setup")));
      const daily = btn(MODE.daily, "sm", () => startCall(u, "daily"));
      if (!ready(u)) { daily.disabled = true; daily.setAttribute("title", NOT_READY); }
      acts.append(daily);
      if (!u.simulated) {
        const sim = btn("", "sm ghost", () => simulateModal(u), "wand");
        sim.setAttribute("aria-label", "Simulate data");
        acts.append(sim);
      }
      if (armedDelete === u.user_id) acts.append(btn("Really delete?", "sm danger", () => remove(u)));
      else {
        const del = btn("", "sm ghost danger", () => { armedDelete = u.user_id; render(); }, "trash");
        del.setAttribute("aria-label", "Delete");
        acts.append(del);
      }
      return acts;
    }

    function userCell(u) {
      const b = el("button", "linkbtn");
      b.type = "button";
      b.append(el("span", "ellip", u.email));
      b.addEventListener("click", () => o.openUser(u.user_id, u.email));
      const c = el("div", "cell2");
      c.append(b);
      if (u.label) c.append(el("span", "xs faint", u.label));
      return c;
    }

    function testingTable() {
      const t = el("table", "t"), thead = el("thead"), head = el("tr"), body = el("tbody");
      const cols = ["Test user", "Data", "Calls at", "Created", ""];
      cols.forEach((h, i) => {
        const th = el("th", i === 0 || i === 4 ? (i === 4 ? "n" : null) : "hide-sm", h);
        th.setAttribute("scope", "col");
        head.append(th);
      });
      thead.append(head);
      users.forEach((u) => {
        const tr = el("tr");
        const sim = u.simulated && typeof u.simulated === "object" ? u.simulated : null;
        const cells = [
          [null, userCell(u)],
          ["hide-sm", sim ? el("span", null, (PERSONA[sim.preset] || String(sim.preset)) + " · seed " + sim.seed) : el("span", "faint", "No data")],
          ["hide-sm", el("span", null, u.call_time ? o.ui.hhmm(u.call_time) + " · " + o.ui.callDays(u.call_days) : "—")],
          ["hide-sm", el("span", null, o.ui.when(u.created_at))],
          ["n wrap", rowActions(u)],
        ];
        cells.forEach(([cls, node]) => { const td = el("td", cls); td.append(node); tr.append(td); });
        body.append(tr);
        if (rowError && rowError.id === u.user_id) {
          const er = el("tr"), td = el("td");
          td.setAttribute("colspan", "5");
          td.append(el("div", "alert", rowError.text));
          er.append(td);
          body.append(er);
        }
      });
      t.append(thead, body);
      const tw = el("div", "tw"), c = el("div", "card");
      tw.append(t);
      c.append(tw);
      return c;
    }

    function renderTesting() {
      const parts = [top("Testing", el("span", "small faint", "Test users never get pushes or charges"),
                         btn("Simulate data", null, () => simulateModal(null), "wand"),
                         btn("Create test user", "primary", createModal, "plus"))];
      if (notice) parts.push(el("div", "alert plain", notice));
      parts.push(users.length ? testingTable()
        : state("flask", "No test users", "Create one, then simulate data or start a call.", [btn("Create test user", "sm primary", createModal)]));
      show(...parts);
    }

    async function remove(u) {
      const g = gen;
      armedDelete = null;
      rowError = null;
      render();
      const r = await post({ op: "test_user_delete", user_id: u.user_id }).catch(() => null);
      if (g !== gen) return;
      if (r && r.status === 200) { notice = "Deleted " + u.email + "."; load(); return; }
      rowError = { id: u.user_id, text: fail(r) };
      render();
    }

    // ----- Modals (07's pattern)
    function modal(title, body, actions) {
      const scrim = el("div", "scrim page"), m = el("div", "modal"), hd = el("div", "hd"), bd = el("div", "bd"), ft = el("div", "ft");
      m.setAttribute("role", "dialog");
      m.setAttribute("aria-modal", "true");
      m.setAttribute("aria-label", title);
      hd.append(el("h2", null, title), btn("Close", "sm ghost", closeModal));
      bd.append(...body);
      ft.append(...actions);
      m.append(hd, bd, ft);
      scrim.append(m);
      modalHost.replaceChildren(scrim);
    }
    function closeModal() { modalHost.replaceChildren(); }
    function field(label, control, hint) {
      const f = el("div", "field");
      f.append(el("label", null, label), control);
      if (hint) f.append(el("span", "hint", hint));
      return f;
    }
    function input(value, max) {
      const i = el("input", "input");
      i.value = value;
      if (max) i.setAttribute("maxlength", String(max));
      return i;
    }
    function errorBox() { const e = el("div", "alert"); e.hidden = true; return e; }
    function showError(box, text) { box.textContent = text; box.hidden = false; }

    async function createModal() {
      const g = gen;
      const label = input("", 40), coach = input("Coach", 30), voice = el("select", "input"), err = errorBox();
      const zone = input(Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Dubai", 64);
      voice.append(el("option", null, "Loading voices…"));
      const go = btn("Create", "primary", submit);
      go.disabled = true;
      modal("Create test user", [field("Label", label, "Only for you, in this list."), field("Coach name", coach), field("Voice", voice),
                                 field("Timezone", zone), el("div", "alert plain", "It isn't onboarded yet: its first call is the onboarding call, or simulate data instead."), err],
            [btn("Cancel", null, closeModal), go]);
      const r = await post({ op: "test_voices" }).catch(() => null);
      if (g !== gen) return;
      const voices = r && r.status === 200 && r.json && Array.isArray(r.json.voices) ? r.json.voices.filter((v) => v && typeof v.id === "string") : [];
      voice.replaceChildren(...voices.map((v) => { const op = el("option", null, String(v.label)); op.value = v.id; return op; }));
      if (!voices.length) { showError(err, fail(r)); return; }
      voice.value = voices[0].id;
      go.disabled = false;

      async function submit() {
        go.disabled = true;
        const body = { op: "test_user_create", coach_name: coach.value.trim().slice(0, 30) || "Coach", voice_id: voice.value,
                       timezone: zone.value.trim() || "Asia/Dubai" };
        if (label.value.trim()) body.label = label.value.trim().slice(0, 40);
        const res = await post(body).catch(() => null);
        if (g !== gen) return;
        go.disabled = false;
        if (!res || res.status !== 200 || !res.json || typeof res.json.password !== "string") { showError(err, fail(res)); return; }
        created(res.json);
      }
    }

    // The password is on screen once, then gone with the modal: never stored, logged or put in the list.
    function created(j) {
      const email = input(String(j.email)), pw = input(j.password);
      email.setAttribute("readonly", "");
      pw.setAttribute("readonly", "");
      modal("Test user created", [field("Email", email), field("Password", pw, "Shown once. Use it to sign in on the simulator or a phone.")],
            [btn("Done", "primary", () => { closeModal(); notice = null; load(); })]);
    }

    function simulateModal(forUser) {
      const free = users.filter((u) => !u.simulated);
      if (!free.length) { notice = "Every test user already has simulated data. Create a new one first."; render(); return; }
      const g = gen;
      const who = el("select", "input");
      free.forEach((u) => { const op = el("option", null, u.email); op.value = u.user_id; who.append(op); });
      who.value = (forUser || free[0]).user_id;
      let preset = "mixed";
      const cards = el("div", "persona");
      const paint = () => cards.replaceChildren(...PERSONAS.map(([id, name, blurb]) => {
        const l = el("label", id === preset ? "on" : ""), r = el("input");
        r.type = "radio";
        r.setAttribute("name", "persona");
        r.checked = id === preset;
        r.addEventListener("change", () => { preset = id; paint(); });
        l.append(r, el("b", null, name), el("span", null, blurb));
        return l;
      }));
      paint();
      const seed = input(String(Math.floor(Math.random() * 10000)), 10), time = input("21:00", 5), err = errorBox();
      time.type = "time";
      const on = new Set(DAYS.map((d) => d[0])), chips = el("div", "chips");
      DAYS.forEach(([d, name]) => {
        const c = el("button", "chip", name);
        c.type = "button";
        c.setAttribute("aria-pressed", "true");
        c.addEventListener("click", () => { if (on.has(d)) on.delete(d); else on.add(d); c.setAttribute("aria-pressed", String(on.has(d))); });
        chips.append(c);
      });
      const grid = el("div", "grid g-2e");
      grid.append(field("Seed", seed, "Same seed, same data."), field("Call time", time));
      const go = btn("Simulate", "primary", submit);
      modal("Simulate data", [field("User", who), field("Persona", cards), grid, field("Call days", chips),
                              el("div", "alert plain", "Adds tasks for today and yesterday and finishes setup. Once per test user. Real users can't be selected."), err],
            [btn("Cancel", null, closeModal), go]);

      async function submit() {
        const n = Number(seed.value.trim());
        if (!/^\d{1,10}$/.test(seed.value.trim()) || n > 2147483647) { showError(err, "The seed is a whole number from 0 to 2147483647."); return; }
        if (!/^\d{2}:\d{2}$/.test(time.value) || !on.size) { showError(err, "Pick a call time and at least one day."); return; }
        go.disabled = true;
        const res = await post({ op: "simulate", user_id: who.value, preset, seed: n, call_time: time.value,
                                 call_days: DAYS.map((d) => d[0]).filter((d) => on.has(d)) }).catch(() => null);
        if (g !== gen) return;
        go.disabled = false;
        if (!res || res.status !== 200 || !res.json) { showError(err, fail(res)); return; }
        const j = res.json;
        closeModal();
        notice = "Simulated " + (PERSONA[j.preset] || String(j.preset)) + " · seed " + j.seed + ": " + j.tasks + " tasks, " + j.ticked + " ticked.";
        load();
      }
    }

    // ----- The call (08, 11)
    function loadSdk() {
      if (sdk) return sdk;
      sdk = new Promise((resolve, reject) => {
        const s = doc.createElement("script");
        s.src = VENDOR.src;
        s.integrity = VENDOR.integrity;
        s.addEventListener("load", () => (win.ElevenLabsClient ? resolve(win.ElevenLabsClient) : reject(new Error("no SDK"))));
        s.addEventListener("error", () => { sdk = null; reject(new Error("The call library didn't load.")); });
        doc.head.append(s);
      });
      return sdk;
    }

    let playing = null;
    const clips = {
      fetch: (url) => o.fetch(url, { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" })
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
        .then((b) => (b.byteLength ? b : Promise.reject(new Error("empty")))),
      play: (bytes) => new Promise((resolve) => {
        const url = win.URL.createObjectURL(new win.Blob([bytes], { type: "audio/mpeg" }));
        const a = new win.Audio(url);
        let done = false;
        const end = (ok) => { if (done) return; done = true; playing = null; win.URL.revokeObjectURL(url); resolve(ok); };
        playing = { a, end };
        a.addEventListener("ended", () => end(true));
        a.addEventListener("error", () => end(false));
        a.play().catch(() => end(false));
      }),
      stop: () => { if (playing) { playing.a.pause(); playing.end(false); } },
    };

    function startCall(u, mode) {
      if (callActive()) { o.navigate("live"); return; }
      callUser = u;
      csp = [];
      rowError = null;
      call = createCall({ userId: u.user_id, mode, post, loadSdk, clock, clips, online: () => win.navigator.onLine !== false,
                          onChange: changed });
      o.navigate("live");
      if (screen === "live") render();   // "Call again" is already on the screen
      call.start();
    }

    let wasLive = false;
    function changed(st) {
      if (st.phase === "live" && !wasLive) { wasLive = true; micName(); }
      if (st.phase !== "live") wasLive = false;
      if (screen === "live") render();
    }
    function micName() {
      const md = win.navigator.mediaDevices;
      if (!md || !md.enumerateDevices) return;
      md.enumerateDevices().then((ds) => {
        const d = ds.find((x) => x.kind === "audioinput" && x.deviceId === "default") || ds.find((x) => x.kind === "audioinput");
        if (d && d.label) { mic = d.label; if (screen === "live") render(); }
      }).catch(() => {});
    }

    // The clock, the bar and the mic meter move on their own; everything else redraws on a change.
    function liveTick() {
      if (tick) return;
      tick = setInterval(() => {
        if (!live || !call || call.state.phase !== "live") return;
        const secs = (Date.now() - call.state.connectedAt) / 1000;
        live.timer.textContent = mmss(secs);
        live.fill.style.width = Math.min(100, secs / CAP_SHOWN * 100).toFixed(1) + "%";
        live.left.textContent = mmss(Math.max(0, CAP_SHOWN - secs)) + " left";
        live.level.style.width = Math.round(Math.min(1, call.inputVolume()) * 100) + "%";
      }, 250);
    }

    function crumbs() {
      const c = el("div", "crumbs"), b = el("button", null, "Testing");
      b.type = "button";
      b.addEventListener("click", () => o.navigate("testing"));
      c.append(b, el("span", null, "/"), el("span", "here", "Live call"));
      return c;
    }

    function transcriptCard(st) {
      const c = el("div", "card"), hd = el("div", "hd"), bd = el("div", "bd tx");
      const isLive = st.phase === "live";
      hd.append(el("h2", null, isLive ? "Live transcript" : "Transcript"), el("span", "small faint", isLive ? "Updates as you talk" : "As heard in this browser"));
      st.lines.forEach((l) => {
        const line = el("div", "line " + (l.who === "coach" ? "coach" : "user"));
        line.append(el("span", "t", mmss(l.t)), el("span", "who", l.who === "coach" ? "Coach" : "You"), el("span", null, l.text));
        bd.append(line);
      });
      if (!st.lines.length) bd.append(el("span", "faint", "Nothing said yet."));
      c.append(hd, bd);
      return c;
    }

    function callbox(st) {
      const box = el("div", "card callbox"), status = el("div", "status");
      status.append(el("span", "st live", st.ending ? "Ending" : "Live"), el("span", null, "· " + MODE[st.mode]));
      const secs = (Date.now() - st.connectedAt) / 1000;
      const timer = el("div", "timer", mmss(secs)), cap = el("div", "cap"), bar = el("div", "bar"), fill = el("i"), lbl = el("div", "lbl");
      const left = el("span", null, mmss(Math.max(0, CAP_SHOWN - secs)) + " left");
      fill.style.width = Math.min(100, secs / CAP_SHOWN * 100).toFixed(1) + "%";
      bar.append(fill);
      lbl.append(el("span", null, "Calls end at about 3:00"), left);
      cap.append(bar, lbl);
      const voice = el("div", "voice"), wave = el("div", st.speaking ? "wave" : "wave idle");
      wave.setAttribute("aria-hidden", "true");
      [8, 14, 10, 16, 7].forEach((h) => { const i = el("i"); i.style.height = h + "px"; wave.append(i); });
      voice.append(wave, el("span", null, st.speaking ? "Coach speaking" : "Coach listening"));
      const meter = el("div", "meter"), mbar = el("div", "bar"), level = el("i");
      level.style.width = "0%";
      mbar.append(level);
      meter.append(icon("mic"), el("span", null, st.muted ? "Muted" : mic), mbar);
      const ctl = el("div", "callctl"), mute = btn(st.muted ? "Unmute" : "Mute", "lg", () => call.setMuted(!st.muted), "mic");
      mute.disabled = st.ending;
      ctl.append(mute, btn("Hang up", "lg end", () => call.hangUp(), "phone"));
      const seed = callUser.simulated && typeof callUser.simulated === "object" ? " · seed " + callUser.simulated.seed : "";
      box.append(status, timer, cap, voice, meter, ctl, el("div", "xs faint", callUser.email + seed));
      live = { timer, fill, left, level };
      return box;
    }

    const cspAlert = () => (csp.length ? [el("div", "alert", "Blocked by the page's security policy: " + csp.join("; "))] : []);

    function renderLive() {
      live = null;
      if (!call || call.state.phase === "cancelled") {
        show(top("Live call"), state("phone", "No call in progress", "Start one from Testing.", [btn("Go to Testing", "sm", () => o.navigate("testing"))]));
        return;
      }
      const st = call.state, again = () => startCall(callUser, st.mode), back = btn("Back to Testing", "sm", () => o.navigate("testing"));
      const head = [crumbs(), top("Live call", el("span", "small faint", "This laptop is the phone")), ...cspAlert()];
      if (st.phase === "starting" || st.phase === "connecting") {
        show(...head, state("phone", "Connecting…", "Starting the coach. Calls are recorded.", [btn("Cancel", "sm", () => call.hangUp())]));
      } else if (st.phase === "failed" && st.micBlocked) {
        show(...head, state("mic", "Microphone is blocked", "Allow microphone access for this site in the browser, then try again.", [btn("Try again", "sm", again)], true));
      } else if (st.phase === "failed") {
        show(...head, state("alert", "Couldn't start the call", st.error, [back], true));
      } else if (st.phase === "live") {
        const grid = el("div", "call");
        grid.append(callbox(st), transcriptCard(st));
        show(...head, grid);
      } else {
        show(...head, ended(st, again), transcriptCard(st));
      }
    }

    // After the call (b1, review C3): what the page itself knows. The recording and the saves come with part (c).
    function ended(st, again) {
      const dropped = st.phase === "dropped";
      const sent = !st.result ? "Sending the end of the call…"
        : st.result.status === 200 ? "The server recorded the end of the call."
        : "The server didn't take the end of the call (" + (st.result.status || "offline") + ").";
      const facts = el("div", "cell2");
      facts.append(el("span", "small", MODE[st.mode] + " · " + mmss(st.duration) + " · " + callUser.email),
                   el("span", "small faint", "Call " + st.callId), el("span", "small faint", sent));
      const title = dropped ? "Call dropped at " + mmss(st.duration) : "Call ended at " + mmss(st.duration);
      const text = dropped ? "The connection was lost. The transcript up to " + mmss(st.duration) + " was kept." : null;
      return state(dropped ? "alert" : "phone", title, text, [btn("Call again", "sm primary", again)], dropped, facts);
    }

    function render() {
      if (screen === "live") renderLive();
      else if (users) renderTesting();
    }

    return {
      show(which) {
        screen = which === "live" ? "live" : "testing";
        closeModal();
        if (screen === "live") { liveTick(); render(); return; }
        armedDelete = null;
        load();
      },
      // Sign-out: a live call is hung up first (its `ended` leaves while the token still holds), then nothing is kept.
      reset() {
        gen++;
        if (call) { call.flush(); call.hangUp(); }
        if (tick) clearInterval(tick);
        call = null; callUser = null; users = null; notice = null; rowError = null; armedDelete = null; tick = null; live = null;
        csp = [];
        screen = "testing";
        closeModal();
        view.replaceChildren();
      },
      busy: callActive,
    };
  }

  const freeze = (o) => Object.freeze(o);
  Object.defineProperty(root, "OfficeCalls", {
    value: freeze({
      HangUpRule: freeze(HangUpRule), HangUpTurn: freeze(HangUpTurn), parseCodeEnding, callTimeChanged,
      WrapNudge: freeze(WrapNudge), Timing: freeze(Timing),
      VENDOR, HANGUP, BYE, userQueue, createCall, mountTesting,
    }),
    writable: false,
    configurable: false,
    enumerable: false,
  });
})(globalThis);
