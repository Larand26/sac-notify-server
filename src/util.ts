import type { Socket } from "socket.io";

/** "Opera 139", "Chrome 157"... a partir do user-agent */
export function navegador(ua: string | undefined): string {
  if (!ua) return "desconhecido";
  const regras: [RegExp, string][] = [
    [/OPR\/(\d+)/, "Opera"],
    [/Edg\/(\d+)/, "Edge"],
    [/Chrome\/(\d+)/, "Chrome"],
    [/Firefox\/(\d+)/, "Firefox"],
  ];
  for (const [re, nome] of regras) {
    const m = ua.match(re);
    if (m) return `${nome} ${m[1]}`;
  }
  return ua.slice(0, 40);
}

/** 3725000 -> "1h 2min" ; 513000 -> "8min 33s" */
export function duracao(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const min = Math.floor((s % 3600) / 60);
  const seg = s % 60;
  if (h) return `${h}h ${min}min`;
  if (min) return seg ? `${min}min ${seg}s` : `${min}min`;
  return `${seg}s`;
}

/** Nome curto e estável da extensão para os logs: "Opera 139 #a1b2c3" */
export function rotulo(socket: Socket): string {
  const id = socket.data.clientId as string | undefined;
  return `${socket.data.navegador}${id ? ` #${id.slice(0, 6)}` : " (versão antiga)"}`;
}

export function tagPedido(dados: { incrementId?: string; orderId?: string }): string {
  return `#${dados.incrementId ?? dados.orderId ?? "?"}`;
}

const MOTIVOS: Record<string, string> = {
  "transport close": "conexão fechada (navegador fechado, worker suspenso ou rede)",
  "ping timeout": "parou de responder (navegador/PC suspenso ou rede caiu)",
  "transport error": "erro de rede",
  "client namespace disconnect": "extensão encerrou a conexão",
  "server namespace disconnect": "servidor encerrou a conexão",
  "server shutting down": "servidor reiniciando",
  "parse error": "mensagem inválida do cliente",
};

export function motivoLegivel(reason: string): string {
  return MOTIVOS[reason] ?? reason;
}
