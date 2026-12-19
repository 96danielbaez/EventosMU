require("dotenv").config();
const {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  ChannelSelectMenuBuilder,
  Events,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
} = require("discord.js");

const {
  Settings,
  EventModel,
  getSettings,
  connectDB,
  ensureDisplayModeMigration,
  getNextEventId,
} = require("./src/db");

const {
  TIME_RE,
  DATE_RE,
  TIMEZONES_LIST,
  IANA_TO_COUNTRY_CODE,
  replyAndDelete,
  scheduleEphemeralReplyDeletion,
  scheduleEphemeralMessageDeletion,
  tzTimestampFromComponents,
  tzComponentsFromTimestamp,
  getFlagEmoji,
  normalizeString,
  getOffsetHours,
  formatTimeWithFlag,
  getWeekdayNumberFromText,
  getNextWeeklyTimestamp,
} = require("./src/helpers");

const { generarEmbedHorarios, generarContenidoWhatsapp, generarEmbedProximo } = require("./src/embeds");

const BOT_TOKEN = process.env.DISCORD_TOKEN || process.env.TOKEN;
const GOOGLE_SHEETS_CSV_URL = process.env.GOOGLE_SHEETS_CSV_URL;

function normalizeText(value) {
  return String(value ?? "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function parseRespawnSeconds(value) {
  if (value == null) return 0;

  const match = String(value)
    .trim()
    .match(/^(?:(\d+)h)?(?:(\d{1,2})m)?$/i);

  if (!match || (!match[1] && !match[2])) return null;

  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);

  if (
    !Number.isSafeInteger(hours) ||
    minutes > 59 ||
    (hours === 0 && minutes === 0)
  ) {
    return null;
  }

  const seconds = (hours * 60 + minutes) * 60;
  return Number.isSafeInteger(seconds) ? seconds : null;
}

function parseCsvLine(line) {
  const values = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      values.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }

  values.push(current.trim());
  return values;
}

async function leerEventosDesdeHoja() {
  try {
    const response = await fetch(GOOGLE_SHEETS_CSV_URL, {
      headers: {
        "User-Agent": "Mozilla/5.0",
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    let csv = await response.text();
    if (csv.startsWith("\uFEFF")) csv = csv.slice(1);

    const lines = csv
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length < 2) return [];

    const headers = parseCsvLine(lines[0]).map((header) =>
      normalizeText(header),
    );
    const rows = [];

    for (let i = 1; i < lines.length; i++) {
      const values = parseCsvLine(lines[i]);
      const row = {};
      headers.forEach((header, index) => {
        row[header] = values[index] ?? "";
      });
      rows.push(row);
    }

    return rows;
  } catch (error) {
    console.error("Error leyendo la hoja de Google Sheets:", error);
    return [];
  }
}

if (!BOT_TOKEN) {
  console.error(
    "❌ No se encontró el token del bot. Define DISCORD_TOKEN o TOKEN en .env",
  );
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
  ],
  partials: [Partials.Message],
});

const guildsTimeouts = new Map();

// Restaurar inmediatamente el panel principal si alguien elimina el mensaje.
client.on(Events.MessageDelete, async (message) => {
  const guildId = message.guildId;
  const messageId = message.id;
  const channelId = message.channelId;

  if (!guildId || !messageId || !channelId) return;

  try {
    const settings = await Settings.findOne({
      guildId,
      channelId,
      $or: [
        { messageId },
        { controlPanelMessageIds: messageId },
      ],
    });

    if (!settings) return;

    console.warn(
      `Mensaje del panel de control eliminado en guild=${guildId}. Se volverá a publicar.`,
    );
    await actualizarMensaje(client, guildId);
  } catch (error) {
    console.error("Error restaurando el panel principal eliminado:", error);
  }
});

// Registrar actividad humana únicamente en el canal configurado para /chat.
// No se responde ni se publica nada al recibir un mensaje.
client.on(Events.MessageCreate, async (message) => {
  if (
    !message.guild ||
    !message.author ||
    message.author.bot ||
    message.webhookId ||
    message.system
  ) {
    return;
  }

  try {
    await Settings.updateOne(
      {
        guildId: message.guild.id,
        chatChannelId: message.channelId,
      },
      {
        $set: { chatPanelLastHumanMessageId: message.id },
      },
    );
  } catch (error) {
    console.error("Error registrando actividad del chat general:", error);
  }
});

client.once(Events.ClientReady, async () => {
  console.log(`Conectado como ${client.user.tag}`);
  ensureDisplayModeMigration();
  startAutoUpdate(client);
  startMainPanelRecovery(client);
  startChatPanelUpdater(client);
});

async function limpiarEventosPasados(guildId, limite) {
  const oldEvents = await EventModel.find({
    guildId,
    timestamp: { $lt: limite },
  });

  let eliminados = 0;
  let recurrentesActualizados = 0;

  for (const ev of oldEvents) {
    if (ev.repeat === "daily" || ev.repeat === "weekly") {
      ev.lastOccurrenceTimestamp = ev.timestamp;
      const intervalo = ev.repeat === "daily" ? 24 * 60 * 60 : 7 * 24 * 60 * 60;
      while (ev.timestamp < limite) ev.timestamp += intervalo;
      ev.avisosEnviados = [];
      await ev.save();
      recurrentesActualizados++;
    } else {
      await EventModel.deleteOne({ _id: ev._id });
      eliminados++;
    }
  }

  return { eliminados, recurrentesActualizados };
}

