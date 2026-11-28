// ===========================================================================
// Interruptor GENERAL de la IA (lógica pura, sin red): "apagar a Valentina".
//
// Antes el botón general solo hacía un UPDATE masivo de conversations.mode
// sobre las filas que existían en ese momento. No había ningún estado
// persistido de "la IA está apagada", así que una conversación NUEVA (alguien
// que escribe por primera vez) nacía con el default de la columna (AI) y
// Valentina le contestaba aunque el equipo hubiera apagado todo (incidente del
// 27/11: apagado a las 15:10, 7 conversaciones nuevas contestadas hasta las
// 20:59).
//
// Ahora el estado vive en agent_settings.auto_send.agent_global_mode ("AI" |
// "HUMAN"), una fila por tenant (la misma del flag de alta automática; se
// mergea sin pisar el resto de las keys). Regla:
//   - global "HUMAN"  → la IA calla en TODAS las conversaciones de WhatsApp,
//                       sin importar conversations.mode (apagado duro).
//   - global "AI" o sin valor → manda conversations.mode como siempre.
//
// Separado de agent-global-mode-server.ts (que toca la base) para testearlo
// sin Supabase: scripts/test-agent-global-mode.ts.
// ===========================================================================

export type AgentMode = "AI" | "HUMAN";

/** Keys dentro del jsonb agent_settings.auto_send. */
export const AGENT_GLOBAL_MODE_KEY = "agent_global_mode";
export const AGENT_GLOBAL_MODE_UPDATED_AT_KEY = "agent_global_mode_updated_at";

function asObject(json: unknown): Record<string, unknown> | null {
  return json && typeof json === "object" && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : null;
}

/** El modo global guardado en auto_send, o null si no hay (o no es válido). */
export function globalModeFromAutoSend(autoSend: unknown): AgentMode | null {
  const v = asObject(autoSend)?.[AGENT_GLOBAL_MODE_KEY];
  return v === "AI" || v === "HUMAN" ? v : null;
}

/**
 * auto_send nuevo con el modo global seteado, conservando el resto de las keys
 * (la fila es compartida con otros settings: nunca pisarlas).
 */
export function mergeGlobalMode(autoSend: unknown, mode: AgentMode, updatedAt: string): Record<string, unknown> {
  return {
    ...(asObject(autoSend) ?? {}),
    [AGENT_GLOBAL_MODE_KEY]: mode,
    [AGENT_GLOBAL_MODE_UPDATED_AT_KEY]: updatedAt,
  };
}

/**
 * Modo efectivo de una conversación de WhatsApp. El apagado general gana sobre
 * el modo de la fila. `globalMode` null = sin dato (no hay valor guardado).
 * Las conversaciones del panel de prueba (source != whatsapp) no se afectan:
 * el interruptor general es para los contactos reales.
 */
export function effectiveMode(opts: {
  conversationMode: string | null | undefined;
  source: string | null | undefined;
  globalMode: AgentMode | null;
}): AgentMode {
  if (opts.source === "whatsapp" && opts.globalMode === "HUMAN") return "HUMAN";
  return opts.conversationMode === "HUMAN" ? "HUMAN" : "AI";
}

/**
 * Modo con el que se crea una conversación nueva de WhatsApp: HUMAN si la IA
 * está apagada en general; si no, undefined (que mande el default de la
 * columna). `readFailed` = no se pudo leer el estado: falla cerrado (HUMAN),
 * porque una conversación nacida en HUMAN el equipo la ve y la enciende, y una
 * nacida en AI con la IA apagada le contesta a una alumna sin que nadie quiera.
 */
export function modeForNewConversation(read: GlobalModeRead): AgentMode | undefined {
  if (read.readFailed) return "HUMAN";
  return read.mode === "HUMAN" ? "HUMAN" : undefined;
}

export interface GlobalModeRead {
  /** null = no hay valor guardado (se comporta como siempre). */
  mode: AgentMode | null;
  /** No se pudo leer la base (error distinto de "tabla/fila inexistente"). */
  readFailed: boolean;
}
