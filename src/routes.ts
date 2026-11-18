import { Router } from "express";
import type { Request, Response } from "express";
import type { Server } from "socket.io";
import { logger } from "./logger";
import { agendarPedido, NOTIFY_DELAY_MS } from "./entrega";
import { resumoFila, type OrderData } from "./fila";
import { duracao, tagPedido } from "./util";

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

  const faltando = (["orderId", "incrementId", "customerName"] as const).filter(
    (k) => orderData[k] === undefined || orderData[k] === null || orderData[k] === "",
  );
  if (faltando.length) {
    logger.error("Webhook", `Pedido ${tag} chegou com campos ausentes: ${faltando.join(", ")}`, {
      pedido: orderData.incrementId,
      contentType: req.headers["content-type"],
      corpo: orderData,
    });
  }

  const { pedido, situacao } = agendarPedido(orderData);
  const atraso = duracao(NOTIFY_DELAY_MS);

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