async function ejecutarImportacionHorarios(interaction) {
  const settings = await getSettings(interaction.guild.id);
  if (!settings.channelId) {
    return { ok: false, message: "❌ Primero definí el canal de eventos con /canal antes de importar." };
  }

  try {
    const rows = await leerEventosDesdeHoja();
    if (!rows.length) {
      return { ok: false, message: "❌ No encontré eventos en la hoja pública o la URL no está disponible." };
    }

    const offset = settings.timezone;
    const nowSec = Math.floor(Date.now() / 1000);
    const nowTz = tzComponentsFromTimestamp(nowSec, offset);
    const eventosPreparados = [];
    const dayMap = {
      domingo: 0, lunes: 1, martes: 2, miercoles: 3, miércoles: 3,
      jueves: 4, viernes: 5, sabado: 6, sábado: 6,
    };

    // La hoja es la única fuente de eventos recurrentes. Los manuales nunca se modifican.
    for (const row of rows) {
      const nombre = String(row.evento || "").trim();
      const horario = String(row.horario || "").trim();
      const dia = String(row.dia || "").trim();
      const repetirRaw = String(row.repetir || "").trim();
      const repetir = ["si", "yes", "true", "1", "s", "y"].includes(normalizeText(repetirRaw));

      // Solo se importan filas recurrentes; sin repetición no pertenecen al calendario de Sheets.
      if (!repetir || !nombre || !horario || !TIME_RE.test(horario)) continue;

      const [h, m] = horario.split(":").map(Number);
      let timestamp;
      let repeatType;
      let weekdayKey = "daily";

      if (dia) {
        const targetWeekday = dayMap[normalizeText(dia)];
        if (targetWeekday === undefined) continue;
        timestamp = getNextWeeklyTimestamp(targetWeekday, h, m, nowSec, offset);
        repeatType = "weekly";
        weekdayKey = String(targetWeekday);
      } else {
        timestamp = tzTimestampFromComponents(nowTz.year, nowTz.month, nowTz.day, h, m, offset);
        if (timestamp < nowSec) timestamp += 24 * 60 * 60;
        repeatType = "daily";
      }

      if (!Number.isFinite(timestamp)) continue;
      const nombreNormalizado = normalizeText(nombre);
      const sourceKey = [nombreNormalizado, repeatType, weekdayKey, h, m].join("|");
      eventosPreparados.push({
        guildId: interaction.guild.id,
        nombre: nombre.toUpperCase(),
        timestamp,
        repeat: repeatType,
        sourceKey,
        userId: interaction.user.id,
        username: interaction.user.username,
      });
    }

    if (!eventosPreparados.length) {
      return { ok: false, message: "❌ La hoja no contiene horarios recurrentes válidos. No se modificó ningún evento." };
    }

    const session = await EventModel.startSession();
    let agregados = 0;
    let actualizados = 0;
    let eliminados = 0;

    try {
      await session.withTransaction(async () => {
        const existentes = await EventModel.find({
          guildId: interaction.guild.id,
          repeat: { $in: ["daily", "weekly"] },
        }).session(session);

        const existentesPorClave = new Map();
        for (const evento of existentes) {
          let key = evento.sourceKey;
          if (!key) {
            const partes = tzComponentsFromTimestamp(evento.timestamp, offset);
            const tipo = evento.repeat;
            const weekday = tipo === "weekly"
              ? String(new Date(Date.UTC(partes.year, partes.month, partes.day)).getUTCDay())
              : "daily";
            key = [
              normalizeText(evento.nombre),
              tipo,
              weekday,
              partes.hour,
              partes.minute,
            ].join("|");
          }
          if (!existentesPorClave.has(key)) existentesPorClave.set(key, evento);
        }

        const idsOcupados = new Set(
          (await EventModel.find({ guildId: interaction.guild.id }).select("id").session(session))
            .map((evento) => evento.id),
        );
        let siguienteId = 1;
        const clavesImportadas = new Set();

        for (const datos of eventosPreparados) {
          clavesImportadas.add(datos.sourceKey);
          const existente = existentesPorClave.get(datos.sourceKey);

          if (existente) {
            existente.nombre = datos.nombre;
            existente.timestamp = datos.timestamp;
            existente.repeat = datos.repeat;
            existente.sourceKey = datos.sourceKey;
            existente.avisosEnviados = [];
            await existente.save({ session });
            actualizados++;
          } else {
            while (idsOcupados.has(siguienteId)) siguienteId++;
            await EventModel.create([{
              ...datos,
              id: siguienteId,
            }], { session });
            idsOcupados.add(siguienteId);
            siguienteId++;
            agregados++;
          }
        }

        const idsAEliminar = existentes
          .filter((evento) => {
            const key = evento.sourceKey || (() => {
              const partes = tzComponentsFromTimestamp(evento.timestamp, offset);
              const weekday = evento.repeat === "weekly"
                ? String(new Date(Date.UTC(partes.year, partes.month, partes.day)).getUTCDay())
                : "daily";
              return [
                normalizeText(evento.nombre),
                evento.repeat,
                weekday,
                partes.hour,
                partes.minute,
              ].join("|");
            })();
            return !clavesImportadas.has(key);
          })
          .map((evento) => evento._id);

        if (idsAEliminar.length) {
          const result = await EventModel.deleteMany(
            { _id: { $in: idsAEliminar }, guildId: interaction.guild.id },
            { session },
          );
          eliminados = result.deletedCount || 0;
        }
      });
    } finally {
      await session.endSession();
    }

    await actualizarMensaje(interaction.client, interaction.guild.id, interaction.user.id);
    return {
      ok: true,
      message: `✅ Sincronización completada: **${agregados} agregados**, **${actualizados} actualizados** y **${eliminados} eliminados** de Google Sheets. Los eventos manuales se conservaron.`,
    };
  } catch (error) {
    console.error("Error importando eventos desde la hoja:", error);
    return { ok: false, message: "❌ No pude importar la hoja. Revisá la URL o el formato de las columnas." };
  }
}
async function actualizarMensaje(client, guildId, updaterId = null) {
  const settings = await getSettings(guildId);
  if (!settings.channelId) return false;

  let channel;
  try {
    channel = await client.channels.fetch(settings.channelId);
  } catch (error) {
    console.error(
      `No se pudo obtener el canal ${settings.channelId} para guild ${guildId}:`,
      error,
    );
    settings.channelId = null;
    await settings.save().catch(() => {});
    return false;
  }

  if (updaterId) {
    settings.lastUpdatedBy = updaterId;
    await settings.save().catch(() => {});
  }

  const ahora = Math.floor(Date.now() / 1000);
  const offset = settings.timezone;
  const nowTz = tzComponentsFromTimestamp(ahora, offset);

  const inicioDelDiaTz = tzTimestampFromComponents(
    nowTz.year,
    nowTz.month,
    nowTz.day,
    0,
    0,
    offset,
  );

  try {
    // Limpieza automática: conserva la retención actual de 3 h 30 min.
    await limpiarEventosPasados(guildId, ahora - (3 * 60 * 60 + 30 * 60));
  } catch (e) {
    console.error("Error rotando eventos antiguos:", e);
  }

  const eventos = await EventModel.find({ guildId }).sort({ timestamp: 1 });

  let existingMessage = null;
  if (settings.messageId) {
    try {
      existingMessage = await channel.messages.fetch(settings.messageId);
      if (!existingMessage || existingMessage.author?.id !== client.user.id) {
        throw new Error("El mensaje principal no pertenece al bot.");
      }
    } catch (error) {
      console.warn(
        `Mensaje principal perdido para guild=${guildId}. Se recreará. messageId=${settings.messageId}`,
      );
      settings.messageId = null;
      await settings.save().catch(() => {});
      existingMessage = null;
    }
  }

  try {
    const visualMode =
      settings.displayMode === "all" ||
      settings.displayMode === "today_tomorrow"
        ? settings.displayMode
        : "today_tomorrow";

    const embed = generarEmbedHorarios(
      eventos,
      settings.timezone,
      settings.additionalText,
      settings.ianaZone,
      settings.embedColor,
      visualMode,
    );

    const sectionComponents = [// Fila 1: gestión directa de eventos.
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId("panel_agregar")
          .setLabel("Agregar")
          .setEmoji("➕")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId("panel_editar")
          .setLabel("Editar")
          .setEmoji("✏️")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId("panel_eliminar")
          .setLabel("Eliminar")
          .setEmoji("🗑️")
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId("panel_mostrar")
          .setLabel(settings.displayMode === "all" ? "Próximos" : "Todos")
          .setEmoji("📅")
          .setStyle(ButtonStyle.Secondary),
      ),

      // Fila 2: canales de publicación e intercambio de horarios.
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId("panel_canal_horarios")
          .setLabel("Canal horarios")
          .setEmoji("📅")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId("panel_canal_chat")
          .setLabel("Canal chat")
          .setEmoji("💬")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId("panel_importar")
          .setLabel("Importar")
          .setEmoji("📥")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId("exportar_whatsapp")
          .setLabel("Exportar")
          .setEmoji("📋")
          .setStyle(ButtonStyle.Success),
      ),

      // Fila 3: mantenimiento y configuración del servidor.
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId("panel_timezone")
          .setLabel("Zona horaria")
          .setEmoji("🌐")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId("limpiar_eventos_pasados")
          .setLabel("Limpiar")
          .setEmoji("🧹")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId("panel_resetear")
          .setLabel("Resetear")
          .setEmoji("⚠️")
          .setStyle(ButtonStyle.Danger),
      ),];
    const sectionTitles = [
      "📅 **GESTIÓN DE EVENTOS**",
      "📂 **CANALES Y DATOS**",
      "⚙️ **CONFIGURACIÓN Y MANTENIMIENTO**",
    ];



    if (existingMessage) {
      try {
        await existingMessage.edit({ embeds: [embed], components: [] });
      } catch (editError) {
        const isMissingMessage =
          editError?.code === 10008 ||
          editError?.status === 404 ||
          /Unknown Message|Unknown Channel/i.test(
            String(editError?.message || ""),
          );

        if (isMissingMessage) {
          settings.messageId = null;
          await settings.save().catch(() => {});

          const m = await channel.send({ embeds: [embed] });
          settings.messageId = m.id;
          await settings.save();
        } else {
          throw editError;
        }
      }
    } else {
      const m = await channel.send({ embeds: [embed] });
      settings.messageId = m.id;
      await settings.save();
    }

    // Cada sección es un mensaje independiente: título arriba y su fila
    // de botones en el mismo mensaje, fuera del embed de horarios.
    const savedSectionIds = Array.isArray(settings.controlPanelMessageIds)
      ? settings.controlPanelMessageIds
      : [];
    const nextSectionIds = [];

    for (let i = 0; i < sectionTitles.length; i++) {
      let sectionMessage = null;
      const savedId = savedSectionIds[i];

      if (savedId) {
        try {
          sectionMessage = await channel.messages.fetch(savedId);
          if (sectionMessage.author?.id !== client.user.id) sectionMessage = null;
        } catch (error) {
          if (!esMensajeEliminado(error)) {
            console.error("No se pudo obtener una sección del panel:", error);
            continue;
          }
        }
      }

      const payload = {
        content: sectionTitles[i],
        components: [sectionComponents[i]],
      };

      if (sectionMessage) {
        await sectionMessage.edit(payload);
        nextSectionIds[i] = sectionMessage.id;
      } else {
        const created = await channel.send(payload);
        nextSectionIds[i] = created.id;
      }
    }

    settings.controlPanelMessageIds = nextSectionIds;
    await settings.save();

    if (guildsTimeouts.has(guildId)) {
      clearTimeout(guildsTimeouts.get(guildId));
    }

    const proximoEvento = eventos.find((e) => e.timestamp > ahora);
    const proximaMedianocheTz = tzTimestampFromComponents(
      nowTz.year,
      nowTz.month,
      nowTz.day + 1,
      0,
      0,
      offset,
    );

    const eventosEnGracia = eventos
      .filter((e) => e.timestamp <= ahora && e.timestamp + (3 * 60 * 60 + 30 * 60) > ahora)
      .map((e) => e.timestamp + (3 * 60 * 60 + 30 * 60));

    const refreshCandidates = [
      proximaMedianocheTz,
      ...(proximoEvento ? [proximoEvento.timestamp] : []),
      ...eventosEnGracia,
    ];

    const proximoUpdate = refreshCandidates.length
      ? Math.min(...refreshCandidates)
      : proximaMedianocheTz;

    const delay = (proximoUpdate - ahora) * 1000 + 2000;
    const MAX_DELAY = 24 * 60 * 60 * 1000;
    const finalDelay = Math.max(0, Math.min(delay, MAX_DELAY));

    const timer = setTimeout(
      () => actualizarMensaje(client, guildId),
      finalDelay,
    );
    guildsTimeouts.set(guildId, timer);
    return true;
  } catch (err) {
    console.error("Error actualizarMensaje:", err);
    return false;
  }
}

function startAutoUpdate(client) {
  console.log("Iniciando sistema de actualización automática por eventos...");

  Settings.find({ channelId: { $exists: true } })
    .then(async (allSettings) => {
      for (const s of allSettings) {
        try {
          await actualizarMensaje(client, s.guildId);
        } catch (err) {
          console.error(`Error inicializando guild ${s.guildId}:`, err);
        }
      }
    })
    .catch((err) =>
      console.error("Error cargando configuraciones iniciales:", err),
    );
}

// PANEL PRINCIPAL: respaldo periódico por si Discord no entrega el evento MessageDelete.
let mainPanelRecoveryRunning = false;

