const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
} = require("discord.js");

const API_BASE = (
  process.env.SIDE_ORDER_API_BASE || "http://side-order.side-order.svc.cluster.local:3000"
).replace(/\/+$/, "");
const ALLOWED_USER_ID =
  process.env.SIDE_ORDER_ALLOWED_USER_ID ||
  process.env.WORK_ORDER_ALLOWED_USER_ID ||
  "436143316950581259";
const WEB_URL = process.env.SIDE_ORDER_WEB_URL || "https://side-order.tarchunk.win";

const BUTTON_PREFIX = "so:";

const DOMAIN_LABELS = {
  infra: "Infra",
  "side-project": "Side Project",
  "non-code": "Non-code",
  learning: "Learning",
  life: "Life",
};

const BUCKET_LABELS = {
  tonight: "คืนนี้",
  tomorrow: "พรุ่งนี้",
  this_week: "สัปดาห์นี้",
  weekend: "เสาร์-อาทิตย์",
  someday: "ยังไม่ลงตาราง",
};

const EFFORT_LABELS = {
  quick: "Quick (<30m)",
  medium: "Medium (1–2h)",
  deep: "Deep (3h+)",
};

const ideaCommand = new SlashCommandBuilder()
  .setName("idea")
  .setDescription("จดไอเดียหรือเพิ่มงานเข้า Side-Order")
  .addStringOption((opt) =>
    opt
      .setName("text")
      .setDescription("ชื่องาน/ไอเดีย รองรับ #domain +project @effort !energy >bucket")
      .setRequired(true)
  )
  .addStringOption((opt) =>
    opt
      .setName("target")
      .setDescription("ปลายทาง (ค่าเริ่มต้น: เก็บเป็น Idea หรือตาม >bucket ในข้อความ)")
      .addChoices(
        { name: "เก็บเป็น Idea (ค่าเริ่มต้น)", value: "idea" },
        { name: "คืนนี้ (tonight)", value: "tonight" },
        { name: "พรุ่งนี้ (tomorrow)", value: "tomorrow" },
        { name: "สัปดาห์นี้ (this_week)", value: "this_week" },
        { name: "เสาร์-อาทิตย์ (weekend)", value: "weekend" },
        { name: "ส่งเข้าคิวทันที (queue)", value: "queue" },
        { name: "เริ่มทำเป็น #1 ทันที (doing)", value: "doing" }
      )
  )
  .addStringOption((opt) =>
    opt.setName("note").setDescription("โน้ตสั้นๆ เพิ่มเติม (ไม่บังคับ)")
  )
  .toJSON();

const nextCommand = new SlashCommandBuilder()
  .setName("next")
  .setDescription("ถาม Side-Order ว่าตอนนี้ทำอะไรดี (Top 3 + งาน #1)")
  .addIntegerOption((opt) =>
    opt
      .setName("minutes")
      .setDescription("เวลาที่มีตอนนี้")
      .addChoices(
        { name: "15 นาที (Quick)", value: 20 },
        { name: "1 ชั่วโมง (Medium)", value: 60 },
        { name: "3 ชั่วโมง+ (Deep)", value: 180 }
      )
  )
  .addStringOption((opt) =>
    opt
      .setName("mode")
      .setDescription("โฟกัสประเภทงาน")
      .addChoices(
        { name: "ทั้งหมด", value: "all" },
        { name: "Infra", value: "infra" },
        { name: "Code / Side Project", value: "code" },
        { name: "Non-code / Life", value: "non-code" }
      )
  )
  .addStringOption((opt) =>
    opt
      .setName("energy")
      .setDescription("พลังตอนนี้")
      .addChoices(
        { name: "ล้า (พลังต่ำ)", value: "low" },
        { name: "ปกติ", value: "medium" },
        { name: "ฟิต (พลังสูง)", value: "high" }
      )
  )
  .toJSON();

function isAllowed(interaction) {
  return !ALLOWED_USER_ID || interaction.user.id === ALLOWED_USER_ID;
}

function isSideOrderButton(interaction) {
  return interaction.isButton() && String(interaction.customId || "").startsWith(BUTTON_PREFIX);
}

