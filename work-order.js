const { EmbedBuilder, MessageFlags, SlashCommandBuilder } = require("discord.js");

const API_BASE = (
  process.env.WORK_ORDER_API_BASE || "http://jira-due-backend.jira-due.svc.cluster.local:3000"
).replace(/\/+$/, "");
const API_KEY = process.env.WORK_ORDER_API_KEY || "";
const DEFAULT_ASSIGNEE = process.env.WORK_ORDER_ASSIGNEE || "ต้าต้า";
const ALLOWED_USER_ID = process.env.WORK_ORDER_ALLOWED_USER_ID || "436143316950581259";

const HIDDEN_STATUSES = new Set(["CLOSED", "Done"]);
const JIRA_KEY_RE = /^([A-Z][A-Z0-9]+-\d+)(?:\s+(.+))?$/;

let jiraCache = { at: 0, issues: [] };
let jiraRefreshPromise = null;

const woCommand = new SlashCommandBuilder()
  .setName("wo")
  .setDescription("จัดการลำดับงาน (Work Order)")
  .addSubcommand((sub) =>
    sub.setName("list").setDescription("ดูลำดับงานปัจจุบันและงานรอตรวจ")
  )
  .addSubcommand((sub) =>
    sub
      .setName("add")
      .setDescription("เพิ่มการ์ด Jira หรือแทรกงานใหม่เข้าลำดับ")
      .addStringOption((opt) =>
        opt
          .setName("task")
          .setDescription("เลือกการ์ด Jira หรือพิมพ์ชื่องานแทรก")
          .setRequired(true)
          .setAutocomplete(true)
      )
      .addIntegerOption((opt) =>
        opt
          .setName("rank")
          .setDescription("ลำดับที่ต้องการแทรก (1 = ทำทันที, ไม่ใส่ = ต่อท้าย)")
          .setMinValue(1)
      )
      .addStringOption((opt) =>
        opt
          .setName("kind")
          .setDescription("ประเภทงาน")
          .addChoices(
            { name: "งานแทรก", value: "insert" },
            { name: "งานต่อเนื่อง", value: "follow-up" }
          )
      )
      .addStringOption((opt) =>
        opt.setName("note").setDescription("หมายเหตุสั้นๆ (ไม่บังคับ)")
      )
      .addStringOption((opt) =>
        opt.setName("due").setDescription("กำหนดส่ง รูปแบบ YYYY-MM-DD (ไม่บังคับ)")
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName("move")
      .setDescription("ย้ายลำดับงานในคิวหลัก")
      .addIntegerOption((opt) =>
        opt.setName("from").setDescription("ลำดับเดิม").setRequired(true).setMinValue(1)
      )
      .addIntegerOption((opt) =>
        opt.setName("to").setDescription("ลำดับใหม่").setRequired(true).setMinValue(1)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName("check")
      .setDescription("ส่งต่องานออกจากคิวไปอยู่หมวดรอตรวจ (ค่าเริ่มต้นคือลำดับ 1)")
      .addIntegerOption((opt) =>
        opt.setName("rank").setDescription("ลำดับงานในคิวหลัก").setMinValue(1)
      )
      .addStringOption((opt) =>
        opt.setName("note").setDescription("หมายเหตุส่งต่อ เช่น ส่ง QA แล้ว / รอ UAT")
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName("back")
      .setDescription("ดึงงานจากหมวดรอตรวจกลับเข้าคิวหลัก (เช่น เทสไม่ผ่าน)")
      .addIntegerOption((opt) =>
        opt.setName("index").setDescription("ลำดับในหมวดรอตรวจ (ดูจาก C1, C2...)").setRequired(true).setMinValue(1)
      )
      .addIntegerOption((opt) =>
        opt.setName("rank").setDescription("ลำดับในคิวหลัก (ค่าเริ่มต้นคือ 1 = ทำทันที)").setMinValue(1)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName("done")
      .setDescription("ปิดงานถาวร (ค่าเริ่มต้นคือลำดับ 1 ในคิวหลัก)")
      .addIntegerOption((opt) =>
        opt.setName("rank").setDescription("ลำดับงานที่เสร็จแล้ว").setMinValue(1)
      )
      .addStringOption((opt) =>
        opt
          .setName("from")
          .setDescription("เลือกหมวดของงาน")
          .addChoices(
            { name: "คิวหลัก", value: "active" },
            { name: "รอตรวจ", value: "check" }
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName("remove")
      .setDescription("นำงานออกจากรายการ")
      .addIntegerOption((opt) =>
        opt.setName("rank").setDescription("ลำดับงานที่จะเอาออก").setRequired(true).setMinValue(1)
      )
      .addStringOption((opt) =>
        opt
          .setName("from")
          .setDescription("เลือกหมวดของงาน")
          .addChoices(
            { name: "คิวหลัก", value: "active" },
            { name: "รอตรวจ", value: "check" }
          )
      )
  )
  .toJSON();

async function request(path, options = {}) {
  const { timeoutMs = 10_000, ...fetchOptions } = options;
  const headers = {
    Accept: "application/json",
    ...(fetchOptions.body ? { "Content-Type": "application/json" } : {}),
    ...(API_KEY ? { "X-API-Key": API_KEY } : {}),
    ...fetchOptions.headers,
  };

  const res = await fetch(`${API_BASE}${path}`, {
    ...fetchOptions,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text || res.statusText;
    try {
      const parsed = JSON.parse(text);
      if (parsed) {
        const msg = Array.isArray(parsed.message) ? parsed.message.join(", ") : parsed.message;
        if (msg) message = msg;
        else if (parsed.error) message = parsed.error;
      }
    } catch {
      // keep raw text
    }
    throw new Error(`API ${res.status}: ${message}`);
  }
  return text ? JSON.parse(text) : null;
}

function getBoard(assignee = DEFAULT_ASSIGNEE, options = {}) {
  const qs = new URLSearchParams({ assignee });
  return request(`/api/work-order/board?${qs}`, options);
}

function addTask(payload) {
  return request("/api/work-order/tasks", {
    method: "POST",
    body: JSON.stringify({ assigneeName: DEFAULT_ASSIGNEE, ...payload }),
  });
}

function reorderTasks({ id, fromRank, toRank, assigneeName = DEFAULT_ASSIGNEE }) {
  return request("/api/work-order/tasks/reorder", {
    method: "POST",
    body: JSON.stringify({ assigneeName, id, fromRank, toRank }),
  });
}

function updateTask(id, patch) {
  return request(`/api/work-order/tasks/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

function deleteTask(id) {
  return request(`/api/work-order/tasks/${id}`, {
    method: "DELETE",
  });
}

function sortActiveTasks(tasks = []) {
  return [...tasks]
    .filter((t) => t.status === "doing" || t.status === "queued")
    .sort(
      (a, b) =>
        (a.status === "doing" ? 0 : 1) - (b.status === "doing" ? 0 : 1) ||
        a.position - b.position ||
        Number(a.id) - Number(b.id)
    );
}

function sortCheckTasks(tasks = []) {
  return [...tasks]
    .filter((t) => t.status === "check")
    .sort(
      (a, b) =>
        (b.updatedAt || "").localeCompare(a.updatedAt || "") ||
        Number(b.id) - Number(a.id)
    );
}

function formatTaskLine(task, prefix) {
  const keyTag = task.jiraKey
    ? ` \`${task.jiraKey}\``
    : task.kind === "insert"
      ? " `[งานแทรก]`"
      : "";
  const dueTag = task.dueDate ? ` · กำหนด ${task.dueDate}` : "";
  const noteLine = task.note ? `\n> ${task.note}` : "";
  return `${prefix}${keyTag} ${task.title}${dueTag}${noteLine}`;
}

function buildOrderEmbed(tasks, heading = "ลำดับงานปัจจุบัน") {
  const active = sortActiveTasks(tasks);
  const checking = sortCheckTasks(tasks);

  const embed = new EmbedBuilder()
    .setTitle(heading)
    .setColor(0x0b7a75)
    .setTimestamp();

  if (!active.length && !checking.length) {
    embed.setDescription("ยังไม่มีงานในลำดับ");
    return embed;
  }

  if (active.length) {
    const lines = active.map((task, idx) => {
      const rank = idx + 1;
      const prefix = rank === 1 ? `**#${rank} [กำลังทำ]**` : `**#${rank}**`;
      return formatTaskLine(task, prefix);
    });
    embed.setDescription(lines.join("\n\n"));
  } else {
    embed.setDescription("ไม่มีงานค้างในคิวหลัก");
  }

  if (checking.length) {
    const checkLines = checking.map((task, idx) =>
      formatTaskLine(task, `**C${idx + 1}**`)
    );
    embed.addFields({
      name: `รอตรวจ (${checking.length})`,
      value: checkLines.join("\n\n").slice(0, 1024),
    });
  }

  const footerParts = [`คิวหลัก ${active.length} งาน`];
  if (checking.length) footerParts.push(`รอตรวจ ${checking.length} งาน`);
  embed.setFooter({ text: footerParts.join(" · ") });
  return embed;
}

async function refreshJiraCache(timeoutMs = 10_000) {
  if (jiraRefreshPromise) return jiraRefreshPromise;
  jiraRefreshPromise = getBoard(DEFAULT_ASSIGNEE, { timeoutMs })
    .then((board) => {
      const issues = (board.jira || []).filter((i) => !HIDDEN_STATUSES.has(i.status));
      jiraCache = { at: Date.now(), issues };
      return issues;
    })
    .catch((err) => {
      console.error("[wo] Failed to refresh Jira cache:", err.message);
      return jiraCache.issues;
    })
    .finally(() => {
      jiraRefreshPromise = null;
    });
  return jiraRefreshPromise;
}

async function getCachedJiraIssues({ fast = false } = {}) {
  const age = Date.now() - jiraCache.at;
  if (jiraCache.issues.length && age < 60_000) {
    return jiraCache.issues;
  }
  if (fast && jiraCache.issues.length) {
    refreshJiraCache();
    return jiraCache.issues;
  }
  return refreshJiraCache(fast ? 1800 : 10_000);
}

function warmJiraCache() {
  refreshJiraCache();
}

function isAllowed(interaction) {
  return !ALLOWED_USER_ID || interaction.user.id === ALLOWED_USER_ID;
}

async function handleWoAutocomplete(interaction) {
  if (interaction.commandName !== "wo" || !isAllowed(interaction)) {
    return interaction.respond([]).catch(() => {});
  }
  const focused = interaction.options.getFocused(true);
  if (focused.name !== "task") return interaction.respond([]).catch(() => {});

  try {
    const query = focused.value.trim().toLowerCase();
    const issues = await getCachedJiraIssues({ fast: true });
    const matches = issues
      .filter(
        (i) =>
          !query ||
          i.key.toLowerCase().includes(query) ||
          i.summary.toLowerCase().includes(query)
      )
      .slice(0, 25)
      .map((i) => ({
        name: `${i.key} — ${i.summary}`.slice(0, 100),
        value: i.key,
      }));
    await interaction.respond(matches);
  } catch (err) {
    console.error("[wo] Autocomplete error:", err.message);
    await interaction.respond([]).catch(() => {});
  }
}

async function handleWoCommand(interaction) {
  if (!isAllowed(interaction)) {
    return interaction.reply({
      content: "ไม่มีสิทธิ์ใช้งานคำสั่งนี้",
      flags: MessageFlags.Ephemeral,
    });
  }

  const sub = interaction.options.getSubcommand();
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    if (sub === "list") {
      const board = await getBoard();
      return interaction.editReply({ embeds: [buildOrderEmbed(board.tasks)] });
    }

    if (sub === "add") {
      const rawTask = interaction.options.getString("task", true).trim();
      const rank = interaction.options.getInteger("rank");
      const kind = interaction.options.getString("kind") || "insert";
      const note = interaction.options.getString("note")?.trim() || undefined;
      const dueDate = interaction.options.getString("due")?.trim() || undefined;

      const match = rawTask.match(JIRA_KEY_RE);
      let jiraKey;
      let title = rawTask;

      if (match) {
        jiraKey = match[1];
        if (match[2]) {
          title = match[2].trim();
        } else {
          const issues = await getCachedJiraIssues().catch(() => []);
          const found = issues.find((i) => i.key === jiraKey);
          title = found ? found.summary : jiraKey;
        }
      }

      const res = await addTask({
        title,
        jiraKey,
        note,
        dueDate,
        kind,
        ...(rank ? { rank } : {}),
      });
      const tasks = (res && res.tasks) || (await getBoard()).tasks;
      return interaction.editReply({
        content: `เพิ่มงานเรียบร้อย${rank ? ` (ลำดับ #${rank})` : ""}`,
        embeds: [buildOrderEmbed(tasks)],
      });
    }

    if (sub === "move") {
      const fromRank = interaction.options.getInteger("from", true);
      const toRank = interaction.options.getInteger("to", true);
      const res = await reorderTasks({ fromRank, toRank });
      const tasks = (res && res.tasks) || (await getBoard()).tasks;
      return interaction.editReply({
        content: `ย้ายลำดับ #${fromRank} → #${toRank} เรียบร้อย`,
        embeds: [buildOrderEmbed(tasks)],
      });
    }

    if (sub === "check") {
      const rank = interaction.options.getInteger("rank") || 1;
      const note = interaction.options.getString("note")?.trim();
      const board = await getBoard();
      const active = sortActiveTasks(board.tasks);
      const target = active[rank - 1];
      if (!target) {
        return interaction.editReply(`ไม่พบงานลำดับ #${rank} ในคิวหลัก`);
      }
      const patch = { status: "check", ...(note ? { note } : {}) };
      const res = await updateTask(target.id, patch);
      const tasks = (res && res.tasks) || (await getBoard()).tasks;
      return interaction.editReply({
        content: `ส่งต่อ #${rank} (${target.jiraKey || target.title}) ไปหมวดรอตรวจแล้ว`,
        embeds: [buildOrderEmbed(tasks)],
      });
    }

    if (sub === "back") {
      const index = interaction.options.getInteger("index", true);
      const rank = interaction.options.getInteger("rank") || 1;
      const board = await getBoard();
      const checking = sortCheckTasks(board.tasks);
      const target = checking[index - 1];
      if (!target) {
        return interaction.editReply(`ไม่พบงาน C${index} ในหมวดรอตรวจ`);
      }
      const res = await updateTask(target.id, { status: "doing", rank });
      const tasks = (res && res.tasks) || (await getBoard()).tasks;
      return interaction.editReply({
        content: `ดึง C${index} (${target.jiraKey || target.title}) กลับเข้าคิวลำดับ #${rank} แล้ว`,
        embeds: [buildOrderEmbed(tasks)],
      });
    }

    if (sub === "done") {
      const rank = interaction.options.getInteger("rank") || 1;
      const from = interaction.options.getString("from") || "active";
      const board = await getBoard();
      const list = from === "check" ? sortCheckTasks(board.tasks) : sortActiveTasks(board.tasks);
      const target = list[rank - 1];
      const label = from === "check" ? `C${rank}` : `#${rank}`;
      if (!target) {
        return interaction.editReply(`ไม่พบงาน ${label}`);
      }
      const res = await updateTask(target.id, { status: "done" });
      const tasks = (res && res.tasks) || (await getBoard()).tasks;
      return interaction.editReply({
        content: `ปิดงาน ${label} (${target.jiraKey || target.title}) เรียบร้อย`,
        embeds: [buildOrderEmbed(tasks)],
      });
    }

    if (sub === "remove") {
      const rank = interaction.options.getInteger("rank", true);
      const from = interaction.options.getString("from") || "active";
      const board = await getBoard();
      const list = from === "check" ? sortCheckTasks(board.tasks) : sortActiveTasks(board.tasks);
      const target = list[rank - 1];
      const label = from === "check" ? `C${rank}` : `#${rank}`;
      if (!target) {
        return interaction.editReply(`ไม่พบงาน ${label}`);
      }
      const res = await deleteTask(target.id);
      const tasks = (res && res.tasks) || (await getBoard()).tasks;
      return interaction.editReply({
        content: `ลบงาน ${label} (${target.jiraKey || target.title}) ออกจากรายการแล้ว`,
        embeds: [buildOrderEmbed(tasks)],
      });
    }
  } catch (error) {
    return interaction.editReply(`เกิดข้อผิดพลาด: ${error.message}`);
  }
}

module.exports = {
  woCommand,
  warmJiraCache,
  handleWoAutocomplete,
  handleWoCommand,
};
