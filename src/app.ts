import express from "express";
import type { Request, Response, NextFunction } from "express";
import cors from "cors";
import routes from "./routes";
import helmet from "helmet";
import { logger } from "./logger";
import { logOnce } from "./logsPainel";

const app = express();
app.use(helmet());

// Log de todas as requisições HTTP (método, rota, status e tempo)
app.use((req: Request, res: Response, next: NextFunction) => {
  const inicio = Date.now();
  res.on("finish", () => {
    const fn =
      res.statusCode >= 500
        ? logger.error
        : res.statusCode >= 400
          ? logger.warn
          : logger.info;
    const ms = Date.now() - inicio;
    fn(
      "HTTP",
      `${req.method} ${req.originalUrl} → ${res.statusCode} (${ms}ms)`,
      {
        metodo: req.method,
        rota: req.originalUrl,
        status: res.statusCode,
        ms,
      },
    );
  });
  next();
});

app.use(express.json());
app.use(
  cors({
    origin: true,
    methods: ["GET", "POST", "PUT", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);
app.use(routes);

// Erros (ex.: JSON inválido no corpo do webhook)
app.use(
  (
    err: Error & { status?: number },
    req: Request,
    res: Response,
    _next: NextFunction,
  ) => {
    logger.error(
      "HTTP",
      `Erro em ${req.method} ${req.originalUrl}: ${err.message}`,
      err,
    );
    // Corpo inválido nunca chega à rota: registra aqui para o webhook não falhar em silêncio
    // A mensagem/stack do body-parser pode conter trechos do corpo (dados do cliente): só tipo e status
    if (req.path === "/magento/webhook" && err.status && err.status < 500) {
      const tipo = String((err as { type?: unknown }).type ?? err.name);
      void logOnce("sac-notify-webhook-pedido", {
        status: "error",
        message: `Webhook rejeitado (${err.status}): ${tipo}`,
        metadata: { rota: req.path, httpStatus: err.status, tipoErro: tipo },
      });
    }
    res
      .status(err.status ?? 500)
      .json({ success: false, message: err.message });
  },
);

export default app;
