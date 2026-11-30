import { Router } from "express";
import type { Request, Response } from "express";
import type { Server } from "socket.io";
import { logger } from "./logger";
import { agendarPedido, NOTIFY_DELAY_MS } from "./entrega";
import { resumoFila, type OrderData } from "./fila";
import { duracao, tagPedido } from "./util";
import { comLog, correlacaoPedido, LogExecution } from "./logsPainel";

const routes = Router();

routes.get("/", (req: Request, res: Response) => {
  return res.json({ message: "Welcome to the API!" });
});

// Extensões conectadas, pedidos na fila e confirmações recentes
routes.get("/status", (req: Request, res: Response) => {
  const io = req.app.get("io") as Server;
  const agora = Date.now();
  const sockets = [...io.of("/").sockets.values()];
  return res.json({
    conectados: sockets.length,
    clientes: sockets.map((s) => ({
      socketId: s.id,
      clientId: (s.data.clientId as string | undefined)?.slice(0, 6) ?? null,
      versao: s.data.versao ?? null,
      navegador: s.data.navegador,
      conectadoDesde: new Date(s.data.connectedAt).toISOString(),
      ultimoSinalHaSeg: Math.round((agora - s.data.ultimoSinalEm) / 1000),
    })),
    atrasoNotificacaoSeg: Math.round(NOTIFY_DELAY_MS / 1000),
    ...resumoFila(),
  });
});

routes.post("/magento/webhook", (req: Request, res: Response) => {
  const orderData = (req.body ?? {}) as Partial<OrderData>;
  const tag = tagPedido(orderData);
  const log = new LogExecution("sac-notify-webhook-pedido", {
    correlationId: correlacaoPedido(orderData),
    twoPhase: false,
    metadata: {
      incrementId: orderData.incrementId,
      orderId: orderData.orderId,
      statusMagento: orderData.status,
      atrasoSeg: Math.round(NOTIFY_DELAY_MS / 1000),
    },
  });

  const faltando = (["orderId", "incrementId", "customerName"] as const).filter(
    (k) => orderData[k] === undefined || orderData[k] === null || orderData[k] === "",
  );
  if (faltando.length) {
    logger.error("Webhook", `Pedido ${tag} chegou com campos ausentes: ${faltando.join(", ")}`, {
      pedido: orderData.incrementId,
      contentType: req.headers["content-type"],
      corpo: orderData,
    });
    log.set({ camposAusentes: faltando });
    log.event("magento.webhook.validar", {
      level: "warn",
      status: "campos_ausentes",
      metadata: { camposAusentes: faltando },
    });
  }

  let resultado: ReturnType<typeof agendarPedido>;
  try {
    resultado = comLog(log, () => agendarPedido(orderData));
  } catch (err) {
    void log.fail(err, `Falha ao agendar pedido ${tag}`);
    throw err;
  }
  const { pedido, situacao } = resultado;
  const atraso = duracao(NOTIFY_DELAY_MS);
  const enviarEm = new Date(pedido.liberarEm).toISOString();

  log.set({ situacao, enviarEm });
  log.event("fila.pedido.agendar", {
    level: situacao === "ja_enviado" ? "warn" : "info",
    status: situacao,
    metadata: { enviarEm },
  });
  void log.finish({
    // Reenvio de pedido já notificado é esperado: não é alerta de execução
    status: faltando.length ? "warning" : "success",
    message:
      situacao === "ja_enviado"
        ? `Pedido ${tag} recebido de novo, mas já foi notificado — ignorado`
        : faltando.length
          ? `Pedido ${tag} recebido com ${faltando.length} campo(s) ausente(s): ${faltando.join(", ")}`
          : situacao === "reagendado"
            ? `Pedido ${tag} recebido de novo — espera reiniciada (${atraso})`
            : `Pedido ${tag} recebido — notifica em ${atraso}`,
  });

  if (situacao === "ja_enviado") {
    logger.warn("Webhook", `Pedido ${tag} recebido de novo, mas já foi notificado — ignorado`, {
      pedido: orderData.incrementId,
    });
  } else {
    logger.info(
      "Webhook",
      situacao === "reagendado"
        ? `Pedido ${tag} recebido de novo enquanto aguardava — espera reiniciada (${atraso})`
        : `Pedido ${tag} recebido — notifica em ${atraso}`,
      {
        pedido: orderData.incrementId,
        orderId: orderData.orderId,
        cliente: orderData.customerName,
        status: orderData.status,
        enviarEm: new Date(pedido.liberarEm).toISOString(),
      },
    );
  }

  return res.status(200).json({
    success: true,
    message:
      situacao === "ja_enviado"
        ? "Pedido já notificado anteriormente."
        : `Notificação agendada para daqui a ${atraso}.`,
    enviarEm: new Date(pedido.liberarEm).toISOString(),
  });
});

export default routes;
