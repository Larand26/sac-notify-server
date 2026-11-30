/**
 * Envio de logs ao Painel de Logs de Automações (API de ingestão).
 *
 * - Um registro por execução (webhook, entrega de pedido, reenvio); os pontos
 *   instrumentados viram `details.events`.
 * - Só envia com LOGS_ENABLED=true e LOGS_API_URL/LOGS_INGEST_KEY definidos.
 * - Nunca lança erro, nunca bloqueia além do timeout: falhas vão só para o logger local.
 *
 * Uso:
 *   const log = new LogExecution("sac-notify-entrega-pedido", { correlationId });
 *   comLog(log, () => { ... currentLog()?.error("fila.salvar", err) ... });
 *   void log.finish({ message: "Pedido #000015011 exibido em 3 de 3 extensões" });
 */
import axios, { type AxiosInstance } from "axios";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { logger } from "./logger";

export type LogLevel = "info" | "warn" | "error";
export type FinalStatus = "success" | "warning" | "error";
type Metadata = Record<string, unknown>;

export interface SerializedError {
  name: string;
  message: string;
  code?: string | number;
  httpStatus?: number;
  method?: string;
  url?: string;
  responseBody?: string;
  stack?: string;
}

export interface LogEvent {
  timestamp: string;
  level: LogLevel;
  event: string;
  status?: string;
  durationMs?: number;
  metadata?: Metadata;
  error?: SerializedError;
}

interface EventInput {
  level?: LogLevel;
  status?: string;
  durationMs?: number;
  metadata?: Metadata;
  error?: unknown;
}

// ---------------------------------------------------------------- config

const TRUE_VALUES = new Set(["true", "1", "yes", "sim", "on"]);
const MAX_DETAILS_BYTES = 60 * 1024; // abaixo do DETAILS_MAX_KB (64) da API
const MAX_EVENTS = 200;
const MAX_STRING = 1000;
const MAX_ARRAY = 50;

interface LogsConfig {
  enabled: boolean;
  baseURL: string;
  key: string;
  environment: "production" | "development";
  service: string;
  timeoutMs: number;
}

let cachedConfig: LogsConfig | null = null;
function getConfig(): LogsConfig {
  if (cachedConfig) return cachedConfig;
  const env = process.env;
  cachedConfig = {
    // LOGS_ENABLED: liga/desliga. Ausente ou qualquer valor fora da lista = desligado.
    enabled: TRUE_VALUES.has((env.LOGS_ENABLED ?? "").trim().toLowerCase()),
    baseURL: (env.LOGS_API_URL ?? "").replace(/\/+$/, ""),
    key: env.LOGS_INGEST_KEY ?? "",
    environment: env.LOGS_ENVIRONMENT === "development" ? "development" : "production",
    service: env.LOGS_SERVICE_NAME || env.npm_package_name || "sac-notify-server",
    timeoutMs: Number(env.LOGS_TIMEOUT_MS) > 0 ? Number(env.LOGS_TIMEOUT_MS) : 3000,
  };
  return cachedConfig;
}

// ---------------------------------------------------------------- sanitização

const SENSITIVE_KEY =
  /pass(word|wd)?|senha|token|secret|authori[sz]ation|api[-_]?key|cookie|credential|private[-_]?key|session|cpf|cnpj|cartao|card[-_]?number|cvv|email|customerName/i;

const truncate = (s: string, max = MAX_STRING): string => (s.length > max ? `${s.slice(0, max)}…` : s);
const stripQuery = (url?: string): string | undefined => url?.split("?")[0];

export function sanitize(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return truncate(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return serializeError(value);
  if (Buffer.isBuffer(value)) return `[buffer ${value.length} bytes]`;
  if (typeof value !== "object") return String(value);
  if (depth >= 6) return "[profundidade máxima]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map((v) => sanitize(v, depth + 1, seen));
    if (value.length > MAX_ARRAY) items.push(`… +${value.length - MAX_ARRAY} itens`);
    return items;
  }
  const out: Metadata = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue; // campos vazios não vão no payload
    out[k] = SENSITIVE_KEY.test(k) ? "***" : sanitize(v, depth + 1, seen);
  }
  return out;
}

export function serializeError(err: unknown): SerializedError {
  if (axios.isAxiosError(err)) {
    const body = err.response?.data;
    return {
      name: "AxiosError",
      message: truncate(err.message),
      code: err.code,
      httpStatus: err.response?.status,
      method: err.config?.method?.toUpperCase(),
      url: stripQuery(`${err.config?.baseURL ?? ""}${err.config?.url ?? ""}`), // nunca headers/config inteiro
      responseBody: body === undefined ? undefined : truncate(JSON.stringify(sanitize(body)) ?? "", 500),
      stack: err.stack?.slice(0, 4000),
    };
  }
  if (err instanceof Error) {
    const e = err as Error & { code?: unknown; status?: unknown };
    return {
      name: err.name,
      message: truncate(err.message),
      code: typeof e.code === "string" || typeof e.code === "number" ? e.code : undefined,
      httpStatus: typeof e.status === "number" ? e.status : undefined,
      stack: err.stack?.slice(0, 4000),
    };
  }
  return { name: "NonError", message: truncate(String(err)) };
}

