const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
} = require("discord.js");

const API_URL = (process.env.ASK_API_URL || "").replace(/\/+$/, "");
const API_KEY = process.env.ASK_API_KEY || "";
// ห้องที่ใช้ได้ คั่นด้วย comma · ไม่ตั้ง = ปิดทุกห้อง เพราะคำตอบเป็นข้อมูลภายใน
const CHANNEL_IDS = new Set(
  (process.env.ASK_CHANNEL_IDS || "").split(",").map((s) => s.trim()).filter(Boolean)
);
const MAX_QUESTION = 1000;
const COLORS = { found: 0x0b7a75, partial: 0xd9a406, not_found: 0x8a8f98 };
const NO_PING = { parse: [] };

const askCommand = new SlashCommandBuilder()
  .setName("ask")
  .setDescription("ถามเรื่อง ERP / somjai-mobile จากเอกสารของทีม")
  .addStringOption((opt) =>
    opt
      .setName("question")
      .setDescription("พิมพ์คำถามหรืออาการที่เจอได้เลย")
      .setRequired(true)
      .setMaxLength(MAX_QUESTION)
  )
  .addBooleanOption((opt) =>
    opt.setName("draft").setDescription("รวมเอกสาร draft ที่ยังไม่ผ่านการตรวจ (ค่าเริ่มต้น: รวม)")
  )
  .toJSON();

