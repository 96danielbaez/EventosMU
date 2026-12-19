const { EmbedBuilder } = require("discord.js");
const {
  tzComponentsFromTimestamp,
  formatTimeWithFlag,
  shouldHideExpiredEvent,
  TIMEZONES_LIST,
} = require("./helpers");

const DAY_NAMES = [
  "Domingo",
  "Lunes",
  "Martes",
  "Miércoles",
  "Jueves",
  "Viernes",
  "Sábado",
];

function getDayKey(timestamp, offset) {
  const comp = tzComponentsFromTimestamp(timestamp, offset);
  return `${comp.year}-${String(comp.month + 1).padStart(2, "0")}-${String(comp.day).padStart(2, "0")}`;
}

function getDayNameFromKey(key) {
  const [year, month, day] = key.split("-").map(Number);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  return DAY_NAMES[utcDate.getUTCDay()].toUpperCase();
}

function buildEventText(evento, ahora, ianaZone, offset, displayMode = "all") {
  const zonas = [
    "Europe/Madrid",
    "America/Argentina/Buenos_Aires",
    "America/Caracas",
    "America/Lima",
  ];
  const horarios = zonas
    .map((zona) => formatTimeWithFlag(evento.timestamp, zona, offset))
    .join(" · ");

  const titulo = evento.nombre ? `**${evento.nombre}**` : "**Evento**";
  const idPart = `**#${evento.id}**`;

  const text = `[📌] ${titulo} <t:${evento.timestamp}:R> · [${idPart}] \n ${horarios}`;

  return ahora > evento.timestamp ? `~~${text}~~` : text;
}

function buildDayBlock(
  dayName,
  items,
  ahora,
  ianaZone,
  offset,
  displayMode = "all",
) {
  const eventLines = items.map((evento) =>
    buildEventText(evento, ahora, ianaZone, offset, displayMode),
  );

  const value = eventLines
    .map(
      (line, index) => `${line}${index < eventLines.length - 1 ? "\n\n" : ""}`,
    )
    .join("");

  return `**${dayName}**\n■■■■■■■■■■■■■■■■■■■${value ? `\n${value}` : ""}`;
}

function getLocalDateKey(timestamp, offset) {
  const comp = tzComponentsFromTimestamp(timestamp, offset);
  return `${comp.year}-${String(comp.month + 1).padStart(2, "0")}-${String(comp.day).padStart(2, "0")}`;
}

function getLocalDateKeyFromComponents(comp) {
  return `${comp.year}-${String(comp.month + 1).padStart(2, "0")}-${String(comp.day).padStart(2, "0")}`;
}

function getTomorrowKey(nowComp) {
  const utcDate = new Date(
    Date.UTC(nowComp.year, nowComp.month, nowComp.day + 1, 12, 0, 0),
  );
  return getLocalDateKeyFromComponents({
    year: utcDate.getUTCFullYear(),
    month: utcDate.getUTCMonth(),
    day: utcDate.getUTCDate(),
  });
}

function eventIsInTodayOrTomorrow(timestamp, nowSec, offset) {
  const nowComp = tzComponentsFromTimestamp(nowSec, offset);
  const eventKey = getLocalDateKey(timestamp, offset);
  const todayKey = getLocalDateKeyFromComponents(nowComp);
  const tomorrowKey = getTomorrowKey(nowComp);

  return eventKey === todayKey || eventKey === tomorrowKey;
}

function eventIsVisibleInProximoMode(evento, nowSec, offset) {
  if (!evento || evento.timestamp == null) return false;

  if (evento.timestamp > nowSec) {
    return eventIsInTodayOrTomorrow(evento.timestamp, nowSec, offset);
  }

  if (shouldHideExpiredEvent(evento, nowSec)) return false;
  return true;
}

function agruparEventosPorDia(eventos, offset, ahora, displayMode = "all") {
  const filtered = eventos.filter((evento) => {
    if (displayMode !== "today_tomorrow") return true;
    return eventIsVisibleInProximoMode(evento, ahora, offset);
  });

  const groups = new Map();

  for (const evento of filtered) {
    const key = getDayKey(evento.timestamp, offset);
    if (!groups.has(key)) {
      groups.set(key, { key, dayName: getDayNameFromKey(key), items: [] });
    }
    groups.get(key).items.push(evento);
  }

  return Array.from(groups.values()).sort((a, b) => {
    return a.items[0].timestamp - b.items[0].timestamp;
  });
}

function generarEmbedHorarios(
  eventos,
  offset,
  additionalText,
  ianaZone = null,
  embedColor = "#6c04f3",
  displayMode = "all",
) {
  const ahora = Math.floor(Date.now() / 1000);
  const groups = agruparEventosPorDia(
    eventos || [],
    offset,
    ahora,
    displayMode,
  );

  const embed = new EmbedBuilder()
    .setColor(embedColor)
    .setTitle("BOSSES DE VICTUS");

  let description = "\n";
  if (additionalText) description += `${additionalText}\n\n`;
  description += `-# **Modo: ${displayMode === "all" ? "edición" : "próximo"}**\n`;
  const serverOffset = Number(offset) || 0;
  const serverOffsetLabel = `UTC${serverOffset >= 0 ? "+" : ""}${serverOffset}`;
  const zoneInfo = TIMEZONES_LIST.find((zone) => zone.value === ianaZone);
  const zoneName = zoneInfo ? zoneInfo.name : "Manual";
  description += `-# 🌐 Zona horaria: **${zoneName} — ${serverOffsetLabel}**\n`;
  if (groups.length === 0) {
    embed.setDescription(
      `${description}\n-# 😴 **No hay horarios cargados**\n-# ✅ **Última actualización:** <t:${ahora}:t>`,
    );
    return embed;
  }

  const fields = [];
  if (additionalText) {
    fields.push({ name: "\u200A", value: "\n", inline: false });
  }

  for (const group of groups) {
    const value =
      displayMode === "today_tomorrow"
        ? group.items
            .map((evento) =>
              buildEventText(evento, ahora, ianaZone, offset, displayMode),
            )
            .join("\n\n")
        : buildDayBlock(
            group.dayName,
            group.items,
            ahora,
            ianaZone,
            offset,
            displayMode,
          );
    fields.push({ name: "\u200B", value, inline: false });
  }

  fields.push({
    name: "\u200A",
    value: `-# **Última actualización:**\n <t:${ahora}:t>`,
  });

  embed.addFields(fields);
  embed.setDescription(description);
  return embed;
}

