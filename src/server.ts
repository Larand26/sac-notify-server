import "dotenv/config";
import app from "./app";
import http from "http";
import { Server } from "socket.io";
import { logger } from "./logger";
import { carregarFila, estadoInicialFila, pedidosAguardando, registrarCliente } from "./fila";
import { logOnce } from "./logsPainel";
import { entregarPendentes, iniciarEntrega, NOTIFY_DELAY_MS } from "./entrega";
import { duracao, motivoLegivel, navegador, rotulo } from "./util";

const PORTA = Number(process.env.PORT ?? 3004);

// O Docker envia SIGTERM ao parar/reiniciar o container (docker stop / compose down)
for (const sinal of ["SIGTERM", "SIGINT"] as const) {
  process.on(sinal, () => {
    const aguardando = pedidosAguardando().length;
    logger.info(
      "Servidor",
      `Encerrando (${sinal})${aguardando ? ` — ${aguardando} pedido(s) aguardando serão retomados ao reiniciar` : ""}`,
    );
    process.exit(0);
  });
}

process.on("unhandledRejection", (reason) => {
  logger.error("Processo", "Promise rejeitada sem tratamento", reason);
  void logOnce("sac-notify-servidor", {
    status: "error",
    error: reason,
    message: `Promise rejeitada sem tratamento: ${(reason as Error)?.message ?? reason}`,
    metadata: { tipo: "unhandledRejection", porta: PORTA },
  });
});
process.on("uncaughtException", (err) => {
  logger.error("Processo", "Exceção não tratada — encerrando processo", err);
  // Espera o envio ao painel (no máximo 3s) antes de encerrar
  const envio = logOnce("sac-notify-servidor", {
    status: "error",
    error: err,
    message: `Exceção não tratada — encerrando processo: ${err.name}: ${err.message}`,
    metadata: { tipo: "uncaughtException", porta: PORTA },
  });
  void Promise.race([envio, new Promise((r) => setTimeout(r, 3000))]).finally(() => process.exit(1));
});

carregarFila();

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
  // Valores padrão do Socket.io: tolera travadas curtas do navegador/worker em segundo plano.
  // Uma conexão morta leva até ~45s para ser detectada, mas a fila reenvia o que for perdido.
  pingInterval: 25000,
  pingTimeout: 20000,
});

app.set("io", io);
iniciarEntrega(io);

io.engine.on("connection_error", (err: { code: number; message: string; context?: unknown }) => {
  logger.error("Conexão", `Erro ao aceitar conexão (code=${err.code}): ${err.message}`, {
    contexto: err.context,
  });
});

// Controla períodos em que NENHUMA extensão está conectada
let semClientesDesde: number | null = Date.now();

function totalConectados() {
  return io.of("/").sockets.size;
}

io.on("connection", (socket) => {
  const connectedAt = Date.now();
  const auth = (socket.handshake.auth ?? {}) as { clientId?: unknown; versao?: unknown };
  const clientId =
    typeof auth.clientId === "string" && auth.clientId.length <= 64 ? auth.clientId : undefined;
  const versao = typeof auth.versao === "string" ? auth.versao.slice(0, 20) : undefined;
  const ip =
    (socket.handshake.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ??
    socket.handshake.address;

  socket.data.ip = ip;
  socket.data.navegador = navegador(socket.handshake.headers["user-agent"]);
  socket.data.clientId = clientId;
  socket.data.versao = versao;
  socket.data.connectedAt = connectedAt;
  socket.data.ultimoSinalEm = connectedAt;
  socket.data.emVoo = new Set<string>();

  // "pong" responde ao ping do servidor; "keepalive" é enviado pela extensão a cada 20s
  socket.conn.on("packet", (packet: { type: string }) => {
    if (packet.type === "pong") socket.data.ultimoSinalEm = Date.now();
  });
  socket.on("keepalive", () => {
    socket.data.ultimoSinalEm = Date.now();
  });

  const nome = rotulo(socket);
  const novo = clientId ? registrarCliente(clientId, { versao, navegador: socket.data.navegador }).novo : false;

  logger.info("Conexão", `${nome} conectou${novo ? " (primeira vez)" : ""}`, {
    extensao: nome,
    versao: versao ?? "antiga, sem fila",
    ip,
    socket: socket.id,
    conectadas: totalConectados(),
  });

  if (semClientesDesde !== null) {
    logger.info("Conexão", `Primeira extensão conectada após ${duracao(connectedAt - semClientesDesde)} sem nenhuma`);
    semClientesDesde = null;
  }

  entregarPendentes(socket, "conexao");

  socket.on("disconnect", (reason) => {
    const restantes = totalConectados();
    logger.warn("Conexão", `${nome} desconectou: ${motivoLegivel(reason)}`, {
      extensao: nome,
      motivo: reason,
      ficouConectada: duracao(Date.now() - connectedAt),
      ultimoSinalHa: duracao(Date.now() - socket.data.ultimoSinalEm),
      conectadas: restantes,
    });
    if (restantes === 0) {
      semClientesDesde = Date.now();
      logger.warn("Conexão", "Nenhuma extensão conectada — novos pedidos ficam na fila até alguma reconectar");
    }
  });

  socket.on("error", (err) => {
    logger.error("Conexão", `Erro no socket de ${nome}`, err);
  });
});

server.listen(PORTA, () => {
  logger.info("Servidor", `Servidor rodando na porta ${PORTA}`);
  const fila = estadoInicialFila();
  void logOnce("sac-notify-servidor", {
    status: fila.falhaAoCarregar ? "warning" : "success",
    message: fila.falhaAoCarregar
      ? `Servidor iniciado na porta ${PORTA}, mas a fila salva não pôde ser lida — começou vazia`
      : `Servidor iniciado na porta ${PORTA} — ${fila.pedidosNaFila} pedido(s) na fila, ${fila.pedidosAguardando} aguardando`,
    metadata: {
      porta: PORTA,
      ...fila,
      atrasoSeg: Math.round(NOTIFY_DELAY_MS / 1000),
      versaoNode: process.version,
    },
  });
});