async function request(path, body) {
  const res = await fetch(`${API_URL}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "X-API-Key": API_KEY, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(150_000),
  });
  if (!res.ok) {
    const err = new Error(`ask-api ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function askApi(question, { conversationId, userId, draft = true }) {
  return request("/ask", {
    question,
    channel: "discord",
    conversation_id: conversationId,
    user: userId,
    include_draft: draft,
  });
}

function errorText(err) {
  if (err.status === 429) return "วันนี้ถามครบโควตาแล้ว ลองใหม่พรุ่งนี้";
  if (err.status === 502 || err.status === 503) return "ระบบตอบคำถามไม่พร้อมชั่วคราว ลองใหม่อีกครั้ง";
  if (err.name === "TimeoutError") return "ใช้เวลานานเกินไป ลองใหม่อีกครั้ง";
  return "เกิดข้อผิดพลาด ตอบคำถามไม่ได้";
}

function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function sourceLines(sources) {
  const files = new Map();
  for (const s of sources) {
    const f = files.get(s.source) || { nums: "", draft: s.status !== "active" };
    f.nums += `[${s.n}]`;
    files.set(s.source, f);
  }
  return [...files].map(
    ([source, f]) => `${f.nums} ${source.split("/").pop()}${f.draft ? " ⚠️ draft" : ""}`
  );
}

function buildAnswer(question, data) {
  const embed = new EmbedBuilder()
    .setColor(COLORS[data.status] ?? COLORS.partial)
    .setDescription(clip(data.answer, 4096));
  if (data.draft_sources.length) {
    embed.addFields({ name: "⚠️ มีเอกสาร draft", value: "บางส่วนมาจากเอกสารที่ยังไม่ผ่านการตรวจ" });
  }
  if (data.sources.length) {
    embed.addFields({ name: "อ้างอิง", value: clip(sourceLines(data.sources).join("\n"), 1024) });
  }
  if (data.searched_as !== question) {
    embed.setFooter({ text: clip(`ค้นด้วย: ${data.searched_as}`, 2048) });
  }

  const button = (action, label) =>
    new ButtonBuilder()
      .setCustomId(`ask:${action}:${data.id}`)
      .setLabel(label)
      .setStyle(ButtonStyle.Secondary);
  const row = new ActionRowBuilder().addComponents(button("up", "👍"), button("down", "👎"));
  if (data.sources.length) row.addComponents(button("src", "ดูต้นฉบับ"));
  return { embeds: [embed], components: [row], allowedMentions: NO_PING };
}

function isAllowed(channelId, channel) {
  if (!API_URL || !API_KEY) return false;
  return CHANNEL_IDS.has(channelId) || Boolean(channel?.isThread?.() && CHANNEL_IDS.has(channel.parentId));
}

function threadOptions(question) {
  return { name: clip(question.replace(/\s+/g, " "), 100), autoArchiveDuration: 1440 };
}

async function handleAskCommand(interaction) {
  try {
    if (!isAllowed(interaction.channelId, interaction.channel)) {
      return await interaction.reply({
        content: "ห้องนี้ยังไม่ได้เปิดให้ใช้ /ask",
        flags: MessageFlags.Ephemeral,
      });
    }
    await interaction.deferReply();
    const question = interaction.options.getString("question", true).trim();
    const inThread = Boolean(interaction.channel?.isThread?.());
    const reply = await interaction.fetchReply();
    // thread ที่เปิดจากข้อความจะมี id เดียวกับข้อความนั้น จึงใช้เป็นเลขบทสนทนาได้ก่อนเปิดจริง
    const data = await askApi(question, {
      conversationId: inThread ? interaction.channelId : reply.id,
      userId: interaction.user.id,
      draft: interaction.options.getBoolean("draft") ?? true,
    });
    await interaction.editReply({ content: `**ถาม:** ${question}`, ...buildAnswer(question, data) });
    if (!inThread) {
      await reply
        .startThread(threadOptions(question))
        .catch((err) => console.error("[ask] Cannot start thread:", err.message));
    }
  } catch (err) {
    console.error("[ask] Command error:", err.message);
    if (interaction.deferred) await interaction.editReply(errorText(err)).catch(() => {});
  }
}

/** mention บอทในห้องที่อนุญาต หรือพิมพ์ต่อใน thread ที่บอทเปิดไว้ */
async function handleAskMessage(message) {
  let target = null;
  try {
    if (message.system || !isAllowed(message.channelId, message.channel)) return;
    const me = message.client.user.id;
    const mentioned = message.mentions.users.has(me) && message.content.includes(me);
    const inThread = message.channel.isThread();
    // คุยกันเองใน thread โดย mention คนอื่น ไม่นับเป็นคำถาม
    const followUp =
      inThread && message.channel.ownerId === me && !message.mentions.users.some((u) => u.id !== me);
    if (!mentioned && !followUp) return;

    const question = message.content.replaceAll(new RegExp(`<@!?${me}>`, "g"), "").trim();
    if (!question) return;
    if (question.length > MAX_QUESTION) {
      return await message.reply(`คำถามยาวเกิน ${MAX_QUESTION} ตัวอักษร ช่วยย่อหน่อย`);
    }

    target = message.channel;
    if (!inThread) {
      target = await message.startThread(threadOptions(question)).catch((err) => {
        console.error("[ask] Cannot start thread:", err.message);
        return message.channel;
      });
    }
    await target.sendTyping().catch(() => {});
    const data = await askApi(question, {
      conversationId: inThread ? message.channelId : message.id,
      userId: message.author.id,
    });
    await target.send(buildAnswer(question, data));
  } catch (err) {
    console.error("[ask] Message error:", err.message);
    if (target) await target.send(errorText(err)).catch(() => {});
  }
}

function isAskButton(interaction) {
  return interaction.isButton() && interaction.customId.startsWith("ask:");
}

async function handleAskButton(interaction) {
  try {
    const [, action, id] = interaction.customId.split(":");
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!isAllowed(interaction.channelId, interaction.channel)) {
      return await interaction.editReply("ห้องนี้ยังไม่ได้เปิดให้ใช้ /ask");
    }
    if (action === "src") {
      const { sources } = await request(`/answers/${encodeURIComponent(id)}/sources`);
      const text = sources
        .map((s) => `[${s.n}] ${s.source} (${s.status})\n\n${s.text}`)
        .join("\n\n----------\n\n");
      return await interaction.editReply({
        content: "ข้อความต้นฉบับที่คำตอบอ้างถึง",
        files: [new AttachmentBuilder(Buffer.from(text, "utf8"), { name: "sources.txt" })],
      });
    }
    await request(`/answers/${encodeURIComponent(id)}/feedback`, {
      user: interaction.user.id,
      value: action === "up" ? 1 : -1,
    });
    await interaction.editReply("บันทึกแล้ว ขอบคุณครับ");
  } catch (err) {
    console.error("[ask] Button error:", err.message);
    if (interaction.deferred) await interaction.editReply(errorText(err)).catch(() => {});
  }
}

module.exports = {
  askCommand,
  buildAnswer,
  handleAskButton,
  handleAskCommand,
  handleAskMessage,
  isAskButton,
};
