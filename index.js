require("dotenv").config();
const {
  Client,
  GatewayIntentBits,
  Events,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionsBitField,
  EmbedBuilder,
} = require("discord.js");

const {
  Settings,
  EventModel,
  getSettings,
  ensureDisplayModeMigration,
  getNextEventId,
} = require("./src/db");

const {
  TIME_RE,
  DATE_RE,
  TIMEZONES_LIST,
  IANA_TO_COUNTRY_CODE,
  replyAndDelete,
  tzTimestampFromComponents,
  tzComponentsFromTimestamp,
  getFlagEmoji,
  normalizeString,
  getOffsetHours,
  formatTimeWithFlag,
  getWeekdayNumberFromText,
  getNextWeeklyTimestamp,
} = require("./src/helpers");

const { generarEmbedHorarios, generarEmbedProximo } = require("./src/embeds");

const BOT_TOKEN = process.env.DISCORD_TOKEN || process.env.TOKEN;
const GOOGLE_SHEETS_CSV_URL = process.env.GOOGLE_SHEETS_CSV_URL;

function normalizeText(value) {
  return String(value ?? "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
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
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
  ],
});

const guildsTimeouts = new Map();

client.once(Events.ClientReady, async () => {
  console.log(`Conectado como ${client.user.tag}`);
  ensureDisplayModeMigration();
  startAutoUpdate(client);
  startChatNotifications(client);
});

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
    const oldEvents = await EventModel.find({
      guildId,
      timestamp: { $lt: inicioDelDiaTz },
    });

    if (ev.repeat === "daily") {
      while (ev.timestamp < inicioDelDiaTz) {
        ev.timestamp += 24 * 60 * 60;
      }

      ev.avisosEnviados = [];
      await ev.save();
    } else if (ev.repeat === "weekly") {
      while (ev.timestamp < inicioDelDiaTz) {
        ev.timestamp += 7 * 24 * 60 * 60;
      }

      ev.avisosEnviados = [];
      await ev.save();
    }

    await EventModel.deleteMany({
      guildId,
      repeat: null,
      timestamp: { $lt: ahora - 2 * 60 * 60 },
    });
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

    if (existingMessage) {
      try {
        await existingMessage.edit({ embeds: [embed] });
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
      .filter((e) => e.timestamp <= ahora && e.timestamp + 2 * 60 * 60 > ahora)
      .map((e) => e.timestamp + 2 * 60 * 60);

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

// SISTEMA INTELIGENTE DE NOTIFICACIONES
let chatCheckerRunning = false;

// Agrupar eventos cuya hora de inicio no supere 5 minutos
// de diferencia respecto al primer evento del grupo.
function agruparEventosPorInicio(eventos) {
  const grupos = [];

  for (const evento of eventos) {
    let grupo = grupos[grupos.length - 1];

    if (!grupo || evento.timestamp - grupo[0].timestamp > 300) {
      grupo = [];
      grupos.push(grupo);
    }

    grupo.push(evento);
  }

  return grupos;
}

// Construir el Embed de cada etapa.
function crearEmbedNotificacion(etapa, eventos, settings) {
  const esInicio = etapa === "inicio";
  const esFinalizado = etapa === "finalizado";

  let titulo;

  if (esFinalizado) {
    titulo = "🏁 EVENTOS FINALIZADOS 🏁";
  } else if (esInicio) {
    titulo = "⚔️ EVENTOS EN CURSO ⚔️";
  } else {
    const minutos = Number(etapa.split(":")[1]);
    titulo = `⏰ EVENTOS EN ${minutos} MINUTOS`;
  }

  const listaEventos = eventos
    .map((evento) => {
      const hora = formatTimeWithFlag(
        evento.timestamp,
        settings.ianaZone,
        settings.timezone,
      );

      return `⚔️ **${evento.nombre}** — ${hora} (<t:${evento.timestamp}:R>)`;
    })
    .join("\n");

  return new EmbedBuilder()
    .setColor(
      esFinalizado
        ? "#808080"
        : esInicio
          ? "#2ECC71"
          : settings.embedColor || "#AA151B",
    )
    .setTitle(titulo)
    .setDescription(listaEventos);
}

// Detectar si un mensaje fue eliminado de Discord.
function esMensajeEliminado(error) {
  return (
    error?.code === 10008 ||
    error?.status === 404 ||
    /Unknown Message/i.test(String(error?.message || ""))
  );
}

// Buscar un mensaje directamente en Discord.
// Devuelve null si fue eliminado.
async function obtenerMensajeNotificacion(canal, messageId) {
  if (!messageId) return null;

  try {
    return await canal.messages.fetch({
      message: messageId,
      force: true,
    });
  } catch (error) {
    if (esMensajeEliminado(error)) {
      return null;
    }

    throw error;
  }
}

async function revisarNotificaciones(client) {
  if (chatCheckerRunning) return;

  chatCheckerRunning = true;

  try {
    const ahora = Math.floor(Date.now() / 1000);

    const configuraciones = await Settings.find({
      chatChannelId: { $nin: [null, ""] },
    });

    for (const settings of configuraciones) {
      const canal = await client.channels
        .fetch(settings.chatChannelId)
        .catch(() => null);

      if (!canal || !canal.isTextBased() || !canal.send) continue;

      const avisos = [
        ...new Set(
          (settings.chatAvisos || [])
            .map(Number)
            .filter((n) => Number.isInteger(n) && n > 0),
        ),
      ].sort((a, b) => b - a);

      const eventos = await EventModel.find({
        guildId: settings.guildId,
        timestamp: { $gte: ahora - 1800 },
      }).sort({ timestamp: 1 });

      const grupos = agruparEventosPorInicio(eventos);

      let estados = (settings.chatNotificationGroups || []).map((g) => ({
        ...g,
      }));

      let guardarEstados = false;

      const clavesActuales = new Set(
        grupos.map((grupo) => `${grupo[0]._id}:${grupo[0].timestamp}`),
      );

      // Eliminar mensajes de grupos que ya no existen,
      // excepto los que ya comenzaron y esperan finalizar.
      const estadosVigentes = [];

      for (const estado of estados) {
        const esInicio = estado.etapa === "inicio";

        const esAntiguo =
          estado.finalizado && ahora - (estado.finalizadoEn || ahora) > 86400;

        if ((!clavesActuales.has(estado.key) && !esInicio) || esAntiguo) {
          if (estado.messageId) {
            const canalAnterior = await client.channels
              .fetch(estado.channelId)
              .catch(() => null);

            if (canalAnterior?.messages) {
              const mensajeAnterior = await canalAnterior.messages
                .fetch(estado.messageId)
                .catch(() => null);

              if (mensajeAnterior) {
                await mensajeAnterior.delete().catch(() => {});
              }
            }
          }

          guardarEstados = true;
          continue;
        }

        estadosVigentes.push(estado);
      }

      estados = estadosVigentes;

      // FINALIZAR grupos cuyo último evento comenzó hace 30 minutos.
      for (const estado of estados) {
        if (
          estado.etapa !== "inicio" ||
          estado.finalizado ||
          ahora < estado.finalizarEn
        ) {
          continue;
        }

        const canalEstado = await client.channels
          .fetch(estado.channelId)
          .catch(() => null);

        if (!canalEstado?.messages || !canalEstado.send) {
          continue;
        }

        let mensaje;

        try {
          mensaje = await obtenerMensajeNotificacion(
            canalEstado,
            estado.messageId,
          );
        } catch (error) {
          console.error("Error buscando mensaje para finalizar:", error);
          continue;
        }

        const embed = crearEmbedNotificacion(
          "finalizado",
          estado.eventos,
          settings,
        );

        // Si existe, editarlo.
        if (mensaje) {
          try {
            await mensaje.edit({
              embeds: [embed],
            });
          } catch (error) {
            if (!esMensajeEliminado(error)) {
              console.error("Error editando evento finalizado:", error);
              continue;
            }

            mensaje = null;
          }
        }

        // Si fue eliminado, crear directamente el mensaje finalizado.
        if (!mensaje) {
          let mensajeNuevo;

          try {
            mensajeNuevo = await canalEstado.send({
              embeds: [embed],
            });
          } catch (error) {
            console.error("Error recuperando mensaje finalizado:", error);
            continue;
          }

          const idAnterior = estado.messageId;
          const finalizadoAnterior = estado.finalizado;
          const fechaAnterior = estado.finalizadoEn;

          estado.messageId = mensajeNuevo.id;
          estado.finalizado = true;
          estado.finalizadoEn = ahora;

          settings.chatNotificationGroups = estados;

          try {
            await settings.save();
          } catch (error) {
            estado.messageId = idAnterior;
            estado.finalizado = finalizadoAnterior;
            estado.finalizadoEn = fechaAnterior;

            await mensajeNuevo.delete().catch(() => {});
            throw error;
          }

          continue;
        }

        // Marcar finalizado solamente después de editar correctamente.
        estado.finalizado = true;
        estado.finalizadoEn = ahora;
        guardarEstados = true;
      }

      // PROCESAR CADA GRUPO INDEPENDIENTEMENTE.
      for (const grupo of grupos) {
        const primero = grupo[0];

        const key = `${primero._id}:${primero.timestamp}`;

        const estadoIndex = estados.findIndex((e) => e.key === key);

        const estadoAnterior = estadoIndex >= 0 ? estados[estadoIndex] : null;

        // Si el grupo ya comenzó, no hay más etapas.
        if (estadoAnterior?.etapa === "inicio") continue;

        const primerInicio = Math.min(...grupo.map((e) => e.timestamp));
        const ultimoInicio = Math.max(...grupo.map((e) => e.timestamp));

        // Crear las etapas en orden cronológico.
        const etapas = avisos.map((minutos) => ({
          id: `aviso:${minutos}`,
          listoEn: primerInicio - minutos * 60,
        }));

        etapas.push({
          id: "inicio",
          listoEn: primerInicio,
        });

        const indiceActual = estadoAnterior
          ? etapas.findIndex((e) => e.id === estadoAnterior.etapa)
          : -1;

        // Elegir la etapa más avanzada que ya corresponde.
        const etapasPendientes = etapas.filter(
          (e, i) => i > indiceActual && e.listoEn <= ahora,
        );

        if (!etapasPendientes.length) continue;

        const etapa = etapasPendientes[etapasPendientes.length - 1];

        const esInicio = etapa.id === "inicio";

        const eventosGrupo = grupo.map((evento) => ({
          nombre: evento.nombre,
          timestamp: evento.timestamp,
        }));

        const embed = crearEmbedNotificacion(etapa.id, eventosGrupo, settings);

        // Publicar primero el mensaje nuevo para no perder
        // el anterior si Discord rechaza el envío.
        const mensajeNuevo = await canal.send({
          content: "@everyone",
          embeds: [embed],
          allowedMentions: {
            parse: ["everyone"],
          },
        });

        const nuevoEstado = {
          key,
          etapa: etapa.id,
          messageId: mensajeNuevo.id,
          channelId: canal.id,
          eventos: eventosGrupo,
          finalizarEn: ultimoInicio + 1800,
          finalizado: false,
          finalizadoEn: null,
        };

        if (estadoIndex >= 0) {
          estados[estadoIndex] = nuevoEstado;
        } else {
          estados.push(nuevoEstado);
        }

        settings.chatNotificationGroups = estados;

        try {
          await settings.save();
        } catch (error) {
          await mensajeNuevo.delete().catch(() => {});
          throw error;
        }

        // Eliminar el mensaje anterior del mismo grupo.
        if (estadoAnterior?.messageId) {
          const canalAnterior = await client.channels
            .fetch(estadoAnterior.channelId)
            .catch(() => null);

          if (canalAnterior?.messages) {
            const mensajeAnterior = await canalAnterior.messages
              .fetch(estadoAnterior.messageId)
              .catch(() => null);

            if (mensajeAnterior) {
              await mensajeAnterior.delete().catch((error) => {
                console.error("Error eliminando aviso anterior:", error);
              });
            }
          }
        }

        console.log(
          `Notificación ${etapa.id} enviada: ${eventosGrupo.length} eventos en ${settings.guildId}`,
        );
      }

      // RECUPERAR AUTOMÁTICAMENTE MENSAJES ELIMINADOS.
      for (const estado of estados) {
        if (!estado.channelId) continue;

        const canalEstado = await client.channels
          .fetch(estado.channelId)
          .catch(() => null);

        if (!canalEstado?.messages || !canalEstado.send) {
          continue;
        }

        let mensaje;

        try {
          mensaje = await obtenerMensajeNotificacion(
            canalEstado,
            estado.messageId,
          );
        } catch (error) {
          console.error("Error verificando mensaje del grupo:", error);
          continue;
        }

        // Si todavía existe, no hacer nada.
        if (mensaje) continue;

        // Recuperar la etapa que realmente corresponde.
        const etapaRecuperacion = estado.finalizado
          ? "finalizado"
          : estado.etapa;

        if (!etapaRecuperacion) continue;

        const embed = crearEmbedNotificacion(
          etapaRecuperacion,
          estado.eventos || [],
          settings,
        );

        try {
          // IMPORTANTE:
          // No incluir @everyone al recuperar mensajes.
          const mensajeNuevo = await canalEstado.send({
            embeds: [embed],
          });

          const idAnterior = estado.messageId;
          estado.messageId = mensajeNuevo.id;

          settings.chatNotificationGroups = estados;

          try {
            await settings.save();
          } catch (error) {
            estado.messageId = idAnterior;

            await mensajeNuevo.delete().catch(() => {});
            throw error;
          }

          console.log(
            `Mensaje recuperado: grupo=${estado.key}, etapa=${etapaRecuperacion}`,
          );
        } catch (error) {
          console.error("Error recuperando notificación eliminada:", error);
        }
      }

      if (guardarEstados) {
        settings.chatNotificationGroups = estados;
        await settings.save();
      }
    }
  } catch (error) {
    console.error("Error en notificaciones inteligentes:", error);
  } finally {
    chatCheckerRunning = false;
  }
}

function startChatNotifications(client) {
  console.log("Sistema inteligente de notificaciones iniciado.");

  revisarNotificaciones(client);

  setInterval(() => {
    revisarNotificaciones(client);
  }, 15000);
}

async function tienePermiso(interaction) {
  const settings = await getSettings(interaction.guild.id);
  if (!settings.roleId) return true;
  return interaction.member.roles.cache.has(settings.roleId);
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isAutocomplete()) return;

    if (interaction.isButton()) {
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
        setTimeout(() => interaction.deleteReply().catch(() => {}), 10000);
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
        setTimeout(() => interaction.deleteReply().catch(() => {}), 10000);
        return;
      }

      return;
    }

    const cmd = interaction.commandName;

    if (interaction.isChatInputCommand()) {
      const isPublic = ["listar", "proximo"].includes(cmd);
      await interaction.deferReply({ ephemeral: !isPublic });
    }

    const adminOnly = [
      "permisos",
      "canal",
      "timezone",
      "resetear",
      "mostrar",
      "color",
      "chat",
    ];
    const roleProtected = [
      "agregar",
      "editar",
      "eliminar",
      "actualizar",
      "configuracion",
      "importar",
      "mensaje",
    ];

    if (adminOnly.includes(cmd)) {
      const isOwner = interaction.guild.ownerId === interaction.user.id;
      const isAdmin = interaction.member.permissions.has(
        PermissionsBitField.Flags.Administrator,
      );

      if (!isOwner && !isAdmin) {
        return await replyAndDelete(
          interaction,
          "❌ Solo OWNER o ADMIN pueden usar este comando.",
        );
      }
    }

    if (roleProtected.includes(cmd)) {
      if (!(await tienePermiso(interaction))) {
        return await replyAndDelete(
          interaction,
          "❌ No tenés permisos para usar este comando.",
        );
      }
    }

    if (cmd === "importar") {
      const settings = await getSettings(interaction.guild.id);
      if (!settings.channelId) {
        return await replyAndDelete(
          interaction,
          "❌ Primero define el canal de eventos con /canal antes de importar.",
        );
      }

      try {
        const rows = await leerEventosDesdeHoja();
        if (!rows.length) {
          return await replyAndDelete(
            interaction,
            "❌ No encontré eventos en la hoja pública o la URL no está disponible.",
          );
        }

        const offset = settings.timezone;
        const nowSec = Math.floor(Date.now() / 1000);
        const nowTz = tzComponentsFromTimestamp(nowSec, offset);

        await EventModel.deleteMany({ guildId: interaction.guild.id });

        for (const row of rows) {
          const nombre = String(row.evento || "").trim();
          const horario = String(row.horario || "").trim();
          const dia = String(row.dia || "").trim();
          const repetirRaw = String(row.repetir || "").trim();
          const repetir = ["si", "yes", "true", "1", "s", "y"].includes(
            normalizeText(repetirRaw),
          );

          if (!nombre || !horario || !TIME_RE.test(horario)) continue;

          const [h, m] = horario.split(":").map(Number);
          const dayMap = {
            domingo: 0,
            lunes: 1,
            martes: 2,
            miercoles: 3,
            miércoles: 3,
            jueves: 4,
            viernes: 5,
            sabado: 6,
            sábado: 6,
          };

          let timestamp;
          let repeatType = null;

          if (dia) {
            const targetWeekday = dayMap[normalizeText(dia)];
            if (targetWeekday === undefined) continue;

            timestamp = getNextWeeklyTimestamp(
              targetWeekday,
              h,
              m,
              nowSec,
              offset,
            );
            if (repetir) repeatType = "weekly";
          } else {
            timestamp = tzTimestampFromComponents(
              nowTz.year,
              nowTz.month,
              nowTz.day,
              h,
              m,
              offset,
            );

            if (timestamp < nowSec && repetir) timestamp += 24 * 60 * 60;
            if (repetir) repeatType = "daily";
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
        }

        await actualizarMensaje(
          interaction.client,
          interaction.guild.id,
          interaction.user.id,
        );
        return await replyAndDelete(
          interaction,
          "✅ Eventos importados desde la hoja y cargados en MongoDB.",
        );
      } catch (error) {
        console.error("Error importando eventos desde la hoja:", error);
        return await replyAndDelete(
          interaction,
          "❌ No pude importar la hoja. Revisá la URL o el formato de las columnas.",
        );
      }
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

      const avisos = [
        interaction.options.getInteger("aviso1"),
        interaction.options.getInteger("aviso2"),
        interaction.options.getInteger("aviso3"),
      ].filter((minutos) => minutos !== null);

      const settings = await getSettings(interaction.guild.id);

      // Sin canal, desactivar notificaciones.
      if (!canal) {
        settings.chatChannelId = null;
        settings.chatAvisos = [];

        await settings.save();

        return await replyAndDelete(
          interaction,
          "🔕 Notificaciones automáticas desactivadas.",
        );
      }

      if (!canal.isTextBased() || !canal.send) {
        return await replyAndDelete(
          interaction,
          "❌ Debés seleccionar un canal de texto.",
        );
      }

      if (new Set(avisos).size !== avisos.length) {
        return await replyAndDelete(
          interaction,
          "❌ No podés repetir los minutos de los avisos.",
        );
      }

      // Ordenar avisos de mayor a menor.
      avisos.sort((a, b) => b - a);

      settings.chatChannelId = canal.id;
      settings.chatAvisos = avisos;

      await settings.save();

      const descripcion = avisos.length
        ? avisos
            .map((minutos, i) => `Aviso ${i + 1}: ${minutos} minutos`)
            .join("\n")
        : "Notificación al comenzar el evento.";

      return await replyAndDelete(
        interaction,
        `✅ Notificaciones configuradas.\n\n` +
          `📢 Canal: <#${canal.id}>\n` +
          `${descripcion}\n` +
          `📦 Agrupación: 5 minutos.`,
      );
    }

    if (cmd === "resetear") {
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
      await interaction.editReply({
        embeds: [embed],
        components: [row],
        ephemeral: true,
      });
      return setTimeout(() => interaction.deleteReply().catch(() => {}), 10000);
    }

    if (cmd === "agregar") {
      const nombre = interaction.options.getString("nombre");
      const horario = interaction.options.getString("horario");
      const fechaTexto = interaction.options.getString("fecha");
      const diaInput = interaction.options.getString("dia");
      const repetir = interaction.options.getBoolean("repetir");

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

        timestamp = getNextWeeklyTimestamp(targetWeekday, h, m, nowSec, offset);
      } else {
        timestamp = tzTimestampFromComponents(year, month, day, h, m, offset);
        // Without an explicit date or weekday, /agregar means the next
        // occurrence of this time. If today's time has passed, use tomorrow.
        if (timestamp <= nowSec) timestamp += 24 * 60 * 60;
      }

      let repeatType = null;
      if (repetir) {
        repeatType = diaInput ? "weekly" : "daily";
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

      return await replyAndDelete(
        interaction,
        `✅ Evento #${id} **AGREGADO**: **${nombre.toUpperCase()}**`,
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
            name: "📢 Canal de Notificaciones",
            value: settings.chatChannelId
              ? `<#${settings.chatChannelId}>`
              : "Desactivado",
            inline: true,
          },
          {
            name: "⏰ Avisos Previos",
            value: settings.chatAvisos?.length
              ? settings.chatAvisos
                  .map((minutos, i) => `Aviso ${i + 1}: ${minutos} minutos`)
                  .join("\n")
              : "Al comenzar el evento",
            inline: true,
          },
        )
        .setFooter({ text: "Datos guardados en MongoDB" });

      await interaction.editReply({ embeds: [embed], ephemeral: true });
      return setTimeout(() => interaction.deleteReply().catch(() => {}), 10000);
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
  }
});

client.login(BOT_TOKEN).catch((err) => {
  console.error("Error al iniciar el bot:", err);
  process.exit(1);
});
