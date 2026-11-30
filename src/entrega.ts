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
import { correlacaoPedido, LogExecution } from "./logsPainel";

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
  const log = new LogExecution("sac-notify-entrega-pedido", {
    correlationId: correlacaoPedido(p.dados),
    twoPhase: conectados.length > 0,
    metadata: {
      incrementId: p.dados.incrementId,
      orderId: p.dados.orderId,
      extensoesConectadas: conectados.length,
    },
  });

  if (conectados.length === 0) {
    logger.warn(
      "Entrega",
      `Pedido ${tag} pronto, mas nenhuma extensão está conectada — fica na fila até uma conectar`,
      { pedido: p.dados.incrementId },
    );
    void log.finish({
      status: "warning",
      message: `Pedido ${tag} pronto, mas 0 extensões conectadas — aguardando na fila`,
    });
    return;
  }

  logger.info("Entrega", `Enviando pedido ${tag} para ${conectados.length} extensão(ões)`, {
    pedido: p.dados.incrementId,
    extensoes: conectados.map(rotulo).join(", "),
  });
  void Promise.all(conectados.map((s) => enviar(s, p))).then((resultados) =>
    registrarEntrega(log, tag, resultados),
  );
}

type StatusEnvio = "ok" | "duplicado" | "sem_resposta" | "falhou" | "sem_confirmacao" | "em_voo";
type ResultadoEnvio = {
  status: StatusEnvio;
  durationMs: number;
  pedido: string;
  extensao: Record<string, unknown>;
  erro?: string;
  permissao?: string;
};

const NIVEL_ENVIO: Record<StatusEnvio, "info" | "warn" | "error"> = {
  ok: "info",
  duplicado: "info",
  sem_confirmacao: "info",
  em_voo: "info",
  sem_resposta: "warn",
  falhou: "error",
};

function eventoEnvio(log: LogExecution, r: ResultadoEnvio, comPedido: boolean) {
  log.event("extensao.notificacao.exibir", {
    level: NIVEL_ENVIO[r.status],
    status: r.status,
    durationMs: r.durationMs,
    metadata: {
      ...(comPedido ? { pedido: r.pedido } : {}),
      ...r.extensao,
      erro: r.erro,
      permissao: r.permissao,
    },
  });
}

function contar(resultados: ResultadoEnvio[]) {
  const n = (s: StatusEnvio) => resultados.filter((r) => r.status === s).length;
  return {
    exibidas: n("ok"),
    duplicadas: n("duplicado"),
    semResposta: n("sem_resposta"),
    falhas: n("falhou"),
    versaoAntiga: n("sem_confirmacao"),
  };
}

/** Resultado da entrega de um pedido liberado a todas as extensões conectadas */
function registrarEntrega(log: LogExecution, tag: string, resultados: ResultadoEnvio[]) {
  const validos = resultados.filter((r) => r.status !== "em_voo");
  for (const r of validos) eventoEnvio(log, r, false);
  const c = contar(validos);
  log.set(c);

  const exibidas = c.exibidas + c.duplicadas;
  const comConfirmacao = validos.length - c.versaoAntiga;
  const problemas = [
    c.semResposta ? `${c.semResposta} sem resposta em ${ACK_TIMEOUT_MS / 1000}s` : "",
    c.falhas ? `${c.falhas} falha(s)` : "",
  ]
    .filter(Boolean)
    .join(", ");

  if (comConfirmacao === 0) {
    void log.finish({
      status: "success",
      message: `Pedido ${tag} enviado a ${c.versaoAntiga} extensão(ões) de versão antiga (sem confirmação)`,
    });
  } else if (exibidas === comConfirmacao) {
    void log.finish({ status: "success", message: `Pedido ${tag} exibido em ${exibidas} de ${comConfirmacao} extensões` });
  } else if (exibidas > 0) {
    void log.finish({
      status: "warning",
      message: `Pedido ${tag} exibido em ${exibidas} de ${comConfirmacao} extensões (${problemas})`,
    });
  } else {
    void log.finish({
      status: "error",
      message: `Pedido ${tag} não exibido em nenhuma das ${comConfirmacao} extensões (${problemas})`,
    });
  }
}

/** Envia o pedido à extensão e resolve com o resultado da confirmação (nunca rejeita) */
function enviar(socket: Socket, p: Pedido): Promise<ResultadoEnvio> {
  const tag = tagPedido(p.dados);
  const clientId = socket.data.clientId as string | undefined;
  const inicio = Date.now();
  const resultado = (status: StatusEnvio, extra: Partial<ResultadoEnvio> = {}): ResultadoEnvio => ({
    status,
    durationMs: Date.now() - inicio,
    pedido: tag,
    extensao: {
      extensao: clientId?.slice(0, 6) ?? "versao-antiga",
      navegador: socket.data.navegador,
      versao: socket.data.versao,
    },
    ...extra,
  });

  // Extensão antiga (sem clientId) não confirma recebimento
  if (!clientId) {
    socket.emit("new_order", p.dados);
    return Promise.resolve(resultado("sem_confirmacao"));
  }

  const emVoo = socket.data.emVoo as Set<string>;
  if (emVoo.has(p.chave)) return Promise.resolve(resultado("em_voo"));
  emVoo.add(p.chave);

  return new Promise((resolve) => {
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
          resolve(resultado("sem_resposta"));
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
          resolve(resultado(resp?.duplicado ? "duplicado" : "ok"));
        } else {
          logger.error("Entrega", `Pedido ${tag}: ${nome} recebeu mas NÃO conseguiu exibir a notificação`, {
            pedido: p.dados.incrementId,
            extensao: nome,
            erro: resp?.erro,
            permissaoNotificacao: resp?.permissao,
          });
          resolve(resultado("falhou", { erro: resp?.erro, permissao: resp?.permissao }));
        }
      });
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

  const idCurto = clientId.slice(0, 6);
  const log = new LogExecution("sac-notify-reenvio-pedidos", {
    metadata: {
      motivo,
      extensao: idCurto,
      navegador: socket.data.navegador,
      versao: socket.data.versao,
      pedidos: lista.map((p) => tagPedido(p.dados)),
    },
  });
  void Promise.all(lista.map((p) => enviar(socket, p))).then((resultados) => {
    // Sem evento por pedido confirmado: só os que continuam com problema
    for (const r of resultados) if (r.status === "sem_resposta" || r.status === "falhou") eventoEnvio(log, r, true);
    const c = contar(resultados);
    const confirmados = c.exibidas + c.duplicadas;
    const pendentes = c.semResposta;
    log.set({ confirmados, pendentes, falhas: c.falhas });
    void log.finish({
      status: pendentes || c.falhas ? "warning" : "success",
      message: `Reenvio para ${idCurto} (${motivo}): ${confirmados} de ${lista.length} pedidos confirmados`,
    });
  });
}
