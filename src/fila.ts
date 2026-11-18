import fs from "node:fs";
import path from "node:path";
import { logger } from "./logger";
import { tagPedido } from "./util";

export type OrderData = {
  orderId: string;
  incrementId: string;
  customerName: string;
  customerEmail: string;
  [campo: string]: unknown;
};

export type Confirmacao = { em: number; ok: boolean; erro?: string };

export type Pedido = {
  chave: string;
  dados: Partial<OrderData>;
  recebidoEm: number;
  /** Momento em que o atraso termina e o pedido pode ser notificado */
  liberarEm: number;
  liberado: boolean;
  /** clientId da extensão -> confirmação de recebimento */
  confirmacoes: Record<string, Confirmacao>;
};

type Cliente = {
  primeiraConexao: number;
  ultimaConexao: number;
  versao?: string;
  navegador?: string;
};

// Pedidos ficam guardados por 72h (cobre fim de semana) para serem
// entregues a extensões que estavam desconectadas quando foram liberados.
const RETENCAO_MS = Number(process.env.FILA_RETENCAO_MS ?? 72 * 3600 * 1000);
const CLIENTE_EXPIRA_MS = 30 * 24 * 3600 * 1000;

// Na Railway, use um volume (RAILWAY_VOLUME_MOUNT_PATH) para a fila sobreviver a deploys.
const VOLUME = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const NA_RAILWAY = Boolean(process.env.RAILWAY_ENVIRONMENT_NAME ?? process.env.RAILWAY_ENVIRONMENT);
const DATA_DIR = process.env.DATA_DIR ?? VOLUME ?? path.resolve("data");
const ARQUIVO = path.join(DATA_DIR, "fila.json");

export const filaPersistente = !NA_RAILWAY || Boolean(VOLUME ?? process.env.DATA_DIR);

const pedidos = new Map<string, Pedido>();
const clientes = new Map<string, Cliente>();

export function carregarFila() {
  try {
    if (fs.existsSync(ARQUIVO)) {
      const bruto = JSON.parse(fs.readFileSync(ARQUIVO, "utf8")) as {
        pedidos?: Pedido[];
        clientes?: Record<string, Cliente>;
      };
      for (const p of bruto.pedidos ?? []) pedidos.set(p.chave, p);
      for (const [id, c] of Object.entries(bruto.clientes ?? {})) clientes.set(id, c);
      logger.info("Fila", `Fila carregada: ${pedidos.size} pedido(s), ${clientes.size} extensão(ões) conhecida(s)`, {
        arquivo: ARQUIVO,
      });
    } else {
      logger.info("Fila", "Nenhuma fila salva — começando vazia", { arquivo: ARQUIVO });
    }
  } catch (err) {
    logger.error("Fila", "Falha ao ler a fila salva — começando vazia", err);
  }
  if (!filaPersistente) {
    logger.warn(
      "Fila",
      "Sem volume na Railway: a fila é perdida a cada deploy/reinício. Adicione um volume ao serviço.",
    );
  }
  limparAntigos();
}

function salvar() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${ARQUIVO}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ pedidos: [...pedidos.values()], clientes: Object.fromEntries(clientes) }),
    );
    fs.renameSync(tmp, ARQUIVO);
  } catch (err) {
    logger.error("Fila", "Falha ao salvar a fila em disco", err);
  }
}

export function limparAntigos() {
  const agora = Date.now();
  let mudou = false;
  for (const [chave, p] of pedidos) {
    if (p.liberado && agora - p.recebidoEm > RETENCAO_MS) {
      pedidos.delete(chave);
      mudou = true;
    }
  }
  for (const [id, c] of clientes) {
    if (agora - c.ultimaConexao > CLIENTE_EXPIRA_MS) {
      clientes.delete(id);
      mudou = true;
    }
  }
  if (mudou) salvar();
}

export type ResultadoAdicao = {
  pedido: Pedido;
  situacao: "novo" | "reagendado" | "ja_enviado";
};

export function adicionarPedido(dados: Partial<OrderData>, liberarEm: number): ResultadoAdicao {
  const chave = String(dados.orderId ?? dados.incrementId ?? `sem-id-${Date.now()}`);
  const anterior = pedidos.get(chave);

  // Magento reenviou um pedido que já foi notificado: não notifica de novo
  if (anterior?.liberado) return { pedido: anterior, situacao: "ja_enviado" };

  const pedido: Pedido = {
    chave,
    dados,
    recebidoEm: anterior?.recebidoEm ?? Date.now(),
    liberarEm,
    liberado: false,
    confirmacoes: {},
  };
  pedidos.set(chave, pedido);
  salvar();
  return { pedido, situacao: anterior ? "reagendado" : "novo" };
}

export function marcarLiberado(chave: string): Pedido | undefined {
  const p = pedidos.get(chave);
  if (!p) return undefined;
  p.liberado = true;
  salvar();
  return p;
}

export function registrarConfirmacao(chave: string, clientId: string, ok: boolean, erro?: string) {
  const p = pedidos.get(chave);
  if (!p) return;
  p.confirmacoes[clientId] = { em: Date.now(), ok, ...(erro ? { erro } : {}) };
  salvar();
}

export function registrarCliente(clientId: string, info: { versao?: string; navegador?: string }) {
  const agora = Date.now();
  const existente = clientes.get(clientId);
  clientes.set(clientId, {
    primeiraConexao: existente?.primeiraConexao ?? agora,
    ultimaConexao: agora,
    versao: info.versao,
    navegador: info.navegador,
  });
  salvar();
  return { novo: !existente };
}

/**
 * Pedidos já liberados que esta extensão ainda não confirmou. Extensões recém-instaladas
 * só recebem pedidos liberados depois da primeira conexão (evita uma enxurrada de antigos).
 */
export function pedidosPendentesPara(clientId: string): Pedido[] {
  const cliente = clientes.get(clientId);
  if (!cliente) return [];
  return [...pedidos.values()]
    .filter((p) => p.liberado && !p.confirmacoes[clientId] && p.liberarEm >= cliente.primeiraConexao)
    .sort((a, b) => a.liberarEm - b.liberarEm);
}

export function pedidosAguardando(): Pedido[] {
  return [...pedidos.values()].filter((p) => !p.liberado);
}

export function resumoFila() {
  const todos = [...pedidos.values()];
  return {
    filaPersistente,
    pedidosAguardando: todos
      .filter((p) => !p.liberado)
      .map((p) => ({ pedido: tagPedido(p.dados), enviarEm: new Date(p.liberarEm).toISOString() })),
    pedidosSemConfirmacao: todos
      .filter((p) => p.liberado && !Object.values(p.confirmacoes).some((c) => c.ok))
      .map((p) => ({ pedido: tagPedido(p.dados), liberadoEm: new Date(p.liberarEm).toISOString() })),
    pedidosRecentes: todos
      .filter((p) => p.liberado)
      .sort((a, b) => b.liberarEm - a.liberarEm)
      .slice(0, 20)
      .map((p) => ({
        pedido: tagPedido(p.dados),
        liberadoEm: new Date(p.liberarEm).toISOString(),
        confirmacoes: Object.fromEntries(
          Object.entries(p.confirmacoes).map(([id, c]) => [
            id.slice(0, 6),
            { ...c, em: new Date(c.em).toISOString() },
          ]),
        ),
      })),
    extensoesConhecidas: [...clientes.entries()].map(([id, c]) => ({
      id: id.slice(0, 6),
      navegador: c.navegador,
      versao: c.versao,
      ultimaConexao: new Date(c.ultimaConexao).toISOString(),
    })),
  };
}
