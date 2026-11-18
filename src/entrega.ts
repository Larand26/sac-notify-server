import type { Server, Socket } from "socket.io";
import { logger } from "./logger";
import {
  adicionarPedido,
  limparAntigos,
  marcarLiberado,
  pedidosAguardando,
  pedidosPendentesPara,
  registrarConfirmacao,
  type OrderData,
  type Pedido,
} from "./fila";
import { rotulo, tagPedido } from "./util";

// Atraso antes de notificar o SAC, para dar tempo da integração com o ERP.
export const NOTIFY_DELAY_MS = Number(process.env.NOTIFY_DELAY_MS ?? 5 * 60 * 1000);
const ACK_TIMEOUT_MS = 30_000;
const REENVIO_INTERVALO_MS = 60_000;

type RespostaExtensao = { ok?: boolean; erro?: string; duplicado?: boolean; permissao?: string };

const timers = new Map<string, NodeJS.Timeout>();
let io: Server;

function sockets(): Socket[] {
  return [...io.of("/").sockets.values()];
}

/** Restaura os timers da fila salva e inicia o reenvio periódico do que não foi confirmado */
export function iniciarEntrega(servidor: Server) {
  io = servidor;
  for (const p of pedidosAguardando()) agendarTimer(p);
  setInterval(() => {
    for (const s of sockets()) entregarPendentes(s, "reenvio");
    limparAntigos();
  }, REENVIO_INTERVALO_MS).unref();
}

function agendarTimer(p: Pedido) {
  clearTimeout(timers.get(p.chave));
  const espera = Math.max(0, p.liberarEm - Date.now());
  timers.set(
    p.chave,
    setTimeout(() => {
      timers.delete(p.chave);
      liberar(p.chave);
    }, espera),
  );
}

export function agendarPedido(dados: Partial<OrderData>) {
  const resultado = adicionarPedido(dados, Date.now() + NOTIFY_DELAY_MS);
  if (resultado.situacao !== "ja_enviado") agendarTimer(resultado.pedido);
  return resultado;
}

function liberar(chave: string) {
  const p = marcarLiberado(chave);
  if (!p) return;
  const tag = tagPedido(p.dados);
  const conectados = sockets();

  if (conectados.length === 0) {
    logger.warn(
      "Entrega",
      `Pedido ${tag} pronto, mas nenhuma extensão está conectada — fica na fila até uma conectar`,
      { pedido: p.dados.incrementId },
    );
    return;
  }

  logger.info("Entrega", `Enviando pedido ${tag} para ${conectados.length} extensão(ões)`, {
    pedido: p.dados.incrementId,
    extensoes: conectados.map(rotulo).join(", "),
  });
  for (const s of conectados) enviar(s, p);
}

function enviar(socket: Socket, p: Pedido) {
  const tag = tagPedido(p.dados);
  const clientId = socket.data.clientId as string | undefined;

  // Extensão antiga (sem clientId) não confirma recebimento
  if (!clientId) {
    socket.emit("new_order", p.dados);
    return;
  }

  const emVoo = socket.data.emVoo as Set<string>;
  if (emVoo.has(p.chave)) return;
  emVoo.add(p.chave);

  socket
    .timeout(ACK_TIMEOUT_MS)
    .emit("new_order", p.dados, (err: Error | null, resp?: RespostaExtensao) => {
      emVoo.delete(p.chave);
      const nome = rotulo(socket);
      if (err) {
        logger.warn(
          "Entrega",
          `Pedido ${tag}: ${nome} não confirmou em ${ACK_TIMEOUT_MS / 1000}s — será reenviado`,
          { pedido: p.dados.incrementId, extensao: nome },
        );
        return;
      }
      const ok = resp?.ok !== false;
      registrarConfirmacao(p.chave, clientId, ok, resp?.erro);
      if (ok) {
        logger.info(
          "Entrega",
          `Pedido ${tag} exibido por ${nome}${resp?.duplicado ? " (já tinha sido exibido)" : ""}`,
          { pedido: p.dados.incrementId, extensao: nome },
        );
      } else {
        logger.error("Entrega", `Pedido ${tag}: ${nome} recebeu mas NÃO conseguiu exibir a notificação`, {
          pedido: p.dados.incrementId,
          extensao: nome,
          erro: resp?.erro,
          permissaoNotificacao: resp?.permissao,
        });
      }
    });
}

/** Envia para a extensão os pedidos liberados que ela ainda não confirmou */
export function entregarPendentes(socket: Socket, motivo: "conexao" | "reenvio") {
  const clientId = socket.data.clientId as string | undefined;
  if (!clientId) return;
  const emVoo = socket.data.emVoo as Set<string>;
  const lista = pedidosPendentesPara(clientId).filter((p) => !emVoo.has(p.chave));
  if (!lista.length) return;

  const nome = rotulo(socket);
  logger.info(
    "Entrega",
    motivo === "conexao"
      ? `${nome} perdeu ${lista.length} pedido(s) enquanto estava desconectada — entregando agora`
      : `Reenviando ${lista.length} pedido(s) não confirmado(s) para ${nome}`,
    { extensao: nome, pedidos: lista.map((p) => tagPedido(p.dados)).join(", ") },
  );
  for (const p of lista) enviar(socket, p);
}