async function verificarPanelesPrincipales(client) {
  if (mainPanelRecoveryRunning) return;
  mainPanelRecoveryRunning = true;

  try {
    const configuraciones = await Settings.find({
      channelId: { $exists: true, $nin: [null, ""] },
    });

    for (const settings of configuraciones) {
      try {
        const canal = await client.channels.fetch(settings.channelId).catch(() => null);
        if (!canal?.messages) continue;

        let mensajeExiste = false;
        if (settings.messageId) {
          try {
            const mensaje = await canal.messages.fetch(settings.messageId, { force: true });
            mensajeExiste = Boolean(mensaje && mensaje.author?.id === client.user.id);
          } catch (error) {
            if (!esMensajeEliminado(error)) {
              console.error("No se pudo verificar el panel principal:", error);
              continue;
            }
          }
        }

        let seccionesExisten = Array.isArray(settings.controlPanelMessageIds)
          && settings.controlPanelMessageIds.length === 3;

        if (seccionesExisten) {
          for (const sectionId of settings.controlPanelMessageIds) {
            try {
              const section = await canal.messages.fetch(sectionId, { force: true });
              if (!section || section.author?.id !== client.user.id) {
                seccionesExisten = false;
                break;
              }
            } catch (error) {
              if (esMensajeEliminado(error)) {
                seccionesExisten = false;
                break;
              }
              console.error("No se pudo verificar una sección del panel:", error);
              seccionesExisten = true;
              break;
            }
          }
        }

        if (!mensajeExiste || !seccionesExisten) {
          console.warn(
            `Panel de control incompleto en guild=${settings.guildId}. Se restaurará.`,
          );
          await actualizarMensaje(client, settings.guildId);
        }
      } catch (error) {
        console.error(
          `Error verificando el panel principal de ${settings.guildId}:`,
          error,
        );
      }
    }
  } catch (error) {
    console.error("Error cargando los paneles principales para recuperación:", error);
  } finally {
    mainPanelRecoveryRunning = false;
  }
}

function startMainPanelRecovery(client) {
  console.log("Sistema de recuperación del panel principal iniciado.");
  verificarPanelesPrincipales(client);

  setInterval(() => {
    verificarPanelesPrincipales(client);
  }, 15000);
}

// PANEL ÚNICO DE EVENTOS
let chatPanelUpdaterRunning = false;

// Detectar si el mensaje principal fue eliminado de Discord.
function esMensajeEliminado(error) {
  return (
    error?.code === 10008 ||
    error?.status === 404 ||
    /Unknown Message/i.test(String(error?.message || ""))
  );
}

// Construir un único embed con los tres estados de los eventos.
function crearEmbedPanelChat(eventos, settings, ahora) {
  const ocurrencias = [];

  for (const evento of eventos) {
    // Última ocurrencia de un evento recurrente.
    if (
      evento.lastOccurrenceTimestamp &&
      ahora >= evento.lastOccurrenceTimestamp + 1800 &&
      ahora < evento.lastOccurrenceTimestamp + 12600
    ) {
      ocurrencias.push({
        id: evento.id,
        nombre: evento.nombre,
        timestamp: evento.lastOccurrenceTimestamp,
      });
    }

    // Ocurrencia actual o próxima.
    if (evento.timestamp + 12600 > ahora) {
      ocurrencias.push({
        id: evento.id,
        nombre: evento.nombre,
        timestamp: evento.timestamp,
      });
    }
  }

  // Los próximos se limitan a hoy y mañana, según el UTC configurado.
  const ahoraTz = tzComponentsFromTimestamp(ahora, settings.timezone);
  const limiteProximos = tzTimestampFromComponents(
    ahoraTz.year,
    ahoraTz.month,
    ahoraTz.day + 2,
    0,
    0,
    settings.timezone,
  );

  const proximos = [];
  const enCurso = [];
  const finalizados = [];
  const estadosPanel = [];

  for (const evento of ocurrencias) {
    const inicio = evento.timestamp;
    const horaBot = tzComponentsFromTimestamp(inicio, settings.timezone);
    const horaCargada = `${String(horaBot.hour).padStart(2, "0")}:${String(horaBot.minute).padStart(2, "0")}`;
    const linea = `[📌] **${evento.nombre}** ➜ ${horaCargada} · **<t:${inicio}:t>** \n *(<t:${inicio}:R>)*`;

    if (inicio > ahora) {
      if (inicio < limiteProximos) {
        const restante = inicio - ahora;

        // Mostrar únicamente eventos que comienzan dentro de los próximos 60 minutos.
        if (restante <= 3600) {
          let grupo = "60";

          if (restante <= 900) {
            grupo = "15";
          } else if (restante <= 1800) {
            grupo = "30";
          }

          estadosPanel.push({
            id: evento.id,
            timestamp: inicio,
            estado: grupo,
          });
          proximos.push({
            timestamp: inicio,
            grupo,
            texto: `${linea}`,
          });
        }
      }
      continue;
    }

    if (ahora < inicio + 1800) {
      estadosPanel.push({
        id: evento.id,
        timestamp: inicio,
        estado: "en_curso",
      });
      enCurso.push(`${linea}`);
    } else if (ahora < inicio + 12600) {
      finalizados.push(`~~${linea}~~`);
    }
  }

  // Mostrar todos los eventos dentro de los próximos 60 minutos, ordenados por hora.
  proximos.sort((a, b) => a.timestamp - b.timestamp);

  const proximos60 = proximos.filter((evento) => evento.grupo === "60").map((evento) => evento.texto);
  const proximos30 = proximos.filter((evento) => evento.grupo === "30").map((evento) => evento.texto);
  const proximos15 = proximos.filter((evento) => evento.grupo === "15").map((evento) => evento.texto);

  finalizados.sort((a, b) => {
    const ta = Number(a.match(/<t:(\d+):R>/)?.[1] || 0);
    const tb = Number(b.match(/<t:(\d+):R>/)?.[1] || 0);
    return tb - ta;
  });
  finalizados.splice(3);

  const seccion = (titulo, items) =>
    `**${titulo}**\n${items.join("\n")}`;

  // Los finalizados solo se muestran cuando no quedan próximos ni en curso.
  const mostrarFinalizados =
    proximos60.length === 0 &&
    proximos30.length === 0 &&
    proximos15.length === 0 &&
    enCurso.length === 0;

  // Mostrar únicamente las secciones que tienen eventos.
  // Los intervalos vacíos se ocultan automáticamente.
  const secciones = [
    { titulo: "[🔥]  EN CURSO", items: enCurso },
    {
      titulo: "[⏰]  PRÓXIMO EN 15 MIN",
      items: proximos15,
    },
    {
      titulo: "[⏰]  PRÓXIMO EN 30 MIN",
      items: proximos30,
    },
    {
      titulo: "[⏰]  PRÓXIMO EN 60 MIN",
      items: proximos60,
    },
    ...(mostrarFinalizados
      ? [{ titulo: "[🏁]  RECIENTES", items: finalizados }]
      : []),
  ].filter((grupo) => grupo.items.length > 0);

  let descripcion = secciones.length
    ? secciones.map((grupo) => seccion(grupo.titulo, grupo.items)).join("\n\n✦✦✦✦✦✦✦✦✦✦✦✦✦✦✦\n\n")
    : "😴 **No hay eventos para mostrar.**";

  descripcion += "\n\n-# Este panel de eventos se actualiza automáticamente.";

  if (descripcion.length > 3900) {
    descripcion =
      descripcion.slice(0, 3880) +
      "\n-# Lista recortada por el límite de Discord.";
  }

  // Prioridad del color: EN CURSO > 15 MIN > 30 MIN > 60 MIN > SOLO FINALIZADOS.
  let colorPanel = settings.embedColor || "#AA151B";

  if (enCurso.length > 0) {
    colorPanel = "#2ECC71"; // Verde: en curso
  } else if (proximos15.length > 0) {
    colorPanel = "#F1C40F"; // Amarillo: próximo en 15 minutos
  } else if (proximos30.length > 0) {
    colorPanel = "#E67E22"; // Naranja: próximo en 30 minutos
  } else if (proximos60.length > 0) {
    colorPanel = "#E74C3C"; // Rojo: próximo en 60 minutos
  } else if (finalizados.length > 0) {
    colorPanel = "#808080"; // Gris: solo finalizados
  }

  estadosPanel.sort(
    (a, b) =>
      a.timestamp - b.timestamp ||
      String(a.id).localeCompare(String(b.id)),
  );

  const embed = new EmbedBuilder()
    .setColor(colorPanel)
    .setTitle("⚔️ EVENTOS/BOSSES ⚔️")
    .setDescription(descripcion);

  return {
    embed,
    estadoHash: JSON.stringify(estadosPanel),
  };
}

