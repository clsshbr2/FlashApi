/**
 * Etiquetas do WhatsApp Business.
 */
import express from "express";
import authenticateApiKey from "../middleware/auth.js";
import { rotaSessao } from "./rotaSessao.js";

const router = express.Router();

const MAIOR_COR = 19;
const corValida = (cor) => Number.isInteger(cor) && cor >= 0 && cor <= MAIOR_COR;
const MSG_COR = `"color" deve ser um número de 0 a ${MAIOR_COR}`;

router.get("/list", authenticateApiKey, rotaSessao(async ({ sock }) => {
  const labels = await sock.labelList();
  return { total: labels.length, labels };
}, "Erro ao listar as etiquetas"));

router.post("/create", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { name, color = 0 } = req.body || {};
  if (!name) return erroValidacao('Informe o "name" da etiqueta');
  if (!corValida(color)) return erroValidacao(MSG_COR);
  return { label: await sock.labelCreate(String(name), color) };
}, "Erro ao criar a etiqueta"));

router.put("/update", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { id, name, color } = req.body || {};
  if (!id) return erroValidacao('Informe o "id" da etiqueta');
  if (color !== undefined && !corValida(color)) return erroValidacao(MSG_COR);
  const label = await sock.labelUpdate(String(id), { name, color });
  if (!label) return erroValidacao('Etiqueta desconhecida pela API: envie também o "name"');
  return { label };
}, "Erro ao alterar a etiqueta"));

router.delete("/delete", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { id } = req.body || {};
  if (!id) return erroValidacao('Informe o "id" da etiqueta');
  await sock.labelDelete(String(id));
  return { message: "Etiqueta apagada" };
}, "Erro ao apagar a etiqueta"));

const marcar = (marcada) => rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { id, jid } = req.body || {};
  if (!id || !jid) return erroValidacao('Informe o "id" da etiqueta e o "jid" da conversa');
  await sock.labelChat(String(id), jid, marcada);
  return { message: marcada ? "Etiqueta colocada na conversa" : "Etiqueta tirada da conversa" };
}, "Erro ao etiquetar a conversa");

router.post("/add-chat", authenticateApiKey, marcar(true));
router.post("/remove-chat", authenticateApiKey, marcar(false));

export default router;