async function request(path, options = {}) {
  const { timeoutMs = 10_000, ...fetchOptions } = options;
  const headers = {
    Accept: "application/json",
    ...(fetchOptions.body ? { "Content-Type": "application/json" } : {}),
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
      if (parsed && parsed.error) message = parsed.error;
    } catch {
      // keep raw text
    }
    throw new Error(`API ${res.status}: ${message}`);
  }
  return text ? JSON.parse(text) : null;
}

function buildItemMetaLine(item) {
  const parts = [
    DOMAIN_LABELS[item.domain] || item.domain,
    EFFORT_LABELS[item.effort] || item.effort,
  ];
  if (item.projectName) parts.push(`+${item.projectName}`);
  if (item.scheduleBucket && item.scheduleBucket !== "someday") {
    parts.push(`>${BUCKET_LABELS[item.scheduleBucket] || item.scheduleBucket}`);
  }
  return parts.join(" · ");
}

function buildIdeaReply(item) {
  const embed = new EmbedBuilder()
    .setTitle(`บันทึกแล้ว (#${item.id})`)
    .setColor(0x10b981)
    .setURL(WEB_URL)
    .setDescription(`**${item.title}**${item.note ? `\n> ${item.note}` : ""}`)
    .addFields(
      { name: "รายละเอียด", value: buildItemMetaLine(item), inline: false },
      { name: "สถานะ", value: `\`${item.status}\``, inline: true }
    )
    .setFooter({ text: "Side-Order" })
    .setTimestamp();

  const buttons = [];
  if (item.status !== "doing") {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`so:start:${item.id}`)
        .setLabel("▶️ เริ่มทำ (#1)")
        .setStyle(ButtonStyle.Success)
    );
  }
  if (item.status !== "doing" && item.status !== "queued") {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`so:queue:${item.id}`)
        .setLabel("📋 เข้าคิว")
        .setStyle(ButtonStyle.Secondary)
    );
  }

  const components = buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [];
  return { embeds: [embed], components };
}

function buildNextReply(board, recommendations, query) {
  const items = Array.isArray(board?.items) ? board.items : [];
  const doing = items.find((i) => i.status === "doing") || null;
  const queued = items
    .filter((i) => i.status === "queued")
    .sort((a, b) => a.position - b.position || a.id - b.id);
  const upNext = doing ? null : queued[0] || null;

  const lines = [];
  if (doing) {
    lines.push(`**#1 [กำลังทำ]** ${doing.title}\n> ${buildItemMetaLine(doing)}`);
  } else if (upNext) {
    lines.push(`**Up Next** ${upNext.title}\n> ${buildItemMetaLine(upNext)}`);
  } else {
    lines.push("ยังไม่มีงานค้างในคิวหลัก");
  }

  const embed = new EmbedBuilder()
    .setTitle("ตอนนี้ทำอะไรดี? (Side-Order)")
    .setColor(0x38bdf8)
    .setURL(WEB_URL)
    .setDescription(lines.join("\n\n"))
    .setFooter({
      text: `WIP ${board?.recentStats?.wipCount ?? 0}/${board?.settings?.wipLimit ?? 3} · เวลา ${query.availableMinutes}m · พลัง ${query.energy} · Side-Order`,
    })
    .setTimestamp();

  if (recommendations.length) {
    recommendations.forEach((rec, idx) => {
      const reasonText = Array.isArray(rec.reasons) ? rec.reasons.join(" · ") : "";
      embed.addFields({
        name: `${idx + 1}. ${rec.item.title} (คะแนน ${rec.score})`.slice(0, 256),
        value: `${buildItemMetaLine(rec.item)}\n${reasonText}`.slice(0, 1024),
        inline: false,
      });
    });
  } else {
    embed.addFields({
      name: "Top 3 แนะนำ",
      value: "ยังไม่พบงานที่ตรงเงื่อนไข (งานที่ติด Blocked จะไม่ถูกแนะนำ)",
      inline: false,
    });
  }

  const buttons = recommendations.slice(0, 3).map((rec, idx) =>
    new ButtonBuilder()
      .setCustomId(`so:start:${rec.item.id}`)
      .setLabel(`▶️ ทำ #${idx + 1}`)
      .setStyle(ButtonStyle.Primary)
  );
  if (doing) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`so:done:${doing.id}`)
        .setLabel("✅ ปิดงาน #1")
        .setStyle(ButtonStyle.Success)
    );
  }

  const components = buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [];
  return { embeds: [embed], components };
}