// Mantener un único panel activo. Solo republicar al cambiar el estado de un evento
// y si hubo actividad humana desde la última publicación.
async function actualizarPanelChat(client, settings, ahora) {
  const canal = await client.channels
    .fetch(settings.chatChannelId)
    .catch(() => null);

  if (!canal || !canal.isTextBased() || !canal.send || !canal.messages) {
    return;
  }

  const eventos = await EventModel.find({ guildId: settings.guildId })
    .sort({ timestamp: 1 })
    .lean();

  const { embed, estadoHash } = crearEmbedPanelChat(
    eventos,
    settings,
    ahora,
  );
  // Cuando solo quedan eventos finalizados, nunca mover el panel por actividad del chat.
  const soloFinalizados = embed.data.description?.includes("**[🏁]  RECIENTES**") ?? false;
  // El hash no incluye el pie dinámico: así no se edita el panel cada minuto.
  const contenido = JSON.stringify(embed.toJSON()) + "|panel-republicado-v17";
  embed.setFooter({ text: "EventosMU" });
  embed.setTimestamp(new Date(ahora * 1000));

  let mensaje = null;

  if (settings.chatPanelMessageId) {
    try {
      mensaje = await canal.messages.fetch({
        message: settings.chatPanelMessageId,
        force: true,
      });
    } catch (error) {
      if (!esMensajeEliminado(error)) {
        console.error("Error buscando el panel de eventos:", error);
        return;
      }

      settings.chatPanelMessageId = null;
      settings.chatPanelHash = null;
    }
  }

  if (!mensaje) {
    const actividadActual = await Settings.findOne({ guildId: settings.guildId })
      .select("chatPanelLastHumanMessageId")
      .lean();
    const nuevo = await canal.send({ embeds: [embed] });
    settings.chatPanelMessageId = nuevo.id;
    settings.chatPanelHash = contenido;
    settings.chatPanelStateHash = estadoHash;
    // La actividad previa a esta publicación no debe provocar una republicación.
    settings.chatPanelLastPublishedActivityId =
      actividadActual?.chatPanelLastHumanMessageId || null;
    await settings.save();
    console.log("Panel único de eventos creado para " + settings.guildId);
    return;
  }

  // La actividad del chat solo importa cuando cambia el estado de algún evento.
  // Los estados se comparan sin incluir el contador de tiempo ni el pie dinámico.
  const huboCambioEstado =
    Boolean(settings.chatPanelStateHash) &&
    settings.chatPanelStateHash !== estadoHash;
  let huboActividad = false;

  if (huboCambioEstado && !soloFinalizados) {
    const actividadActual = await Settings.findOne({ guildId: settings.guildId })
      .select("chatPanelLastHumanMessageId chatPanelLastPublishedActivityId")
      .lean();
    const ultimoMensajeHumano =
      actividadActual?.chatPanelLastHumanMessageId || null;

    huboActividad =
      Boolean(ultimoMensajeHumano) &&
      ultimoMensajeHumano !==
        (actividadActual?.chatPanelLastPublishedActivityId || null);

    // Recuperar actividad ocurrida mientras el bot estuvo desconectado.
    if (!huboActividad) {
      try {
        const mensajesPosteriores = await canal.messages.fetch({
          after: mensaje.id,
          limit: 100,
        });
        huboActividad = mensajesPosteriores.some(
          (msg) =>
            msg.guild &&
            msg.author &&
            !msg.author.bot &&
            !msg.webhookId &&
            !msg.system,
        );
      } catch (error) {
        console.error(
          "No se pudo comprobar la actividad posterior al panel:",
          error,
        );
      }
    }
  }

  if (huboCambioEstado && huboActividad && !soloFinalizados) {
    // Solo se mueve el panel al final cuando cambia el estado y hubo charla.
    try {
      await mensaje.delete();
    } catch (error) {
      if (!esMensajeEliminado(error)) {
        console.error("No se pudo retirar el panel anterior:", error);
        return;
      }
    }

    settings.chatPanelMessageId = null;
    settings.chatPanelHash = null;
    await settings.save();

    const actividadAlPublicar = await Settings.findOne({
      guildId: settings.guildId,
    })
      .select("chatPanelLastHumanMessageId")
      .lean();
    const nuevo = await canal.send({ embeds: [embed] });
    settings.chatPanelMessageId = nuevo.id;
    settings.chatPanelHash = contenido;
    settings.chatPanelLastPublishedActivityId =
      actividadAlPublicar?.chatPanelLastHumanMessageId || null;
    settings.chatPanelStateHash = estadoHash;
    await settings.save();

    console.log(
      "Panel republicado por cambio de estado y actividad para " +
        settings.guildId,
    );
  } else {
    // Si cambia el estado sin charla, o cambia el contenido por otra razón,
    // actualizar el mismo mensaje sin moverlo al final del canal.
    if (settings.chatPanelHash !== contenido) {
      await mensaje.edit({ embeds: [embed] });
      settings.chatPanelHash = contenido;
      console.log("Panel de eventos editado para " + settings.guildId);
    }

    // También inicializa el estado en instalaciones que aún no tenían este dato.
    settings.chatPanelStateHash = estadoHash;
    await settings.save();
  }
}

// Actualizar los paneles configurados; no envía avisos ni mensajes auxiliares.
async function actualizarPanelesChat(client) {
  if (chatPanelUpdaterRunning) return;

  chatPanelUpdaterRunning = true;

  try {
    const ahora = Math.floor(Date.now() / 1000);
    const configuraciones = await Settings.find({
      chatChannelId: { $exists: true, $nin: [null, ""] },
    });

    for (const settings of configuraciones) {
      try {
        await actualizarPanelChat(client, settings, ahora);
      } catch (error) {
        console.error(
          "Error actualizando el panel de eventos de " + settings.guildId + ":",
          error,
        );
      }
    }
  } catch (error) {
    console.error("Error cargando los paneles de eventos:", error);
  } finally {
    chatPanelUpdaterRunning = false;
  }
}

function startChatPanelUpdater(client) {
  console.log("Actualizador del panel único de eventos iniciado.");

  actualizarPanelesChat(client);

  setInterval(() => {
    actualizarPanelesChat(client);
  }, 15000);
}

