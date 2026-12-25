const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");
const { Collection } = require("discord.js");

process.env.ASK_API_URL = "http://ask.test/";
process.env.ASK_API_KEY = "test-key";
process.env.ASK_CHANNEL_IDS = "room, other";
const ask = require("../ask");

const ME = "999";
const ANSWER = {
  id: "abc",
  status: "found",
  answer: "ตอบ [1][2] ค [3]",
  sources: [
    { n: 1, source: "erp/a.md", status: "active" },
    { n: 2, source: "erp/b.md", status: "draft" },
    { n: 3, source: "erp/a.md", status: "active" },
  ],
  draft_sources: ["erp/b.md"],
  searched_as: "ถาม",
};
let calls;
let status;
let payload;

beforeEach(() => {
  calls = [];
  status = 200;
  payload = ANSWER;
  global.fetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: opts.body && JSON.parse(opts.body) });
    return new Response(JSON.stringify(payload), { status });
  };
});

function channel(id = "room", thread = null) {
  const sent = [];
  return {
    id,
    sent,
    isThread: () => Boolean(thread),
    ...thread,
    sendTyping: async () => {},
    send: async (m) => sent.push(m),
  };
}

function command({ ch = channel(), draft = null, threadFails = false } = {}) {
  const out = { replies: [], edits: [], threads: [] };
  return {
    out,
    channelId: ch.id,
    channel: ch,
    user: { id: "u1" },
    deferred: false,
    options: { getString: () => " ถาม ", getBoolean: () => draft },
    reply: async (m) => out.replies.push(m),
    async deferReply() {
      this.deferred = true;
    },
    fetchReply: async () => ({
      id: "reply1",
      startThread: async (o) => {
        if (threadFails) throw new Error("Missing Permissions");
        out.threads.push(o);
      },
    }),
    editReply: async (m) => out.edits.push(m),
  };
}

function message({ ch = channel(), content = `<@${ME}> ถาม`, mentions = [ME] } = {}) {
  const out = { replies: [], thread: channel("msg1") };
  return {
    out,
    id: "msg1",
    system: false,
    content,
    channelId: ch.id,
    channel: ch,
    author: { id: "u1" },
    client: { user: { id: ME } },
    mentions: { users: new Collection(mentions.map((id) => [id, { id }])) },
    reply: async (m) => out.replies.push(m),
    startThread: async () => out.thread,
  };
}

const botThread = { parentId: "room", ownerId: ME };

test("ห้องที่ไม่อนุญาต ไม่เรียก API", async () => {
  const i = command({ ch: channel("secret") });
  await ask.handleAskCommand(i);
  const m = message({ ch: channel("secret") });
  await ask.handleAskMessage(m);
  assert.equal(calls.length, 0);
  assert.equal(i.out.replies.length, 1);
});

test("/ask ตอบ เปิด thread และใช้ id ข้อความเป็นเลขบทสนทนา", async () => {
  const i = command();
  await ask.handleAskCommand(i);
  assert.equal(calls[0].url, "http://ask.test/ask");
  assert.equal(calls[0].headers["X-API-Key"], "test-key");
  assert.deepEqual(calls[0].body, {
    question: "ถาม",
    channel: "discord",
    conversation_id: "reply1",
    user: "u1",
    include_draft: true,
  });
  assert.equal(i.out.threads.length, 1);
  assert.deepEqual(i.out.edits[0].allowedMentions, { parse: [] });
});

test("/ask draft:false และใช้ใน thread ไม่เปิด thread ซ้อน", async () => {
  const i = command({ ch: channel("t1", botThread), draft: false });
  await ask.handleAskCommand(i);
  assert.equal(calls[0].body.include_draft, false);
  assert.equal(calls[0].body.conversation_id, "t1");
  assert.equal(i.out.threads.length, 0);
});

test("เปิด thread ไม่ได้ ยังได้คำตอบ", async () => {
  const i = command({ threadFails: true });
  await ask.handleAskCommand(i);
  assert.equal(i.out.edits.length, 1);
  assert.ok(i.out.edits[0].embeds);
});

test("API ล้ม แจ้งผู้ใช้", async () => {
  for (const [code, text] of [[429, /โควตา/], [503, /ไม่พร้อม/], [500, /ข้อผิดพลาด/]]) {
    status = code;
    const i = command();
    await ask.handleAskCommand(i);
    assert.match(i.out.edits[0], text);
  }
});

test("mention เปิด thread แล้วตอบในนั้น", async () => {
  const m = message();
  await ask.handleAskMessage(m);
  assert.equal(calls[0].body.question, "ถาม");
  assert.equal(calls[0].body.conversation_id, "msg1");
  assert.equal(m.out.thread.sent.length, 1);
});

test("ถามต่อใน thread ของบอทไม่ต้อง mention", async () => {
  const ch = channel("t1", botThread);
  await ask.handleAskMessage(message({ ch, content: "แล้วล่ะ", mentions: [] }));
  assert.equal(calls[0].body.conversation_id, "t1");
  assert.equal(ch.sent.length, 1);
});

test("ข้อความที่ไม่ใช่คำถามถึงบอท ไม่ตอบ", async () => {
  await ask.handleAskMessage(message({ content: "คุยทั่วไป", mentions: [] }));
  await ask.handleAskMessage(message({ content: `<@${ME}>` }));
  await ask.handleAskMessage(message({ ch: channel("t1", botThread), content: "<@5> ดูหน่อย", mentions: ["5"] }));
  await ask.handleAskMessage(
    message({ ch: channel("t2", { parentId: "room", ownerId: "5" }), content: "คุยกัน", mentions: [] })
  );
  // กดตอบกลับข้อความบอท ไม่ได้พิมพ์ mention เอง
  await ask.handleAskMessage(message({ content: "ขอบคุณ", mentions: [ME] }));
  assert.equal(calls.length, 0);
});

test("การ์ดคำตอบ รวมไฟล์ซ้ำ ติดป้าย draft และไม่เกินขนาดของ Discord", () => {
  const e = ask.buildAnswer("ถาม", { ...ANSWER, answer: "ก".repeat(9000), searched_as: "คำถามเต็ม" }).embeds[0].toJSON();
  assert.equal(e.description.length, 4096);
  assert.equal(e.fields.at(-1).value, "[1][3] a.md\n[2] b.md ⚠️ draft");
  assert.match(e.fields[0].name, /draft/);
  assert.equal(e.footer.text, "ค้นด้วย: คำถามเต็ม");
  const none = ask.buildAnswer("ถาม", { ...ANSWER, sources: [], draft_sources: [] });
  assert.equal(none.components[0].components.length, 2);
  assert.equal(none.embeds[0].toJSON().fields, undefined);
});

test("ปุ่ม feedback และดูต้นฉบับ", async () => {
  const edits = [];
  const press = (customId) => ({
    customId,
    isButton: () => true,
    channelId: "room",
    channel: channel(),
    user: { id: "u2" },
    deferReply: async () => {},
    editReply: async (m) => edits.push(m),
  });
  assert.ok(ask.isAskButton(press("ask:up:abc")));
  assert.ok(!ask.isAskButton(press("other")));
  await ask.handleAskButton(press("ask:down:abc"));
  assert.equal(calls[0].url, "http://ask.test/answers/abc/feedback");
  assert.deepEqual(calls[0].body, { user: "u2", value: -1 });
  payload = { sources: [{ n: 1, source: "a.md", status: "active", text: "ต้นฉบับ" }] };
  await ask.handleAskButton(press("ask:src:abc"));
  assert.match(edits[1].files[0].attachment.toString(), /ต้นฉบับ/);
});
