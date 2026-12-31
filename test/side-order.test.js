const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");

process.env.SIDE_ORDER_API_BASE = "http://side-order.test";
process.env.SIDE_ORDER_ALLOWED_USER_ID = "owner-1";
const sideOrder = require("../side-order");

let calls;
let status;
let responder;

beforeEach(() => {
  calls = [];
  status = 200;
  responder = () => ({});
  global.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ url, method: opts.method || "GET", body });
    const data = responder(url, opts.method || "GET", body);
    return new Response(JSON.stringify(data), { status });
  };
});

function makeCommand({ userId = "owner-1", strings = {}, integers = {} } = {}) {
  const out = { replies: [], edits: [], deferred: false };
  return {
    out,
    user: { id: userId },
    options: {
      getString: (name) => (name in strings ? strings[name] : null),
      getInteger: (name) => (name in integers ? integers[name] : null),
    },
    reply: async (m) => out.replies.push(m),
    deferReply: async () => {
      out.deferred = true;
    },
    editReply: async (m) => out.edits.push(m),
  };
}

function makeButton(customId, userId = "owner-1") {
  const out = { replies: [], edits: [], deferred: false };
  return {
    out,
    customId,
    isButton: () => true,
    user: { id: userId },
    reply: async (m) => out.replies.push(m),
    deferReply: async () => {
      out.deferred = true;
    },
    editReply: async (m) => out.edits.push(m),
  };
}

test("ผู้ใช้ที่ไม่ได้รับอนุญาตถูกบล็อกและไม่เรียก API", async () => {
  const iIdea = makeCommand({ userId: "stranger", strings: { text: "แอบเพิ่ม" } });
  await sideOrder.handleIdeaCommand(iIdea);
  const iNext = makeCommand({ userId: "stranger" });
  await sideOrder.handleNextCommand(iNext);
  const iBtn = makeButton("so:start:1", "stranger");
  await sideOrder.handleSideOrderButton(iBtn);

  assert.equal(calls.length, 0);
  assert.equal(iIdea.out.replies.length, 1);
  assert.equal(iNext.out.replies.length, 1);
  assert.equal(iBtn.out.replies.length, 1);
});

test("/idea ส่ง rawInput + source:discord + target ไป /api/items และแนบปุ่ม", async () => {
  responder = () => ({
    item: {
      id: 42,
      title: "ย้าย discordbot เข้า argocd",
      status: "planned",
      domain: "infra",
      effort: "medium",
      projectName: "K8s GitOps Apps",
      scheduleBucket: "tonight",
      note: "ทำคืนนี้",
    },
  });

  const i = makeCommand({
    strings: {
      text: "ย้าย discordbot เข้า argocd #infra @medium",
      target: "tonight",
      note: "ทำคืนนี้",
    },
  });
  await sideOrder.handleIdeaCommand(i);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://side-order.test/api/items");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body, {
    rawInput: "ย้าย discordbot เข้า argocd #infra @medium",
    source: "discord",
    note: "ทำคืนนี้",
    status: "planned",
    scheduleBucket: "tonight",
  });

  const reply = i.out.edits[0];
  assert.equal(reply.embeds.length, 1);
  const btnIds = reply.components[0].components.map((b) => b.toJSON().custom_id);
  assert.deepEqual(btnIds, ["so:start:42", "so:queue:42"]);
});

test("/next ดึง /api/board และ /api/next พร้อมปุ่มเริ่มงานและปิดงาน #1", async () => {
  responder = (url) => {
    if (url.endsWith("/api/board")) {
      return {
        items: [
          {
            id: 7,
            title: "เขียน unit tests",
            status: "doing",
            domain: "side-project",
            effort: "medium",
            scheduleBucket: "tonight",
          },
        ],
        recentStats: { wipCount: 2 },
        settings: { wipLimit: 3 },
      };
    }
    return {
      recommendations: [
        {
          item: {
            id: 11,
            title: "จัดสายไฟโต๊ะคอม",
            domain: "non-code",
            effort: "quick",
            scheduleBucket: "tonight",
          },
          score: 85,
          reasons: ["ลงไว้คืนนี้", "ตรงเวลา quick (<30 นาที)"],
        },
        {
          item: {
            id: 12,
            title: "อัปเดต Helm chart",
            domain: "infra",
            effort: "quick",
            scheduleBucket: "this_week",
          },
          score: 63,
          reasons: ["อยู่ในแผนสัปดาห์นี้"],
        },
      ],
    };
  };

  const i = makeCommand({
    integers: { minutes: 20 },
    strings: { mode: "all", energy: "low" },
  });
  await sideOrder.handleNextCommand(i);

  assert.equal(calls.length, 2);
  const nextCall = calls.find((c) => c.url.endsWith("/api/next"));
  assert.deepEqual(nextCall.body, {
    availableMinutes: 20,
    domain: "all",
    energy: "low",
  });

  const reply = i.out.edits[0];
  const embedJson = reply.embeds[0].toJSON();
  assert.match(embedJson.description, /เขียน unit tests/);
  assert.equal(embedJson.fields.length, 2);
  const btnIds = reply.components[0].components.map((b) => b.toJSON().custom_id);
  assert.deepEqual(btnIds, ["so:start:11", "so:start:12", "so:done:7"]);
});

test("ปุ่ม so:start / so:queue / so:done (แนบ Undo) / so:undo ยิง PATCH ตรงสเปก", async () => {
  responder = () => ({ item: { id: 12, title: "งานทดสอบ" } });

  assert.ok(sideOrder.isSideOrderButton(makeButton("so:start:12")));
  assert.ok(!sideOrder.isSideOrderButton(makeButton("ask:up:1")));

  const expectations = [
    ["so:start:12", "start"],
    ["so:queue:12", "enqueue"],
    ["so:done:12", "done"],
    ["so:undo:12", "undo_done"],
  ];

  for (const [cid, apiAction] of expectations) {
    const btn = makeButton(cid);
    await sideOrder.handleSideOrderButton(btn);
    const last = calls.at(-1);
    assert.equal(last.url, "http://side-order.test/api/items/12");
    assert.equal(last.method, "PATCH");
    assert.deepEqual(last.body, { action: apiAction });

    if (cid === "so:done:12") {
      const undoId = btn.out.edits[0].components[0].components[0].toJSON().custom_id;
      assert.equal(undoId, "so:undo:12");
    }
  }
});

test("API ตอบ 500 แล้วแจ้งข้อความ error เรียบร้อยโดยไม่โยน exception", async () => {
  status = 500;
  responder = () => ({ error: "db down" });

  const i = makeCommand({ strings: { text: "ลองเพิ่ม" } });
  await sideOrder.handleIdeaCommand(i);
  assert.match(i.out.edits[0], /เกิดข้อผิดพลาด/);
  assert.match(i.out.edits[0], /db down/);
});