async function handleIdeaCommand(interaction) {
  if (!isAllowed(interaction)) {
    return interaction.reply({
      content: "ไม่มีสิทธิ์ใช้งานคำสั่งนี้",
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const text = interaction.options.getString("text", true);
  const target = interaction.options.getString("target") || "idea";
  const note = interaction.options.getString("note");

  const payload = {
    rawInput: text,
    source: "discord",
    ...(note ? { note } : {}),
  };

  if (target === "doing") {
    payload.status = "doing";
  } else if (target === "queue") {
    payload.status = "queued";
  } else if (target && target !== "idea") {
    payload.status = "planned";
    payload.scheduleBucket = target;
  }

  try {
    const res = await request("/api/items", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return interaction.editReply(buildIdeaReply(res.item));
  } catch (err) {
    return interaction.editReply(`เกิดข้อผิดพลาดในการบันทึก Side-Order: ${err.message}`);
  }
}

async function handleNextCommand(interaction) {
  if (!isAllowed(interaction)) {
    return interaction.reply({
      content: "ไม่มีสิทธิ์ใช้งานคำสั่งนี้",
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const query = {
    availableMinutes: interaction.options.getInteger("minutes") ?? 60,
    domain: interaction.options.getString("mode") || "all",
    energy: interaction.options.getString("energy") || "medium",
  };

  try {
    const [board, nextRes] = await Promise.all([
      request("/api/board"),
      request("/api/next", {
        method: "POST",
        body: JSON.stringify(query),
      }),
    ]);
    const recommendations = Array.isArray(nextRes?.recommendations) ? nextRes.recommendations : [];
    return interaction.editReply(buildNextReply(board, recommendations, query));
  } catch (err) {
    return interaction.editReply(`เกิดข้อผิดพลาดในการดึงข้อมูล Side-Order: ${err.message}`);
  }
}

const ACTION_MAP = {
  start: { apiAction: "start", prefix: "เริ่มทำเป็น #1 แล้ว" },
  queue: { apiAction: "enqueue", prefix: "ส่งเข้าคิวแล้ว" },
  done: { apiAction: "done", prefix: "ปิดจบแล้ว" },
  undo: { apiAction: "undo_done", prefix: "กู้คืนกลับเข้าคิวแล้ว" },
};

async function handleSideOrderButton(interaction) {
  if (!isAllowed(interaction)) {
    return interaction.reply({
      content: "ไม่มีสิทธิ์ใช้งานปุ่มนี้",
      flags: MessageFlags.Ephemeral,
    });
  }

  const [, actionKey, idStr] = String(interaction.customId || "").split(":");
  const actionDef = ACTION_MAP[actionKey];
  const itemId = Number(idStr);
  if (!actionDef || !Number.isInteger(itemId) || itemId <= 0) {
    return interaction.reply({
      content: "คำสั่งปุ่มไม่ถูกต้อง",
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const res = await request(`/api/items/${itemId}`, {
      method: "PATCH",
      body: JSON.stringify({ action: actionDef.apiAction }),
    });
    const title = res?.item?.title || `#${itemId}`;
    const reply = { content: `${actionDef.prefix}: **${title}**` };
    if (actionKey === "done") {
      reply.components = [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`so:undo:${itemId}`)
            .setLabel("↩️ Undo")
            .setStyle(ButtonStyle.Secondary)
        ),
      ];
    }
    return interaction.editReply(reply);
  } catch (err) {
    return interaction.editReply(`เกิดข้อผิดพลาดในการอัปเดต Side-Order: ${err.message}`);
  }
}

module.exports = {
  ideaCommand,
  nextCommand,
  isSideOrderButton,
  handleIdeaCommand,
  handleNextCommand,
  handleSideOrderButton,
  buildIdeaReply,
  buildNextReply,
};