function generarContenidoWhatsapp(eventos, offset, displayMode = "all") {
  const ahora = Math.floor(Date.now() / 1000);
  // WhatsApp solo debe incluir eventos que todavía no comenzaron.
  const eventosActivos = (eventos || []).filter(
    (evento) => evento.timestamp > ahora,
  );
  const groups = agruparEventosPorDia(
    eventosActivos,
    offset,
    ahora,
    displayMode,
  );
  const zonas = [
    { bandera: "🇦🇷", zona: "America/Argentina/Buenos_Aires" },
    { bandera: "🇻🇪", zona: "America/Caracas" },
    { bandera: "🇵🇪", zona: "America/Lima" },
  ];
  const formatoHora = new Map();

  function horaLocal(timestamp, zona) {
    if (!formatoHora.has(zona)) {
      formatoHora.set(
        zona,
        new Intl.DateTimeFormat("en-GB", {
          timeZone: zona,
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }),
      );
    }
    return formatoHora.get(zona).format(new Date(timestamp * 1000));
  }

  if (!groups.length) return "No hay eventos activos para exportar.";

  return groups
    .flatMap((group) =>
      group.items.map((evento) => {
        const titulo = String(evento.nombre || "Evento").replace(/[*_~\`]/g, "");
        const horarios = zonas
          .map(({ bandera, zona }) => bandera + " " + horaLocal(evento.timestamp, zona))
          .join(" · ");
        return "*" + titulo + "*\n" + horarios;
      }),
    )
    .join("\n\n");
}

function generarContenidoHorarios(
  eventos,
  offset,
  additionalText,
  ianaZone = null,
  displayMode = "all",
) {
  const ahora = Math.floor(Date.now() / 1000);
  let out = additionalText ? `${additionalText}\n\n` : "";

  if (!eventos || eventos.length === 0) {
    return `${out}No hay eventos cargados\nÚltima actualización: <t:${ahora}:t>`;
  }

  const groups = agruparEventosPorDia(eventos, offset, ahora, displayMode);

  if (!groups.length) {
    return `${out}No hay eventos para hoy ni mañana\nÚltima actualización: <t:${ahora}:t>`;
  }

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (i > 0) out += "\n";
    out += `**${group.dayName}**\n`;

    for (const evento of group.items) {
      const horaDisplay = formatTimeWithFlag(
        evento.timestamp,
        ianaZone,
        offset,
      );
      const titulo = evento.nombre ? `**${evento.nombre}**` : "**Evento**";
      const idPart = `**#${evento.id}**`;
      out += `-# Evento: ${idPart} \n 📌 ${titulo} \n ${horaDisplay} · **<t:${evento.timestamp}:t>** (<t:${evento.timestamp}:R>)`;
    }

    if (i < groups.length - 1) out += "\n";
  }

  return `${out}\nÚltima actualización: <t:${ahora}:t>`;
}

function generarEmbedProximo(
  evento,
  embedColor = "#6c04f3",
  ianaZone = "Europe/Madrid",
) {
  const embed = new EmbedBuilder()
    .setColor(embedColor)
    .setTitle("🔔 PRÓXIMO EVENTO");

  if (!evento) {
    embed.setDescription("😴 **No hay próximos eventos cargados**");
    return embed;
  }

  const zonas = [
    { nombre: "ES", zona: "Europe/Madrid", bandera: "🇪🇸" },
    {
      nombre: "ARG",
      zona: "America/Argentina/Buenos_Aires",
      bandera: "🇦🇷",
    },
    { nombre: "VE", zona: "America/Caracas", bandera: "🇻🇪" },
    { nombre: "PE", zona: "America/Lima", bandera: "🇵🇪" },
    { nombre: "NY", zona: "America/New_York", bandera: "🇺🇸" },
  ];

  const formatters = new Map();

  function formatoLocal(timestamp, zona) {
    if (!formatters.has(zona)) {
      formatters.set(
        zona,
        new Intl.DateTimeFormat("es-ES", {
          timeZone: zona,
          weekday: "short",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }),
      );
    }

    return formatters.get(zona).format(new Date(timestamp * 1000));
  }

  const horarios = zonas
    .map(({ nombre, zona, bandera }) => {
      return `${bandera} **${nombre}:** ${formatoLocal(
        evento.timestamp,
        zona,
      )}`;
    })
    .join("\n");

  embed.setDescription(
    [
      "■■■■■■■■■■■■■■■■■■■",
      "",
      `**${evento.nombre}**`,
      "",
      horarios,
      "",
      `⏳ Spawn en: **<t:${evento.timestamp}:R>**`,
    ].join("\n"),
  );

  return embed;
}
module.exports = {
  generarEmbedHorarios,
  generarContenidoHorarios,
  generarContenidoWhatsapp,
  generarEmbedProximo,
};