// ---------------------------------------------------------------- envio (Axios)

let client: AxiosInstance | null = null;
function getClient(cfg: LogsConfig): AxiosInstance {
  // Instância dedicada ao painel: nunca reutilizar a de outra API
  client ??= axios.create({
    baseURL: cfg.baseURL,
    timeout: cfg.timeoutMs,
    headers: { "Content-Type": "application/json", "X-Ingest-Key": cfg.key },
  });
  return client;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Nunca rejeita. Retorna `data` da API ou null (desligado/falha). */
async function send(
  method: "post" | "patch",
  url: string,
  body: Metadata,
): Promise<{ id_log: number; status: string } | null> {
  try {
    const cfg = getConfig();
    if (!cfg.enabled || !cfg.baseURL || !cfg.key) return null; // LOGS_ENABLED desligado = no-op
    for (let tentativa = 1; tentativa <= 2; tentativa++) {
      try {
        const res = await getClient(cfg).request({ method, url, data: body });
        return res.data?.data ?? null;
      } catch (err) {
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        const retentavel = status === undefined || status === 429 || status >= 500;
        if (retentavel && tentativa === 1) {
          await sleep(1000);
          continue;
        }
        // 409 = log já finalizado. Nunca logar o erro inteiro (contém o header com a chave).
        if (status !== 409) {
          const motivo = axios.isAxiosError(err) ? (err.response?.data?.error?.code ?? err.code) : String(err);
          logger.warn("LogsPainel", `${method.toUpperCase()} ${url} falhou: ${status ?? ""} ${motivo ?? ""}`.trim());
        }
        return null;
      }
    }
  } catch (err) {
    logger.warn("LogsPainel", `Erro interno ao enviar log: ${(err as Error)?.message}`);
  }
  return null;
}

// ---------------------------------------------------------------- execução

const storage = new AsyncLocalStorage<LogExecution>();

/** Execução corrente (dentro de `withLog`/`comLog`), para instrumentar funções internas sem mudar assinaturas. */
export const currentLog = (): LogExecution | undefined => storage.getStore();

/** Executa `fn` com `log` como execução corrente (para `currentLog()` em funções internas). */
export function comLog<T>(log: LogExecution, fn: () => T): T {
  return storage.run(log, fn);
}

export class LogExecution {
  readonly correlationId: string;
  private readonly startedAt = new Date();
  private readonly t0 = performance.now();
  private readonly metadata: Metadata = {};
  private readonly events: LogEvent[] = [];
  private droppedEvents = 0;
  private alerts = 0;
  private finished = false;
  private readonly startPromise: Promise<number | null>;

  constructor(
    readonly jobName: string,
    opts: { correlationId?: string; metadata?: Metadata; twoPhase?: boolean } = {},
  ) {
    this.correlationId = opts.correlationId ?? randomUUID();
    if (opts.metadata) this.set(opts.metadata);
    // POST "running" em segundo plano: não atrasa o fluxo principal.
    this.startPromise =
      opts.twoPhase === false
        ? Promise.resolve(null)
        : send("post", "/ingest/logs", {
            job_name: jobName,
            environment: getConfig().environment,
            status: "running",
            started_at: this.startedAt.toISOString(),
            details: this.buildDetails(),
          }).then((r) => r?.id_log ?? null);
  }

  /** Mescla atributos da execução (contadores, parâmetros, escopo). */
  set(metadata: Metadata): this {
    Object.assign(this.metadata, metadata);
    return this;
  }

  /** Registra um ponto/evento relevante (integração, transição de estado, falha tratada). */
  event(event: string, input: EventInput = {}): this {
    try {
      const level = input.level ?? (input.error ? "error" : "info");
      if (level !== "info") this.alerts++;
      if (this.events.length >= MAX_EVENTS) {
        this.droppedEvents++;
        return this;
      }
      this.events.push({
        timestamp: new Date().toISOString(),
        level,
        event,
        status: input.status,
        durationMs: input.durationMs,
        metadata: input.metadata,
        error: input.error === undefined ? undefined : serializeError(input.error),
      });
    } catch {
      /* logging nunca quebra o fluxo */
    }
    return this;
  }

  /** Atalho para blocos catch: registra a falha tratada (a execução termina como warning). */
  error(event: string, err: unknown, metadata?: Metadata): this {
    return this.event(event, { level: "error", status: "failed", error: err, metadata });
  }

  /** Mede uma chamada (integração/etapa), registra sucesso ou falha e repassa resultado/erro intactos. */
  async track<T>(event: string, fn: () => Promise<T>, metadata?: Metadata): Promise<T> {
    const t = performance.now();
    try {
      const result = await fn();
      this.event(event, { status: "ok", durationMs: Math.round(performance.now() - t), metadata });
      return result;
    } catch (err) {
      this.event(event, {
        level: "error",
        status: "failed",
        durationMs: Math.round(performance.now() - t),
        metadata,
        error: err,
      });
      throw err;
    }
  }

  /**
   * Finaliza a execução. Status: o informado; senão "warning" se houve eventos warn/error; senão "success".
   * Idempotente e nunca rejeita. Em handlers HTTP/callbacks: `void log.finish(...)`.
   */
  async finish(opts: { status?: FinalStatus; message?: string; metadata?: Metadata } = {}): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    try {
      if (opts.metadata) this.set(opts.metadata);
      const status: FinalStatus = opts.status ?? (this.alerts > 0 ? "warning" : "success");
      const message =
        opts.message ?? (status === "success" ? "Concluído" : `Concluído com ${this.alerts} alerta(s)`);
      await this.sendFinal(status, truncate(message, 500));
    } catch (err) {
      logger.warn("LogsPainel", `finish falhou: ${(err as Error)?.message}`);
    }
  }

  /** Finaliza como "error" (a execução não cumpriu o objetivo). Não relança: quem chama decide. */
  async fail(err: unknown, message?: string): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    try {
      const e = serializeError(err);
      await this.sendFinal("error", truncate(message ?? `${e.name}: ${e.message}`, 500), e);
    } catch (inner) {
      logger.warn("LogsPainel", `fail falhou: ${(inner as Error)?.message}`);
    }
  }

  private async sendFinal(status: FinalStatus, message: string, error?: SerializedError): Promise<void> {
    const body = {
      status,
      finished_at: new Date().toISOString(),
      message,
      details: this.buildDetails(error),
    };
    const idLog = await this.startPromise;
    if (idLog) {
      await send("patch", `/ingest/logs/${idLog}`, body);
    } else {
      // Fase única, ou o POST inicial falhou: registra a execução completa para ela não sumir do painel.
      await send("post", "/ingest/logs", {
        job_name: this.jobName,
        environment: getConfig().environment,
        started_at: this.startedAt.toISOString(),
        ...body,
      });
    }
  }

  /** Schema base padronizado dentro de `details`. */
  private buildDetails(error?: SerializedError): Metadata {
    const base: Metadata = {
      schemaVersion: 1,
      service: getConfig().service,
      correlationId: this.correlationId,
      durationMs: Math.round(performance.now() - this.t0),
      metadata: this.metadata,
      events: this.events,
      ...(this.droppedEvents ? { droppedEvents: this.droppedEvents } : {}),
      ...(error ? { error } : {}),
    };
    return fitSize(sanitize(base) as Metadata);
  }
}

