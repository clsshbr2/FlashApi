/**
 * Preparo de áudio para envio: conversão para nota de voz e leitura da duração.
 */
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

import ffmpeg from "fluent-ffmpeg";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import logger from "./logger.js";

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

// Nome único: dois envios no mesmo milissegundo não podem usar o mesmo arquivo.
const arquivoTemporario = (extensao) =>
    path.join(os.tmpdir(), `audio-${Date.now()}-${Math.random().toString(36).slice(2)}.${extensao}`);

const apagar = (arquivo) => fs.unlink(arquivo, () => { });

/**
 * Converte para nota de voz no formato que o WhatsApp (principalmente o iPhone) espera:
 * só áudio (sem capa/vídeo), Opus mono 48 kHz, sem metadados.
 */
export async function converterParaOpus(buffer) {
    const entrada = arquivoTemporario("in");
    const saida = arquivoTemporario("ogg");

    try {
        await fs.promises.writeFile(entrada, buffer);
        await new Promise((resolve, reject) => {
            ffmpeg(entrada)
                .noVideo()
                .audioCodec("libopus")
                .audioChannels(1)
                .audioFrequency(48000)
                .audioBitrate("64k")
                .outputOptions(["-map_metadata", "-1", "-avoid_negative_ts", "make_zero"])
                .format("ogg")
                .on("end", resolve)
                .on("error", reject)
                .save(saida);
        });
        return await fs.promises.readFile(saida);
    } finally {
        apagar(entrada);
        apagar(saida);
    }
}

/**
 * Duração em segundos para o campo "seconds" (sem ele o WhatsApp mostra 00:00).
 * Usa o valor informado na requisição; senão lê do arquivo com o ffmpeg.
 * Retorna undefined se não conseguir calcular, para não bloquear o envio.
 */
export async function duracaoAudio(buffer, informada) {
    const segundos = Number(informada);
    if (Number.isFinite(segundos) && segundos > 0) return Math.max(1, Math.round(segundos));

    const arquivo = arquivoTemporario("audio");
    try {
        await fs.promises.writeFile(arquivo, buffer);
        // "ffmpeg -i" sem saída termina com erro, mas escreve a duração no stderr.
        const texto = await new Promise((resolve) => {
            execFile(ffmpegInstaller.path, ["-hide_banner", "-i", arquivo], { timeout: 15000 }, (_erro, _stdout, stderr) => resolve(String(stderr || "")));
        });
        const m = texto.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (!m) return undefined;
        const total = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        return total > 0 ? Math.max(1, Math.ceil(total)) : undefined;
    } catch (error) {
        logger.warn("Não foi possível calcular a duração do áudio: " + (error.message || error));
        return undefined;
    } finally {
        apagar(arquivo);
    }
}