async function tienePermiso(interaction) {
  if (!interaction.guild || !interaction.user) return false;

  // El dueño siempre conserva el acceso, incluso si no hay un rol configurado.
  if (interaction.guild.ownerId === interaction.user.id) return true;

  const settings = await getSettings(interaction.guild.id);

  // No se concede acceso automático a administradores de Discord:
  // deben tener el rol configurado por el dueño.
  return Boolean(
    settings.roleId &&
    interaction.member?.roles?.cache?.has(settings.roleId),
  );
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isAutocomplete()) return;

    if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isChannelSelectMenu() || interaction.isModalSubmit()) {
      // Todos los componentes interactivos del bot respetan la misma regla de acceso.
      if (!(await tienePermiso(interaction))) {
        await interaction.reply({
          content: "❌ Solo el dueño del servidor o los miembros del rol autorizado pueden utilizar estos botones.",
          ephemeral: true,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && ["panel_canal_horarios", "panel_canal_chat"].includes(interaction.customId)) {
        const esChat = interaction.customId === "panel_canal_chat";
        const selector = new ChannelSelectMenuBuilder()
          .setCustomId(esChat ? "panel_seleccionar_canal_chat" : "panel_seleccionar_canal_horarios")
          .setPlaceholder(esChat ? "Elegí el canal para el embed de /chat" : "Elegí el canal para el embed de horarios")
          .setChannelTypes(ChannelType.GuildText)
          .setMinValues(1)
          .setMaxValues(1);

        await interaction.reply({
          content: esChat
            ? "💬 **Configurar canal del embed /chat**\nSeleccioná el canal donde se publicará el panel de eventos."
            : "📅 **Configurar canal del embed de horarios**\nSeleccioná el canal donde se publicará el calendario.",
          components: [new ActionRowBuilder().addComponents(selector)],
          ephemeral: true,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isChannelSelectMenu()) {
        const canal = interaction.channels.first();
        if (!canal || !canal.isTextBased() || !canal.send) {
          await interaction.update({ content: "❌ Debés seleccionar un canal de texto válido.", components: [] });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }

        const settings = await getSettings(interaction.guild.id);

        if (interaction.customId === "panel_seleccionar_canal_horarios") {
          if (settings.channelId && settings.channelId !== canal.id && settings.messageId) {
            const canalAnterior = await interaction.client.channels.fetch(settings.channelId).catch(() => null);
            const mensajeAnterior = canalAnterior?.messages
              ? await canalAnterior.messages.fetch(settings.messageId).catch(() => null)
              : null;
            if (mensajeAnterior) await mensajeAnterior.delete().catch(() => {});
          }

          settings.channelId = canal.id;
          settings.messageId = null;
          await settings.save();
          const ok = await actualizarMensaje(interaction.client, interaction.guild.id, interaction.user.id);
          await interaction.update({
            content: ok
              ? `✅ Canal del embed de horarios configurado en <#${canal.id}>.`
              : "❌ No pude publicar el embed. Revisá los permisos del bot en ese canal.",
            components: [],
          });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }

        if (interaction.customId === "panel_seleccionar_canal_chat") {
          if (settings.chatChannelId && settings.chatChannelId !== canal.id && settings.chatPanelMessageId) {
            const canalAnterior = await interaction.client.channels.fetch(settings.chatChannelId).catch(() => null);
            const panelAnterior = canalAnterior?.messages
              ? await canalAnterior.messages.fetch(settings.chatPanelMessageId).catch(() => null)
              : null;
            if (panelAnterior) await panelAnterior.delete().catch(() => {});
            settings.chatPanelMessageId = null;
            settings.chatPanelHash = null;
            settings.chatPanelStateHash = null;
          }

          settings.chatChannelId = canal.id;
          settings.chatAvisos = [];
          settings.chatNotificationGroups = [];
          await settings.save();
          await actualizarPanelChat(interaction.client, settings, Math.floor(Date.now() / 1000));
          await interaction.update({
            content: `✅ Canal del embed /chat configurado en <#${canal.id}>.`,
            components: [],
          });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }
      }

      if (interaction.isButton() && interaction.customId === "panel_resetear") {
        const modal = new ModalBuilder()
          .setCustomId("modal_resetear_password")
          .setTitle("Verificar contraseña");

        const passwordInput = new TextInputBuilder()
          .setCustomId("password")
          .setLabel("Contraseña de reseteo")
          .setStyle(TextInputStyle.Short)
          .setPlaceholder("Ingresá la contraseña")
          .setMinLength(1)
          .setMaxLength(32)
          .setRequired(true);

        modal.addComponents(
          new ActionRowBuilder().addComponents(passwordInput),
        );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_timezone") {
        const menu = new StringSelectMenuBuilder()
          .setCustomId("panel_seleccionar_timezone")
          .setPlaceholder("Elegí el país o región")
          .addOptions(TIMEZONES_LIST.map((zone) => ({
            label: zone.name,
            value: zone.value,
          })));
        const row = new ActionRowBuilder().addComponents(menu);
        const manualRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("panel_timezone_manual")
            .setLabel("Escribir manualmente")
            .setEmoji("⌨️")
            .setStyle(ButtonStyle.Primary),
        );
        await interaction.reply({
          content: "🌐 **Configurar zona horaria**\nElegí un país de la lista o ingresá un desplazamiento UTC manual.",
          components: [row, manualRow],
          ephemeral: true,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_timezone_manual") {
        const modal = new ModalBuilder()
          .setCustomId("modal_timezone_manual")
          .setTitle("Zona horaria manual");
        const input = new TextInputBuilder()
          .setCustomId("offset")
          .setLabel("Desplazamiento UTC (ej: -3, +1 o UTC-3)")
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(10)
          .setPlaceholder("UTC-3");
        modal.addComponents(new ActionRowBuilder().addComponents(input));
        await interaction.showModal(modal);
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_importar") {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("panel_importar_confirmar")
            .setLabel("Sí, sincronizar horarios")
            .setEmoji("⚠️")
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId("panel_importar_cancelar")
            .setLabel("Cancelar")
            .setStyle(ButtonStyle.Secondary),
        );
        await interaction.reply({
          content: "📥 **Se sincronizarán los horarios recurrentes de Google Sheets.** Se agregarán los nuevos, se actualizarán los que cambiaron y se quitarán los que ya no estén en la hoja. Los eventos manuales (sin repetición) se conservarán. ¿Querés continuar?",
          components: [row],
          ephemeral: true,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_importar_cancelar") {
        await interaction.update({ content: "❎ Importación cancelada. No se modificó ningún horario.", components: [] });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_importar_confirmar") {
        await interaction.update({ content: "⏳ Importando horarios desde la hoja...", components: [] });
        const result = await ejecutarImportacionHorarios(interaction);
        await interaction.editReply({ content: result.message, components: [] });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_agregar") {
        const modal = new ModalBuilder()
          .setCustomId("modal_agregar_evento")
          .setTitle("Agregar evento");
        const fields = [
          ["nombre", "Nombre del evento", true, 100, "Ej: KUNDUN"],
          ["horario", "Horario (HH:mm)", true, 5, "05:30"],
          ["fecha_dia", "Fecha DD-MM o día semanal (opcional)", false, 15, "08-06 o Lunes"],
          ["respawn", "Respawn (opcional)", false, 20, "12h, 30m o 1h30m"],
        ];
        modal.addComponents(...fields.map(([id, label, required, maxLength, placeholder]) =>
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId(id)
              .setLabel(label)
              .setStyle(TextInputStyle.Short)
              .setRequired(required)
              .setMaxLength(maxLength)
              .setPlaceholder(placeholder),
          ),
        ));
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_eliminar") {
        const eventos = await EventModel.find({ guildId: interaction.guild.id }).sort({ timestamp: 1 }).lean();
        if (!eventos.length) {
          await interaction.reply({ content: "No hay eventos para eliminar.", ephemeral: true });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }
        const menu = new StringSelectMenuBuilder()
          .setCustomId("panel_seleccionar_eliminar")
          .setPlaceholder("Seleccioná el evento que querés eliminar")
          .addOptions(eventos.slice(0, 25).map(e => ({
            label: `#${e.id} • ${e.nombre}`.slice(0, 100),
            description: new Date(e.timestamp * 1000).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short", timeZone: "UTC" }).slice(0, 100),
            value: String(e.id),
          })));
        await interaction.reply({
          content: eventos.length > 25 ? "Mostrando los primeros 25 eventos. Seleccioná uno para continuar." : "Seleccioná el evento que querés eliminar.",
          components: [new ActionRowBuilder().addComponents(menu)],
          ephemeral: true,
        });
        // Si no selecciona nada, cerrar automáticamente el menú efímero.
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_editar") {
        const eventos = await EventModel.find({ guildId: interaction.guild.id }).sort({ timestamp: 1 }).lean();
        if (!eventos.length) {
          await interaction.reply({ content: "No hay eventos para editar.", ephemeral: true });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }
        const menu = new StringSelectMenuBuilder()
          .setCustomId("panel_seleccionar_editar")
          .setPlaceholder("Seleccioná el evento que querés editar")
          .addOptions(eventos.slice(0, 25).map(e => ({
            label: `#${e.id} • ${e.nombre}`.slice(0, 100),
            description: `ID ${e.id} • ${new Date(e.timestamp * 1000).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short", timeZone: "UTC" })}`.slice(0, 100),
            value: String(e.id),
          })));
        await interaction.reply({
          content: eventos.length > 25 ? "Mostrando los primeros 25 eventos. Seleccioná uno para editar." : "Seleccioná el evento que querés editar.",
          components: [new ActionRowBuilder().addComponents(menu)],
          ephemeral: true,
        });
        // Si no selecciona nada, cerrar automáticamente el menú efímero.
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_mostrar") {
        const settings = await getSettings(interaction.guild.id);
        settings.displayMode = settings.displayMode === "all" ? "today_tomorrow" : "all";
        await settings.save();
        await actualizarMensaje(interaction.client, interaction.guild.id, interaction.user.id);
        await interaction.reply({
          content: settings.displayMode === "all" ? "✅ Vista cambiada a **Todos**." : "✅ Vista cambiada a **Próximos (hoy y mañana)**.",
          ephemeral: true,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId === "panel_seleccionar_timezone") {
        const zone = TIMEZONES_LIST.find((item) => item.value === interaction.values[0]);
        if (!zone) {
          await interaction.update({ content: "❌ Zona horaria no válida.", components: [] });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }
        const settings = await getSettings(interaction.guild.id);
        settings.ianaZone = zone.value;
        settings.timezone = getOffsetHours(zone.value);
        await settings.save();
        await actualizarMensaje(interaction.client, interaction.guild.id, interaction.user.id);
        await interaction.update({
          content: `✅ Zona horaria configurada: **${zone.name}** (UTC${settings.timezone >= 0 ? "+" : ""}${settings.timezone}).`,
          components: [],
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isStringSelectMenu()) {
        const id = Number(interaction.values[0]);
        const evento = await EventModel.findOne({ guildId: interaction.guild.id, id });
        if (!evento) {
          await interaction.update({ content: "Ese evento ya no existe.", components: [] });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }

        if (interaction.customId === "panel_seleccionar_eliminar") {
          const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`panel_confirmar_eliminar:${id}`).setLabel("Confirmar eliminación").setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId("panel_cancelar").setLabel("Cancelar").setStyle(ButtonStyle.Secondary),
          );
          await interaction.update({ content: `¿Eliminar **#${id} • ${evento.nombre}**?`, components: [row] });
          // La confirmación también desaparece si no se confirma ni cancela.
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }

        if (interaction.customId === "panel_seleccionar_editar") {
          const settings = await getSettings(interaction.guild.id);
          const fecha = tzComponentsFromTimestamp(evento.timestamp, settings.timezone);
          const modal = new ModalBuilder()
            .setCustomId(`modal_editar_evento:${id}`)
            .setTitle(`Editar evento #${id}`);
          const fields = [
            ["nombre", "Nuevo nombre (vacío = mantener)", false, 100, evento.nombre],
            ["horario", "Nuevo horario HH:mm (opcional)", false, 5, `${String(fecha.hour).padStart(2,"0")}:${String(fecha.minute).padStart(2,"0")}`],
            ["fecha", "Nueva fecha DD-MM (opcional)", false, 5, `${String(fecha.day).padStart(2,"0")}-${String(fecha.month+1).padStart(2,"0")}`],
          ];
          modal.addComponents(...fields.map(([field, label, required, maxLength, placeholder]) =>
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId(field).setLabel(label).setStyle(TextInputStyle.Short).setRequired(required).setMaxLength(maxLength).setPlaceholder(placeholder),
            ),
          ));
          await interaction.showModal(modal);
          // Al abrir el formulario de edición, el menú efímero deja de ser necesario.
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }
      }

      if (interaction.isButton() && interaction.customId.startsWith("panel_confirmar_eliminar:")) {
        const id = Number(interaction.customId.split(":")[1]);
        const result = await EventModel.deleteOne({ guildId: interaction.guild.id, id });
        await actualizarMensaje(interaction.client, interaction.guild.id, interaction.user.id);
        await interaction.update({
          content: result.deletedCount ? `✅ Evento #${id} eliminado.` : "El evento ya no existía.",
          components: [],
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === "panel_cancelar") {
        // Al cancelar, eliminar el mensaje efímero inmediatamente.
        await interaction.deferUpdate();
        await interaction.deleteReply().catch(() => {});
        return;
      }

      if (interaction.isModalSubmit()) {
        // Collection#map recibe (valor, clave); convertir primero a entries evita
        // intentar desestructurar el componente como si fuera un par [clave, valor].
        const values = Object.fromEntries(
          [...interaction.fields.fields].map(([key, field]) => [
            key,
            field.value.trim(),
          ]),
        );
        if (interaction.customId === "modal_resetear_password") {
          const configuredPassword = process.env.RESET_PASSWORD;
          if (!configuredPassword) {
            await interaction.reply({
              content: "❌ La contraseña de reseteo no está configurada. Agregá RESET_PASSWORD al archivo .env.",
              ephemeral: true,
            });
            scheduleEphemeralReplyDeletion(interaction);
            return;
          }

          if (values.password !== configuredPassword) {
            await interaction.reply({
              content: "❌ Contraseña incorrecta. No se realizó ningún cambio.",
              ephemeral: true,
            });
            scheduleEphemeralReplyDeletion(interaction);
            return;
          }

          const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId("confirm_reset")
              .setLabel("Confirmar")
              .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
              .setCustomId("cancel_reset")
              .setLabel("Cancelar")
              .setStyle(ButtonStyle.Secondary),
          );

          const embed = new EmbedBuilder()
            .setDescription("¿ESTÁS SEGURO? •⚠️")
            .setColor(0xffcc00);

          await interaction.reply({
            embeds: [embed],
            components: [row],
            ephemeral: true,
          });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }

        if (interaction.customId === "modal_timezone_manual") {
          const input = (values.offset || "").trim().replace(/^UTC/i, "");
          if (!/^[+-]?(?:[0-9]{1,2}(?:\.[0-9]{1,2})?)$/.test(input)) {
            await interaction.reply({ content: "❌ Formato inválido. Usá por ejemplo **-3**, **+1** o **UTC-3**.", ephemeral: true });
            scheduleEphemeralReplyDeletion(interaction);
            return;
          }
          const manual = Number(input);
          if (!Number.isFinite(manual) || manual < -12 || manual > 14) {
            await interaction.reply({ content: "❌ El desplazamiento debe estar entre **UTC-12 y UTC+14**.", ephemeral: true });
            scheduleEphemeralReplyDeletion(interaction);
            return;
          }
          const settings = await getSettings(interaction.guild.id);
          settings.timezone = manual;
          settings.ianaZone = null;
          await settings.save();
          await actualizarMensaje(interaction.client, interaction.guild.id, interaction.user.id);
          await interaction.reply({
            content: `✅ Zona horaria manual configurada: **UTC${manual >= 0 ? "+" : ""}${manual}**.`,
            ephemeral: true,
          });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }

        if (interaction.customId === "modal_agregar_evento") {
          const nombre = values.nombre;
          const horario = values.horario;
          const fechaDia = values.fecha_dia || null;
          const fechaTexto = fechaDia && DATE_RE.test(fechaDia) ? fechaDia : null;
          const diaInput = fechaDia && !fechaTexto ? fechaDia : null;
          const respawnTexto = values.respawn || null;
          const respawnSeconds = parseRespawnSeconds(respawnTexto);
          if (!nombre || !TIME_RE.test(horario) || (fechaTexto && !DATE_RE.test(fechaTexto)) ||
              (fechaTexto && diaInput) || respawnSeconds === null) {
            await interaction.reply({ content: "❌ Datos inválidos. Revisá horario HH:mm, fecha DD-MM, no combines fecha y día, y respawn (ej. 1h30m).", ephemeral: true });
            scheduleEphemeralReplyDeletion(interaction);
            return;
          }
          const settings = await getSettings(interaction.guild.id);
          if (!settings.channelId) {
            await interaction.reply({ content: "❌ Primero definí el canal de eventos con /canal.", ephemeral: true });
            scheduleEphemeralReplyDeletion(interaction);
            return;
          }
          const offset = settings.timezone;
          const [h, m] = horario.split(":").map(Number);
          const nowSec = Math.floor(Date.now() / 1000);
          const nowTz = tzComponentsFromTimestamp(nowSec, offset);
          let year = nowTz.year, month = nowTz.month, day = nowTz.day, timestamp;
          if (fechaTexto) {
            const [d, mo] = fechaTexto.split("-").map(Number);
            timestamp = tzTimestampFromComponents(year, mo - 1, d, h, m, offset);
          } else if (diaInput) {
            const targetWeekday = getWeekdayNumberFromText(diaInput);
            if (targetWeekday === null) {
              await interaction.reply({ content: "❌ Día semanal inválido.", ephemeral: true });
              scheduleEphemeralReplyDeletion(interaction);
              return;
            }
            const todayWeekday = new Date(Date.UTC(year, month, day)).getUTCDay();
            const todayBaseTimestamp = tzTimestampFromComponents(year, month, day, h, m, offset);
            timestamp = targetWeekday === todayWeekday && todayBaseTimestamp + respawnSeconds > nowSec
              ? todayBaseTimestamp
              : getNextWeeklyTimestamp(targetWeekday, h, m, nowSec, offset);
          } else {
            timestamp = tzTimestampFromComponents(year, month, day, h, m, offset);
          }
          timestamp += respawnSeconds;
          if (!fechaTexto && !diaInput && timestamp <= nowSec) timestamp += 86400;
          const idNuevo = await getNextEventId(interaction.guild.id);
          await new EventModel({
            guildId: interaction.guild.id, id: idNuevo, nombre: nombre.toUpperCase(),
            timestamp, repeat: null,
            userId: interaction.user.id, username: interaction.user.username,
          }).save();
          await actualizarMensaje(interaction.client, interaction.guild.id, interaction.user.id);
          await interaction.reply({ content: `✅ Evento #${idNuevo} **${nombre.toUpperCase()}** agregado.`, ephemeral: true });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }

        if (interaction.customId.startsWith("modal_editar_evento:")) {
          const id = Number(interaction.customId.split(":")[1]);
          const evento = await EventModel.findOne({ guildId: interaction.guild.id, id });
          if (!evento) {
            await interaction.reply({ content: "❌ El evento ya no existe.", ephemeral: true });
            scheduleEphemeralReplyDeletion(interaction);
            return;
          }
          const nombre = values.nombre;
          const horario = values.horario;
          const fechaTexto = values.fecha;
          if ((horario && !TIME_RE.test(horario)) || (fechaTexto && !DATE_RE.test(fechaTexto))) {
            await interaction.reply({ content: "❌ Formato inválido. Usá horario HH:mm y fecha DD-MM.", ephemeral: true });
            scheduleEphemeralReplyDeletion(interaction);
            return;
          }
          if (nombre) evento.nombre = nombre.toUpperCase();
          if (horario || fechaTexto) {
            const settings = await getSettings(interaction.guild.id);
            const actual = tzComponentsFromTimestamp(evento.timestamp, settings.timezone);
            const h = horario ? Number(horario.split(":")[0]) : actual.hour;
            const m = horario ? Number(horario.split(":")[1]) : actual.minute;
            const d = fechaTexto ? Number(fechaTexto.split("-")[0]) : actual.day;
            const mo = fechaTexto ? Number(fechaTexto.split("-")[1]) - 1 : actual.month;
            evento.timestamp = tzTimestampFromComponents(actual.year, mo, d, h, m, settings.timezone);
          }
          await evento.save();
          await actualizarMensaje(interaction.client, interaction.guild.id, interaction.user.id);
          await interaction.reply({ content: `✅ Evento #${id} editado.`, ephemeral: true });
          scheduleEphemeralReplyDeletion(interaction);
          return;
        }
      }

      if (interaction.customId === "limpiar_eventos_pasados") {
        await interaction.deferReply({ ephemeral: true });
        const ahora = Math.floor(Date.now() / 1000);
        // Se considera pasado desde que llega su horario de inicio.
        const resultado = await limpiarEventosPasados(
          interaction.guild.id,
          ahora,
        );
        await actualizarMensaje(
          interaction.client,
          interaction.guild.id,
          interaction.user.id,
        );

        await interaction.editReply({
          content: `🧹 Limpieza completada. Eventos eliminados: **${resultado.eliminados}**. Recurrentes reprogramados: **${resultado.recurrentesActualizados}**.`,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.customId === "exportar_whatsapp") {
        await interaction.deferReply({ ephemeral: true });

        const settings = await getSettings(interaction.guild.id);
        const eventos = await EventModel.find({ guildId: interaction.guild.id })
          .sort({ timestamp: 1 })
          .lean();
        const displayMode =
          settings.displayMode === "all" ||
          settings.displayMode === "today_tomorrow"
            ? settings.displayMode
            : "today_tomorrow";
        const contenido = generarContenidoWhatsapp(
          eventos,
          settings.timezone,
          displayMode,
        );

        // Discord limita el contenido de cada mensaje a 2000 caracteres.
        // Separar por bloques de día/evento para que cada parte sea copiable.
        const bloques = contenido.split("\n\n");
        const partes = [];
        let parteActual = "";

        for (const bloque of bloques) {
          const candidato = parteActual
            ? `${parteActual}\n\n${bloque}`
            : bloque;
          if (candidato.length > 1850 && parteActual) {
            partes.push(parteActual);
            parteActual = bloque;
          } else {
            parteActual = candidato;
          }
        }
        if (parteActual) partes.push(parteActual);

        await interaction.editReply({
          content: `📋 **Horarios listos para WhatsApp**${partes.length > 1 ? ` (parte 1 de ${partes.length})` : ""}\n\`\`\`text\n${partes[0]}\n\`\`\``,
        });
        scheduleEphemeralReplyDeletion(interaction);

        for (let i = 1; i < partes.length; i++) {
          const mensajeParte = await interaction.followUp({
            content: `📋 **Horarios para WhatsApp (parte ${i + 1} de ${partes.length})**\n\`\`\`text\n${partes[i]}\n\`\`\``,
            ephemeral: true,
          });
          scheduleEphemeralMessageDeletion(mensajeParte);
        }
        return;
      }

      if (interaction.customId === "confirm_reset") {
        await interaction.deferUpdate();

        await EventModel.deleteMany({ guildId: interaction.guild.id });
        const settings = await getSettings(interaction.guild.id);
        settings.additionalText = undefined;
        await settings.save();
        await actualizarMensaje(
          interaction.client,
          interaction.guild.id,
          interaction.user.id,
        );

        const embed = new EmbedBuilder()
          .setDescription("✅ HORARIOS RESETEADOS")
          .setColor(0xff0000);
        await interaction.editReply({
          content: null,
          embeds: [embed],
          components: [],
          ephemeral: true,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (interaction.customId === "cancel_reset") {
        const embed = new EmbedBuilder()
          .setDescription("❌ CANCELADO")
          .setColor(0xff0000);
        await interaction.update({
          content: null,
          embeds: [embed],
          components: [],
          ephemeral: true,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      return;
    }

    const cmd = interaction.commandName;

    if (interaction.isChatInputCommand()) {
      const isOwner = interaction.guild?.ownerId === interaction.user.id;

      // /listar y /proximo son públicos. /permisos queda reservado al dueño;
      // el resto de los comandos requiere dueño o rol configurado.
      const isPublic = ["listar", "proximo"].includes(cmd);
      const autorizado = isPublic
        ? true
        : cmd === "permisos"
          ? isOwner
          : await tienePermiso(interaction);

      if (!autorizado) {
        await interaction.reply({
          content:
            cmd === "permisos"
              ? "❌ Solo el dueño del servidor puede cambiar el rol autorizado."
              : "❌ Solo el dueño del servidor o los miembros del rol autorizado pueden utilizar los comandos.",
          ephemeral: true,
        });
        scheduleEphemeralReplyDeletion(interaction);
        return;
      }

      if (cmd === "resetear") {
        const modal = new ModalBuilder()
          .setCustomId("modal_resetear_password")
          .setTitle("Verificar contraseña");

        const passwordInput = new TextInputBuilder()
          .setCustomId("password")
          .setLabel("Contraseña de reseteo")
          .setStyle(TextInputStyle.Short)
          .setPlaceholder("Ingresá la contraseña")
          .setMinLength(1)
          .setMaxLength(32)
          .setRequired(true);

        modal.addComponents(
          new ActionRowBuilder().addComponents(passwordInput),
        );
        await interaction.showModal(modal);
        return;
      }

      await interaction.deferReply({ ephemeral: !isPublic });
    }

    if (cmd === "importar") {
      const result = await ejecutarImportacionHorarios(interaction);
      return await replyAndDelete(interaction, result.message);
    }

    if (cmd === "permisos") {
      const rol = interaction.options.getRole("rol");
      if (!rol) {
        return await replyAndDelete(
          interaction,
          "❌ Debés seleccionar un rol válido.",
        );
      }

      const settings = await getSettings(interaction.guild.id);
      settings.roleId = rol.id;
      await settings.save();
      return await replyAndDelete(
        interaction,
        `✅ Rol autorizado: **${rol.name}**`,
      );
    }

    if (cmd === "canal") {
      const canal = interaction.options.getChannel("canal");
      if (!canal) {
        return await replyAndDelete(interaction, "❌ Canal inválido.");
      }

      const settings = await getSettings(interaction.guild.id);
      settings.channelId = canal.id;
      await settings.save();

      await actualizarMensaje(
        interaction.client,
        interaction.guild.id,
        interaction.user.id,
      );

      return await replyAndDelete(
        interaction,
        `✅ Canal configurado: <#${canal.id}>`,
      );
    }

    if (cmd === "chat") {
      const canal = interaction.options.getChannel("canal");
      const settings = await getSettings(interaction.guild.id);

      // Sin canal, eliminar y desactivar el panel principal.
      if (!canal) {
        if (settings.chatPanelMessageId && settings.chatChannelId) {
          const canalAnterior = await interaction.client.channels
            .fetch(settings.chatChannelId)
            .catch(() => null);
          const panelAnterior = canalAnterior?.messages
            ? await canalAnterior.messages
                .fetch(settings.chatPanelMessageId)
                .catch(() => null)
            : null;
          if (panelAnterior) await panelAnterior.delete().catch(() => {});
        }

        settings.chatChannelId = null;
        settings.chatPanelMessageId = null;
        settings.chatPanelHash = null;
        settings.chatAvisos = [];
        settings.chatNotificationGroups = [];
        await settings.save();

        return await replyAndDelete(
          interaction,
          "🔕 Panel automático de eventos desactivado.",
        );
      }

      if (!canal.isTextBased() || !canal.send) {
        return await replyAndDelete(
          interaction,
          "❌ Debés seleccionar un canal de texto.",
        );
      }

      // Si cambia el canal, eliminar el panel anterior.
      if (
        settings.chatChannelId &&
        settings.chatChannelId !== canal.id &&
        settings.chatPanelMessageId
      ) {
        const canalAnterior = await interaction.client.channels
          .fetch(settings.chatChannelId)
          .catch(() => null);
        const panelAnterior = canalAnterior?.messages
          ? await canalAnterior.messages
              .fetch(settings.chatPanelMessageId)
              .catch(() => null)
          : null;
        if (panelAnterior) await panelAnterior.delete().catch(() => {});
        settings.chatPanelMessageId = null;
        settings.chatPanelHash = null;
      }

      settings.chatChannelId = canal.id;
      // Se limpian los ajustes y estados del sistema viejo de avisos.
      settings.chatAvisos = [];
      settings.chatNotificationGroups = [];
      await settings.save();

      await actualizarPanelChat(
        interaction.client,
        settings,
        Math.floor(Date.now() / 1000),
      );

      return await replyAndDelete(
        interaction,
        `✅ Panel único de eventos configurado en <#${canal.id}>.\n\n` +
          "Se actualizará automáticamente con PRÓXIMO, EN CURSO y FINALIZADO.\n" +
          "No se enviarán notificaciones individuales ni menciones.",
      );
    }

    if (cmd === "agregar") {
      const nombre = interaction.options.getString("nombre");
      const horario = interaction.options.getString("horario");
      const fechaTexto = interaction.options.getString("fecha");
      const diaInput = interaction.options.getString("dia");
      const respawnTexto = interaction.options.getString("respawn");
      const respawnSeconds = parseRespawnSeconds(respawnTexto);

      if (respawnSeconds === null) {
        return await replyAndDelete(
          interaction,
          "❌ Formato de respawn inválido. Usa, por ejemplo: 12h, 1h, 30m o 1h30m.",
        );
      }

      if (!TIME_RE.test(horario)) {
        return await replyAndDelete(
          interaction,
          "❌ Formato de horario inválido. Usa HH:mm (ej: 05:30)",
        );
      }

      if (fechaTexto && !DATE_RE.test(fechaTexto)) {
        return await replyAndDelete(
          interaction,
          "❌ Formato de fecha inválido. Usa DD-MM (ej: 08-06)",
        );
      }

      if (fechaTexto && diaInput) {
        return await replyAndDelete(
          interaction,
          "❌ No podés usar 'fecha' y 'dia' al mismo tiempo.",
        );
      }

      const settings = await getSettings(interaction.guild.id);
      if (!settings.channelId) {
        return await replyAndDelete(
          interaction,
          "❌ Primero define el canal de eventos con /canal antes de agregar un evento.",
        );
      }

      const offset = settings.timezone;
      const [h, m] = horario.split(":").map(Number);
      const nowSec = Math.floor(Date.now() / 1000);
      const nowTz = tzComponentsFromTimestamp(nowSec, offset);

      let year = nowTz.year;
      let month = nowTz.month;
      let day = nowTz.day;
      let timestamp;

      if (fechaTexto) {
        const [dia, mes] = fechaTexto.split("-").map(Number);
        timestamp = tzTimestampFromComponents(year, mes - 1, dia, h, m, offset);
      } else if (diaInput) {
        const targetWeekday = getWeekdayNumberFromText(diaInput);
        if (targetWeekday === null) {
          return await replyAndDelete(
            interaction,
            "❌ Día inválido. Usá un día de la semana válido (Lunes, Martes, etc.).",
          );
        }

        // Si el horario base ya pasó hoy pero el respawn todavía queda por
        // delante, conservar la ocurrencia de hoy en lugar de saltar una semana.
        const todayWeekday = new Date(
          Date.UTC(nowTz.year, nowTz.month, nowTz.day),
        ).getUTCDay();
        const todayBaseTimestamp = tzTimestampFromComponents(
          year,
          month,
          day,
          h,
          m,
          offset,
        );

        timestamp =
          targetWeekday === todayWeekday &&
          todayBaseTimestamp + respawnSeconds > nowSec
            ? todayBaseTimestamp
            : getNextWeeklyTimestamp(
                targetWeekday,
                h,
                m,
                nowSec,
                offset,
              );
      } else {
        timestamp = tzTimestampFromComponents(year, month, day, h, m, offset);
      }

      // El respawn desplaza el horario que se guarda y se muestra.
      timestamp += respawnSeconds;

      // Sin fecha ni día explícitos, elegir la próxima ocurrencia del horario
      // final (incluyendo respawn), no del horario base.
      if (!fechaTexto && !diaInput && timestamp <= nowSec) {
        timestamp += 24 * 60 * 60;
      }

      const id = await getNextEventId(interaction.guild.id);
      const evento = new EventModel({
        guildId: interaction.guild.id,
        id,
        nombre: nombre.toUpperCase(),
        timestamp,
        repeat: repeatType,
        userId: interaction.user.id,
        username: interaction.user.username,
      });

      await evento.save();
      await actualizarMensaje(
        interaction.client,
        interaction.guild.id,
        interaction.user.id,
      );

      const horaFinal = tzComponentsFromTimestamp(timestamp, offset);
      const horaFinalTexto = `${String(horaFinal.hour).padStart(2, "0")}:${String(horaFinal.minute).padStart(2, "0")}`;

      return await replyAndDelete(
        interaction,
        `✅ Evento #${id} **AGREGADO**: **${nombre.toUpperCase()}** • Horario: **${horaFinalTexto}**${respawnTexto ? ` (Añadido respawn de +${respawnTexto})` : ""}`,
      );
    }

    if (cmd === "actualizar") {
      const settings = await getSettings(interaction.guild.id);
      if (!settings.channelId) {
        return await replyAndDelete(
          interaction,
          "❌ Primero define el canal de eventos con /canal.",
        );
      }

      try {
        const ok = await actualizarMensaje(
          interaction.client,
          interaction.guild.id,
          interaction.user.id,
        );

        if (!ok) {
          return await replyAndDelete(
            interaction,
            "❌ No pude actualizar el mensaje principal. Revisá el canal o los permisos del bot.",
          );
        }
      } catch (error) {
        console.error("Error al actualizar mensaje desde /actualizar:", error);
      }

      return await replyAndDelete(
        interaction,
        "✅ Mensaje de horarios **ACTUALIZADO**.",
      );
    }

    if (cmd === "configuracion") {
      const settings = await getSettings(interaction.guild.id);
      const zoneInfo = TIMEZONES_LIST.find(
        (tz) => tz.value === settings.ianaZone,
      );
      const flag = settings.ianaZone
        ? getFlagEmoji(IANA_TO_COUNTRY_CODE[settings.ianaZone])
        : "";
      const zoneDisplay = zoneInfo ? `${zoneInfo.name} ${flag}` : "Manual";

      const embed = new EmbedBuilder()
        .setTitle("⚙️ Configuración Actual")
        .setColor(settings.embedColor || "#6c04f3")
        .addFields(
          {
            name: "📍 Canal de Eventos",
            value: settings.channelId
              ? `<#${settings.channelId}>`
              : "No configurado",
            inline: true,
          },
          {
            name: "🌍 Zona Horaria",
            value: `${zoneDisplay} (UTC ${settings.timezone >= 0 ? "+" : ""}${settings.timezone})`,
            inline: true,
          },
          {
            name: "🛡️ Rol con Permisos",
            value: settings.roleId
              ? `<@&${settings.roleId}>`
              : "Todos (propietario/admin)",
            inline: true,
          },
          {
            name: "🎨 Color (Zona)",
            value: `**${settings.embedColor || "#6c04f3"}**`,
            inline: true,
          },
          {
            name: "📝 Mensaje Adicional",
            value: settings.additionalText || "Ninguno",
          },
          {
            name: "📅 Panel único de eventos",
            value: settings.chatChannelId
              ? `<#${settings.chatChannelId}>`
              : "Desactivado",
            inline: true,
          },
        )
        .setFooter({ text: "Datos guardados en MongoDB" });

      await interaction.editReply({ embeds: [embed], ephemeral: true });
      scheduleEphemeralReplyDeletion(interaction);
      return;
    }

    if (cmd === "mensaje") {
      const texto = interaction.options.getString("mensaje") || "";

      const settings = await getSettings(interaction.guild.id);
      settings.additionalText = texto || undefined;
      await settings.save();
      await actualizarMensaje(
        interaction.client,
        interaction.guild.id,
        interaction.user.id,
      );

      return await replyAndDelete(
        interaction,
        texto ? "✅ Mensaje **AGREGADO**." : "✅ Mensaje **BORRADO**.",
      );
    }

    if (cmd === "proximo") {
      const ahora = Math.floor(Date.now() / 1000);
      const guildId = interaction.guild.id;
      const settings = await getSettings(guildId);
      const evento = await EventModel.findOne({
        guildId,
        timestamp: { $gt: ahora },
      })
        .sort({ timestamp: 1 })
        .lean();

      if (!evento) {
        const embed = new EmbedBuilder()
          .setColor(settings.embedColor || "#6c04f3")
          .setTitle("PRÓXIMO EVENTO")
          .setDescription("😴 **No hay próximos eventos cargados**");
        await interaction.editReply({ embeds: [embed] });
        return;
      }

      const embed = generarEmbedProximo(
        evento,
        settings.embedColor,
        settings.ianaZone || "Europe/Madrid",
      );
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    if (cmd === "editar") {
      const id = interaction.options.getInteger("id");
      const nombre = interaction.options.getString("nombre");
      const horario = interaction.options.getString("horario");
      const fechaTexto = interaction.options.getString("fecha");

      if (!Number.isInteger(id) || id <= 0) {
        return await replyAndDelete(
          interaction,
          "❌ ID inválido. Debe ser un número entero positivo.",
        );
      }

      if (horario && !TIME_RE.test(horario)) {
        return await replyAndDelete(
          interaction,
          "❌ Formato de horario inválido. Usa HH:mm (ej: 05:30)",
        );
      }

      if (fechaTexto && !DATE_RE.test(fechaTexto)) {
        return await replyAndDelete(
          interaction,
          "❌ Formato de fecha inválido. Usa DD-MM (ej: 08-06)",
        );
      }

      const evento = await EventModel.findOne({
        guildId: interaction.guild.id,
        id,
      });

      if (!evento) {
        return await replyAndDelete(interaction, "❌ NO EXISTE");
      }

      if (nombre) evento.nombre = nombre.toUpperCase();
      if (horario || fechaTexto) {
        const settings = await getSettings(interaction.guild.id);
        const offset = settings.timezone;

        // Recuperar la fecha y hora actuales del evento.
        const fechaActual = tzComponentsFromTimestamp(evento.timestamp, offset);

        // Si no se especifica una fecha, conservar la del evento.
        const year = fechaActual.year;
        const month = fechaActual.month;
        const day = fechaActual.day;

        // Si no se especifica un horario, conservar el actual.
        const h = horario ? Number(horario.split(":")[0]) : fechaActual.hour;

        const m = horario ? Number(horario.split(":")[1]) : fechaActual.minute;

        let newTimestamp;

        if (fechaTexto) {
          const [dia, mes] = fechaTexto.split("-").map(Number);

          newTimestamp = tzTimestampFromComponents(
            year,
            mes - 1,
            dia,
            h,
            m,
            offset,
          );
        } else {
          newTimestamp = tzTimestampFromComponents(
            year,
            month,
            day,
            h,
            m,
            offset,
          );
        }

        evento.timestamp = newTimestamp;
      }

      await evento.save();
      await actualizarMensaje(
        interaction.client,
        interaction.guild.id,
        interaction.user.id,
      );

      return await replyAndDelete(interaction, `✅ EVENTO #${id} **EDITADO**`);
    }

    if (cmd === "eliminar") {
      const id = interaction.options.getInteger("id");

      if (!Number.isInteger(id) || id <= 0) {
        return await replyAndDelete(
          interaction,
          "❌ ID inválido. Debe ser un número entero positivo.",
        );
      }

      const result = await EventModel.deleteOne({
        guildId: interaction.guild.id,
        id,
      });

      if (result.deletedCount === 0) {
        return await replyAndDelete(interaction, `❌ No existe evento #${id}`);
      }

      await actualizarMensaje(
        interaction.client,
        interaction.guild.id,
        interaction.user.id,
      );

      return await replyAndDelete(
        interaction,
        `✅ EVENTO #${id} **ELIMINADO**`,
      );
    }

    if (cmd === "mostrar") {
      const modo = interaction.options.getString("modo");
      const normalized = ["all", "today_tomorrow"].includes(modo)
        ? modo
        : "all";

      const settings = await getSettings(interaction.guild.id);
      settings.displayMode = normalized;
      await settings.save();

      await actualizarMensaje(
        interaction.client,
        interaction.guild.id,
        interaction.user.id,
      );

      const label = normalized === "all" ? "Modo: edición" : "Modo: próximo";
      return await replyAndDelete(interaction, `✅ **${label}**`);
    }

    if (cmd === "timezone") {
      const manual = interaction.options.getNumber("manual");
      if (
        manual === null ||
        !Number.isFinite(manual) ||
        manual < -12 ||
        manual > 14
      ) {
        return await replyAndDelete(
          interaction,
          "El desplazamiento debe estar entre UTC-12 y UTC+14.",
        );
      }

      const settings = await getSettings(interaction.guild.id);
      settings.timezone = manual;
      settings.ianaZone = null;
      await settings.save();
      await actualizarMensaje(
        interaction.client,
        interaction.guild.id,
        interaction.user.id,
      );

      const signo = manual >= 0 ? "+" : "";
      return await replyAndDelete(
        interaction,
        `Desplazamiento UTC manual configurado: UTC${signo}${manual}.`,
      );
    }
    if (cmd === "color") {
      const colorInput = interaction.options.getString("color") || "";
      const normalized = colorInput.trim();
      const validHex = /^#([0-9A-Fa-f]{6})$/.test(normalized);

      if (!validHex) {
        return await replyAndDelete(
          interaction,
          "❌ El color debe tener formato hexadecimal como #6c04f3",
        );
      }

      const settings = await getSettings(interaction.guild.id);
      settings.embedColor = normalized;
      await settings.save();
      await actualizarMensaje(
        interaction.client,
        interaction.guild.id,
        interaction.user.id,
      );

      return await replyAndDelete(
        interaction,
        `✅ Color del embed actualizado: **${normalized}**`,
      );
    }
    // COMANDO /listar
    if (cmd === "listar") {
      const guild = interaction.guild;
      const member = interaction.member;

      // Comprobar si quien ejecuta el comando está en un canal de voz
      const voiceChannel = member.voice.channel;

      if (!voiceChannel) {
        return await replyAndDelete(
          interaction,
          "❌ Tenés que estar conectado a un canal de voz para listar los participantes.",
        );
      }

      // Obtener los usuarios conectados a ese canal
      const users = [...voiceChannel.members.values()].filter(
        (member) => !member.user.bot,
      );

      if (!users.length) {
        return await replyAndDelete(
          interaction,
          "❌ No hay usuarios en el canal de voz.",
        );
      }

      // Mezclar los usuarios aleatoriamente
      for (let i = users.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [users[i], users[j]] = [users[j], users[i]];
      }

      const list = users.map((member) => member.displayName).join("\n");

      return await interaction.editReply({
        content:
          "## Participantes para el sorteo.\n" +
          `\`\`\`\n${list}\n\`\`\`\n` +
          "-# No olvides de estar conectado al **Discord**.\n",
      });
    }
  } catch (error) {
    console.error("Error en InteractionCreate:", error);

    // Evitar que Discord muestre el error genérico si falla el procesamiento
    // de un modal: responder la interacción con un mensaje efímero útil.
    if (interaction.isModalSubmit() && !interaction.replied && !interaction.deferred) {
      await interaction
        .reply({
          content: "❌ No se pudo procesar el formulario. Revisá los datos e intentá nuevamente.",
          ephemeral: true,
        })
        .then(() => scheduleEphemeralReplyDeletion(interaction))
        .catch((replyError) =>
          console.error("No se pudo responder el error del formulario:", replyError),
        );
    }
  }
});

async function iniciarBot() {
  try {
    // No iniciar Discord ni sus tareas periódicas hasta confirmar MongoDB.
    await connectDB();
    await client.login(BOT_TOKEN);
  } catch (err) {
    console.error("Error al iniciar el bot:", err);
    process.exit(1);
  }
}

iniciarBot();