/** Garante que `details` caiba no limite da API, cortando eventos e depois o resto. */
function fitSize(details: Metadata): Metadata {
  const size = (d: Metadata) => Buffer.byteLength(JSON.stringify(d), "utf8");
  if (size(details) <= MAX_DETAILS_BYTES) return details;

  const events = (details.events as unknown[]) ?? [];
  const trimmed: Metadata = {
    ...details,
    events: [...events.slice(0, 10), ...events.slice(-10)],
    droppedEvents: Number(details.droppedEvents ?? 0) + Math.max(0, events.length - 20),
  };
  if (size(trimmed) <= MAX_DETAILS_BYTES) return trimmed;

  const text = JSON.stringify(trimmed);
  return {
    schemaVersion: details.schemaVersion,
    service: details.service,
    correlationId: details.correlationId,
    durationMs: details.durationMs,
    error: details.error,
    truncated: true,
    originalBytes: Buffer.byteLength(text, "utf8"),
    preview: text.slice(0, 8000),
  };
}

// ---------------------------------------------------------------- atalhos

/** Registro único (sem "running"): eventos curtos, ex. início do servidor ou erro fatal. */
export function logOnce(
  jobName: string,
  opts: { status: FinalStatus; message?: string; metadata?: Metadata; error?: unknown; correlationId?: string },
): Promise<void> {
  const log = new LogExecution(jobName, {
    twoPhase: false,
    correlationId: opts.correlationId,
    metadata: opts.metadata,
  });
  return opts.error !== undefined ? log.fail(opts.error, opts.message) : log.finish(opts);
}

/** Correlaciona webhook, entrega e reenvios de um mesmo pedido no painel. */
export function correlacaoPedido(dados: { orderId?: unknown; incrementId?: unknown }): string {
  return `pedido-${String(dados.orderId ?? dados.incrementId ?? "sem-id")}`;
}
