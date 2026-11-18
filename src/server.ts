import app from "./app";
import http from "http";
import { Server } from "socket.io";
import { logger } from "./logger";
import { carregarFila, filaPersistente, pedidosAguardando, registrarCliente } from "./fila";
import { entregarPendentes, iniciarEntrega } from "./entrega";
import { duracao, motivoLegivel, navegador, rotulo } from "./util";

// Railway envia SIGTERM ao reiniciar/fazer deploy
for (const sinal of ["SIGTERM", "SIGINT"] as const) {
  process.on(sinal, () => {
    const aguardando = pedidosAguardando().length;
    if (aguardando && !filaPersistente) {
      logger.error(
        "Servidor",
        `Encerrando (${sinal}) com ${aguardando} pedido(s) aguardando — sem volume, eles serão PERDIDOS`,
      );
    } else {
      logger.info(
        "Servidor",
        `Encerrando (${sinal})${aguardando ? ` — ${aguardando} pedido(s) aguardando serão retomados ao reiniciar` : ""}`,
      );
    }
    process.exit(0);
  });
}

process.on("unhandledRejection", (reason) => {
  logger.error("Processo", "Promise rejeitada sem tratamento", reason);
});
process.on("uncaughtException", (err) => {
  logger.error("Processo", "Exceção não tratada — encerrando processo", err);
  process.exit(1);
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

server.listen(3000, () => {
  logger.info("Servidor", "Servidor rodando na porta 3000");
});
