/**
 * Status (stories). O WhatsApp exige dizer quem pode ver: "contacts" é a lista de números.
 */
import express from "express";
import authenticateApiKey from "../middleware/auth.js";
import { rotaSessao } from "./rotaSessao.js";
import { converterParaOpus, duracaoAudio } from "../utils/audio.js";
import { resolverMidia } from "../whatsapp/utils.js";

const router = express.Router();

const MSG_CONTATOS = 'Informe "contacts": lista de números que vão ver o status';
const MAXIMO_MARCADOS = 5; // limite do WhatsApp
const contatosValidos = (contacts) => Array.isArray(contacts) && contacts.length > 0 && contacts.every((c) => typeof c === "string" && c.trim());

/** "#RRGGBB" -> número ARGB usado pelo WhatsApp; undefined se inválida. */
const paraArgb = (cor) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(cor));
  return m ? (0xff000000 | parseInt(m[1], 16)) >>> 0 : undefined;
};

/** Status de áudio é nota de voz: mesma conversão e duração do envio no chat. */
async function montarAudio({ audio, seconds }) {
  const buffer = await converterParaOpus(await resolverMidia(audio));
  return { audio: buffer, ptt: true, mimetype: "audio/ogg; codecs=opus", seconds: await duracaoAudio(buffer, seconds) };
}

function publicar(campo, montar) {
  return rotaSessao(async ({ req, sock, erroValidacao }) => {
    const corpo = req.body || {};
    if (!corpo[campo]) return erroValidacao(`Informe "${campo}"`);
    const { contacts, mentions } = corpo;
    if (mentions !== undefined && !contatosValidos(mentions)) return erroValidacao('"mentions" deve ser uma lista de números ou grupos (@g.us)');
    if (mentions?.length > MAXIMO_MARCADOS) return erroValidacao(`Marque no máximo ${MAXIMO_MARCADOS} pessoas ou grupos`);
    // Com "mentions", os marcados já veem o status; "contacts" passa a ser opcional.
    if (!contatosValidos(contacts) && (contacts !== undefined || !mentions)) return erroValidacao(MSG_CONTATOS);
    const extras = { statusJidList: contacts, statusMentions: mentions };
    if (corpo.backgroundColor !== undefined) {
      extras.backgroundArgb = paraArgb(corpo.backgroundColor);
      if (extras.backgroundArgb === undefined) return erroValidacao('"backgroundColor" deve ser no formato "#RRGGBB"');
    }
    if (corpo.font !== undefined) extras.font = Number(corpo.font);

    const enviada = await sock.sendMessage("status@broadcast", await montar(corpo), extras);
    return { messageId: enviada.key.id, message: "Status publicado", mentionErrors: enviada.mentionErrors };
  }, "Erro ao publicar o status");
}

router.post("/send-text", authenticateApiKey, publicar("text", ({ text }) => ({ text })));
router.post("/send-image", authenticateApiKey, publicar("image", ({ image, caption }) => ({ image, caption })));
router.post("/send-video", authenticateApiKey, publicar("video", ({ video, caption }) => ({ video, caption })));
router.post("/send-audio", authenticateApiKey, publicar("audio", montarAudio));

router.delete("/delete", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { messageId, contacts } = req.body || {};
  if (!messageId) return erroValidacao('Informe o "messageId" do status');
  if (!contatosValidos(contacts)) return erroValidacao(MSG_CONTATOS);
  await sock.statusDelete(String(messageId), contacts);
  return { message: "Status apagado" };
}, "Erro ao apagar o status"));

// Silencia (ou volta a mostrar) os status de um contato
router.post("/mute", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, mute } = req.body || {};
  if (!jid || typeof mute !== "boolean") return erroValidacao('Informe "jid" e "mute" (true ou false)');
  await sock.statusMute(jid, mute);
  return { message: mute ? "Status do contato silenciados" : "Status do contato reativados" };
}, "Erro ao silenciar status"));

export default router;
