/**
 * Versão do WhatsApp Web anunciada na conexão.
 *
 * O WhatsApp recusa versões antigas com 405 "failure_client_too_old". Para não depender de
 * atualizar o .env à mão, usamos sempre a MAIS NOVA entre:
 *  - VERSION_ZAP do .env;
 *  - a versão padrão da zapo instalada;
 *  - a versão atual buscada em web.whatsapp.com (quando o WhatsApp recusa a conexão, ou ao iniciar).
 */
import { fetchLatestWaWebVersion, WA_VERSION } from "zapo-js";
import config from "../config/env.js";
import logger from "../utils/logger.js";

const INTERVALO_MINIMO_BUSCA_MS = 10 * 60 * 1000;

let versaoBuscada = null;
let ultimaBusca = 0;
let buscaEmAndamento = null;

/** Converte "[2, 3000, 123]" (ou "2.3000.123") em "2.3000.123"; undefined se inválida. */
export function normalizarVersao(valor) {
    try {
        const lista = Array.isArray(valor)
            ? valor
            : String(valor).trim().startsWith("[")
                ? JSON.parse(valor)
                : String(valor).split(".");
        const partes = lista.map(Number);
        if (partes.length >= 3 && partes.every((n) => Number.isSafeInteger(n) && n >= 0)) return partes.slice(0, 3).join(".");
    } catch {
        // versão inválida: ignora
    }
    return undefined;
}

/** Compara duas versões "a.b.c" (positivo se a > b). */
export function compararVersoes(a, b) {
    const pa = String(a || "0.0.0").split(".").map(Number);
    const pb = String(b || "0.0.0").split(".").map(Number);
    for (let i = 0; i < 3; i += 1) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
}

/** Versão a usar na próxima conexão: a mais nova entre .env, padrão da zapo e a buscada. */
export function versaoAtualWa() {
    const candidatas = [versaoBuscada, normalizarVersao(config.versao), normalizarVersao(WA_VERSION)].filter(Boolean);
    return candidatas.sort((a, b) => compararVersoes(b, a))[0];
}

/**
 * Busca a versão atual do WhatsApp Web (no máximo uma vez a cada 10 min; chamadas simultâneas
 * compartilham a mesma busca). Retorna a versão a usar; não lança erro.
 */
export async function atualizarVersaoWa({ forcar = false } = {}) {
    if (buscaEmAndamento) return buscaEmAndamento;
    if (!forcar && Date.now() - ultimaBusca < INTERVALO_MINIMO_BUSCA_MS) return versaoAtualWa();

    buscaEmAndamento = (async () => {
        ultimaBusca = Date.now();
        try {
            const { version } = await fetchLatestWaWebVersion({ timeoutMs: 15000 });
            const nova = normalizarVersao(version);
            if (nova && compararVersoes(nova, versaoBuscada) > 0) versaoBuscada = nova;
            logger.info(`Versão atual do WhatsApp Web: ${nova} (em uso: ${versaoAtualWa()})`);
        } catch (erro) {
            logger.warn(`Não foi possível buscar a versão atual do WhatsApp Web: ${erro?.message || erro}`);
        }
        return versaoAtualWa();
    })().finally(() => {
        buscaEmAndamento = null;
    });
    return buscaEmAndamento;
}
