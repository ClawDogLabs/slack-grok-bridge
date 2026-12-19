// Offline tests for the bot loop cap: count a bot's thread messages only
// since the most recent human post. BOT_REPLY_CAP (default 3) still bounds
// bot-only loops. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, {
  slackSignature,
  botRepliesSinceLastHuman,
  isHumanThreadPost,
} from "../src/index.js";

const SECRET = "test-signing-secret";
const ME = "UOWN1";
const MY_BOT = "BOWN1";
const PEER_BOT = "BPEER1";
const PEER_USER = "UPEER1";
const OTHER_BOT = "BOTHER1";
const HUMAN = "UHUMAN1";
const ROOM = "CROOM1";
const THREAD = "1000.000001";
const HOOK = "https://grok.test/hook";

test("isHumanThreadPost treats only non-bot posts as human", () => {
  assert.equal(isHumanThreadPost({ user: HUMAN, text: "hi", ts: "1" }), true);
  assert.equal(isHumanThreadPost({ user: HUMAN, subtype: "file_share", ts: "1" }), true);
  assert.equal(isHumanThreadPost({ bot_id: PEER_BOT, user: PEER_USER, ts: "1" }), false);
  assert.equal(isHumanThreadPost({ subtype: "bot_message", user: PEER_USER, ts: "1" }), false);
  assert.equal(isHumanThreadPost(null), false);
});

test("bot-only loop is still capped at BOT_REPLY_CAP", () => {
  const root = { ts: THREAD, user: HUMAN, text: "start" };
  const bots = [1, 2, 3, 4, 5].map((i) => ({
    ts: `1000.00000${i}`, bot_id: PEER_BOT, user: PEER_USER, subtype: "bot_message",
  }));
  // Including the current (4th) bot message, count is 4 > 3.
  assert.equal(botRepliesSinceLastHuman([root, ...bots.slice(0, 3)], PEER_BOT, bots[2].ts), 3);
  assert.equal(botRepliesSinceLastHuman([root, ...bots.slice(0, 4)], PEER_BOT, bots[3].ts), 4);
  assert.equal(botRepliesSinceLastHuman([root, ...bots], PEER_BOT, bots[4].ts) > 3, true);
  // Other bots do not count toward this bot's cap.
  const mixed = [root, ...bots.slice(0, 2), { ts: "1000.000008", bot_id: OTHER_BOT, subtype: "bot_message" }, bots[2]];
  assert.equal(botRepliesSinceLastHuman(mixed, PEER_BOT, bots[2].ts), 3);
});

