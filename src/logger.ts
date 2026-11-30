import chalk from "chalk";

type Level = "info" | "warn" | "error";

// Por padrão os logs saem em texto (colorido quando há terminal).
// LOG_FORMAT=json gera JSON de uma linha ("level", "message" + atributos),
// útil para coletores de log (Loki, Graylog etc.).
const JSON_LOGS = process.env.LOG_FORMAT === "json";

function normalizar(data: unknown): Record<string, unknown> {
  if (data === undefined || data === null) return {};
  if (data instanceof Error) return { erro: data.message, stack: data.stack };
  if (Array.isArray(data)) return { itens: data };
  if (typeof data === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      out[k] = v instanceof Error ? { erro: v.message, stack: v.stack } : v;
    }
    return out;
  }
  return { dados: data };
}

function linhaJson(level: Level, scope: string, msg: string, attrs: Record<string, unknown>) {
  const registro = { ...attrs, escopo: scope, level, message: `[${scope}] ${msg}` };
  try {
    return JSON.stringify(registro);
  } catch {
    return JSON.stringify({ escopo: scope, level, message: `[${scope}] ${msg}`, dados: String(attrs) });
  }
}

const COR: Record<Level, (s: string) => string> = {
  info: chalk.cyan,
  warn: chalk.yellow,
  error: chalk.red.bold,
};

function linhaTexto(level: Level, scope: string, msg: string, attrs: Record<string, unknown>) {
  const hora = new Date().toISOString().slice(11, 19);
  const extras = Object.entries(attrs)
    .filter(([k]) => k !== "stack")
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
  let linha = `${chalk.gray(hora)} ${COR[level](level.toUpperCase().padEnd(5))} ${chalk.magenta(`[${scope}]`)} ${msg}`;
  if (extras) linha += ` ${chalk.gray(extras)}`;
  if (typeof attrs.stack === "string") linha += `\n${chalk.gray(attrs.stack)}`;
  return linha;
}

function write(level: Level, scope: string, msg: string, data?: unknown) {
  const attrs = normalizar(data);
  if (JSON_LOGS) {
    // Tudo em stdout: o nível vem do campo "level", não do stream
    console.log(linhaJson(level, scope, msg, attrs));
    return;
  }
  const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  fn(linhaTexto(level, scope, msg, attrs));
}

export const logger = {
  info: (scope: string, msg: string, data?: unknown) => write("info", scope, msg, data),
  warn: (scope: string, msg: string, data?: unknown) => write("warn", scope, msg, data),
  error: (scope: string, msg: string, data?: unknown) => write("error", scope, msg, data),
};