test("a human reply resets the count for later bot messages", () => {
  const msgs = [
    { ts: THREAD, user: HUMAN, text: "start" },
    { ts: "1001.1", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1001.2", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1001.3", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1001.4", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1002.1", user: HUMAN, text: "still going?" },
    { ts: "1002.2", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1002.3", bot_id: PEER_BOT, subtype: "bot_message" },
  ];
  // Fourth bot message before the human would be capped (4 > 3).
  assert.equal(botRepliesSinceLastHuman(msgs, PEER_BOT, "1001.4"), 4);
  // After the human, only the two later bot messages count.
  assert.equal(botRepliesSinceLastHuman(msgs, PEER_BOT, "1002.3"), 2);
  // A later human not yet visible at this eventTs must not shrink the earlier count.
  assert.equal(botRepliesSinceLastHuman(msgs, PEER_BOT, "1001.4"), 4);
});

test("unsorted replies still use the most recent human before the event", () => {
  const msgs = [
    { ts: "1002.2", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1002.1", user: HUMAN, text: "reset" },
    { ts: "1001.1", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: THREAD, user: HUMAN, text: "start" },
    { ts: "1002.3", bot_id: PEER_BOT, subtype: "bot_message" },
  ];
  assert.equal(botRepliesSinceLastHuman(msgs, PEER_BOT, "1002.3"), 2);
});

function memKV() {
  const m = new Map();
  return { get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}

function baseEnv() {
  return {
    SLACK_SIGNING_SECRET: SECRET,
    SLACK_BOT_TOKEN: "xoxb-test",
    GROK_WEBHOOK_URL: HOOK,
    OWN_USER_ID: ME,
    OWN_BOT_ID: MY_BOT,
    ALLOW_BOT_IDS: PEER_BOT,
    ALLOW_BOT_USER_IDS: PEER_USER,
    BOT_REPLY_CAP: "3",
    HONCHO_READ: "0",
    HONCHO_INGEST: "0",
    SILENT_RECORD: "0",
    STICKY_THREADS: "0",
    PRIVROOM_SYNTHESIZE: "0",
    HOLD_ACK: "false",
    FORWARD_WAKE: "",
    PRIVROOM_STATE: memKV(),
  };
}

function mention(extra = {}) {
  return {
    type: "app_mention",
    channel: ROOM,
    channel_type: "channel",
    user: PEER_USER,
    bot_id: PEER_BOT,
    text: `<@${ME}> ping`,
    ts: "1004.000001",
    thread_ts: THREAD,
    ...extra,
  };
}

async function send(env, event, replies) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    let body = null;
    if (init?.body) {
      try { body = JSON.parse(init.body); } catch { body = String(init.body); }
    }
    calls.push({ url: u, body });
    if (u.startsWith(HOOK)) return new Response("ok");
    if (u.includes("conversations.replies")) {
      const msgs = typeof replies === "function" ? replies() : (replies || []);
      return new Response(JSON.stringify({ ok: true, messages: msgs }));
    }
    if (u.includes("conversations.info")) {
      return new Response(JSON.stringify({ ok: true, channel: { is_im: false, is_mpim: false, is_group: false } }));
    }
    if (u.includes("chat.postMessage") || u.includes("reactions.add") || u.includes("assistant.threads")) {
      return new Response(JSON.stringify({ ok: true, ts: "555.1" }));
    }
    if (u.includes("users.info")) {
      return new Response(JSON.stringify({ ok: true, user: { id: "U", profile: {} } }));
    }
    return new Response(JSON.stringify({ ok: true }));
  };
  const logs = [];
  const prevLog = console.log;
  console.log = (...a) => logs.push(a.map(String).join(" "));
  const raw = JSON.stringify({ type: "event_callback", event_id: "Ev-cap", event });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await slackSignature(SECRET, ts, raw);
  const tasks = [];
  try {
    const res = await worker.fetch(new Request("https://relay.test/slack/events", {
      method: "POST", body: raw, headers: { "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
    }), env, { waitUntil: (p) => tasks.push(p) });
    await Promise.all(tasks);
    return { res, calls, logs };
  } finally {
    globalThis.fetch = prev;
    console.log = prevLog;
  }
}

const wakes = (calls) => calls.filter((c) => c.url.startsWith(HOOK));
const capLogs = (logs) => logs.filter((l) => l.includes("debug: bot reply cap drop"));

test("worker: bot-only loop past BOT_REPLY_CAP is dropped and logged", async () => {
  const ev = mention({ ts: "1000.000005" });
  const replies = [
    { ts: THREAD, user: HUMAN, text: "start" },
    { ts: "1000.000002", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 1` },
    { ts: "1000.000003", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 2` },
    { ts: "1000.000004", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 3` },
    { ts: "1000.000005", bot_id: PEER_BOT, subtype: "bot_message", text: ev.text },
  ];
  const { res, calls, logs } = await send(baseEnv(), ev, replies);
  assert.equal(res.status, 200);
  assert.equal(wakes(calls).length, 0, "capped bot mention must not wake Grok");
  assert.ok(capLogs(logs).length >= 1, "cap drop must be debug-logged");
  assert.ok(capLogs(logs).some((l) => l.includes("count") && l.includes("4") && l.includes("cap") && l.includes("3")));
  assert.ok(!logs.join("\n").includes("xoxb-"));
});

test("worker: third bot message in a bot-only stretch still wakes", async () => {
  const ev = mention({ ts: "1000.000004" });
  const replies = [
    { ts: THREAD, user: HUMAN, text: "start" },
    { ts: "1000.000002", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 1` },
    { ts: "1000.000003", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 2` },
    { ts: "1000.000004", bot_id: PEER_BOT, subtype: "bot_message", text: ev.text },
  ];
  const { calls, logs } = await send(baseEnv(), ev, replies);
  assert.equal(wakes(calls).length, 1, "3rd bot message is still under the cap");
  assert.equal(capLogs(logs).length, 0);
});

test("worker: a human reply resets the cap so a later bot tag wakes", async () => {
  const ev = mention({ ts: "1002.000002" });
  const replies = [
    { ts: THREAD, user: HUMAN, text: "start" },
    { ts: "1000.000002", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 1` },
    { ts: "1000.000003", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 2` },
    { ts: "1000.000004", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 3` },
    { ts: "1000.000005", bot_id: PEER_BOT, subtype: "bot_message", text: `<@${ME}> 4` },
    { ts: "1002.000001", user: HUMAN, text: "please look again" },
    { ts: "1002.000002", bot_id: PEER_BOT, subtype: "bot_message", text: ev.text },
  ];
  const { calls, logs } = await send(baseEnv(), ev, replies);
  assert.equal(wakes(calls).length, 1, "human reply must reset the bot cap");
  assert.equal(capLogs(logs).length, 0);
});

test("worker: cap applies again after a reset once BOT_REPLY_CAP more bot messages land", async () => {
  const ev = mention({ ts: "1002.000005" });
  const replies = [
    { ts: THREAD, user: HUMAN, text: "start" },
    { ts: "1000.000002", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1000.000003", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1000.000004", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1002.000001", user: HUMAN, text: "reset" },
    { ts: "1002.000002", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1002.000003", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1002.000004", bot_id: PEER_BOT, subtype: "bot_message" },
    { ts: "1002.000005", bot_id: PEER_BOT, subtype: "bot_message", text: ev.text },
  ];
  const { calls, logs } = await send(baseEnv(), ev, replies);
  assert.equal(wakes(calls).length, 0);
  assert.ok(capLogs(logs).some((l) => l.includes("count 4")));
});

test("worker: human mentions are never capped", async () => {
  const ev = {
    type: "app_mention",
    channel: ROOM,
    channel_type: "channel",
    user: HUMAN,
    text: `<@${ME}> hi`,
    ts: "1003.1",
    thread_ts: THREAD,
  };
  const { calls, logs } = await send(baseEnv(), ev, [
    { ts: THREAD, user: HUMAN, text: "start" },
    ev,
  ]);
  assert.equal(wakes(calls).length, 1);
  assert.equal(capLogs(logs).length, 0);
});

test("worker: top-level bot mention (no thread_ts) is not capped", async () => {
  const ev = mention({ ts: "2000.1", thread_ts: undefined });
  delete ev.thread_ts;
  const { calls, logs } = await send(baseEnv(), ev, []);
  assert.equal(wakes(calls).length, 1);
  assert.equal(capLogs(logs).length, 0);
});

test("worker: replies lookup failure fail-closes and logs for bots", async () => {
  const ev = mention({ ts: "1000.000002" });
  const env = baseEnv();
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    let body = null;
    if (init?.body) {
      try { body = JSON.parse(init.body); } catch { body = String(init.body); }
    }
    calls.push({ url: u, body });
    if (u.includes("conversations.replies")) {
      return new Response(JSON.stringify({ ok: false, error: "internal_error" }));
    }
    if (u.startsWith(HOOK)) return new Response("ok");
    return new Response(JSON.stringify({ ok: true }));
  };
  const logs = [];
  const prevLog = console.log;
  console.log = (...a) => logs.push(a.map(String).join(" "));
  const raw = JSON.stringify({ type: "event_callback", event_id: "Ev-fail", event: ev });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await slackSignature(SECRET, ts, raw);
  const tasks = [];
  try {
    const res = await worker.fetch(new Request("https://relay.test/slack/events", {
      method: "POST", body: raw, headers: { "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
    }), env, { waitUntil: (p) => tasks.push(p) });
    await Promise.all(tasks);
    assert.equal(res.status, 200);
    assert.equal(wakes(calls).length, 0);
    assert.ok(logs.some((l) => l.includes("debug: bot reply cap drop") && l.includes("replies_unavailable")));
  } finally {
    globalThis.fetch = prev;
    console.log = prevLog;
  }
});
