import "server-only";

import { getSupabaseServerClient } from "@/lib/supabase/server";
import { clientEnv } from "@/lib/env";
import type { Json } from "@/lib/supabase/types";
import {
  globalModeFromAutoSend,
  mergeGlobalMode,
  type AgentMode,
  type GlobalModeRead,
} from "./agent-global-mode";

// ===========================================================================
// Lectura / escritura del interruptor general de la IA en
// agent_settings.auto_send.agent_global_mode (ver agent-global-mode.ts).
//
// Siempre con el cliente con JWT del tenant (RLS aísla la fila; no service
// role). Sin cache: el worker lo lee en cada job, así un cambio en el panel
// aplica al instante.
// ===========================================================================

function isMissingTable(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === "PGRST205" ||
    err.code === "42P01" ||
    (/agent_settings/.test(err.message ?? "") && /does not exist|could not find/i.test(err.message ?? ""))
  );
}

/**
 * Estado del interruptor general. Nunca lanza. Tabla inexistente o fila sin
 * valor = mode null (comportamiento de siempre); cualquier otro error =
 * readFailed (cada llamador decide cómo fallar; lo seguro es callar a la IA).
 */
export async function getAgentGlobalMode(): Promise<GlobalModeRead> {
  try {
    const { data, error } = await getSupabaseServerClient()
      .from("agent_settings")
      .select("auto_send")
      .eq("client_slug", clientEnv.NEXT_PUBLIC_CLIENT_SLUG)
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return { mode: null, readFailed: false };
      console.warn(`[agent-mode] no se pudo leer el modo global (${error.code ?? "error"})`);
      return { mode: null, readFailed: true };
    }
    return { mode: globalModeFromAutoSend(data?.auto_send ?? null), readFailed: false };
  } catch (err) {
    console.warn(`[agent-mode] no se pudo leer el modo global (${err instanceof Error ? err.name : "excepción"})`);
    return { mode: null, readFailed: true };
  }
}

/**
 * Guarda el modo global (upsert de la fila del tenant). Lee auto_send y mergea
 * para no pisar las otras keys. Lanza Error con el mensaje de la base si falla.
 */
export async function setAgentGlobalMode(mode: AgentMode, retried = false): Promise<void> {
  const sb = getSupabaseServerClient();
  const { data, error: readErr } = await sb
    .from("agent_settings")
    .select("auto_send")
    .eq("client_slug", clientEnv.NEXT_PUBLIC_CLIENT_SLUG)
    .maybeSingle();
  if (readErr) throw new Error(readErr.message);
  const now = new Date().toISOString();
  const autoSend = mergeGlobalMode(data?.auto_send ?? null, mode, now);
  const { error } = await sb
    .from("agent_settings")
    .upsert(
      { client_slug: clientEnv.NEXT_PUBLIC_CLIENT_SLUG, auto_send: autoSend as Json, updated_at: now },
      { onConflict: "client_slug" },
    );
  if (error) throw new Error(error.message);

  // La fila es compartida (read-modify-write del jsonb, igual que el alta
  // automática de Tiendup): si otro guardado se cruzó justo, pudo pisar esta
  // key. Se verifica y se reintenta una vez.
  if (!retried) {
    const check = await getAgentGlobalMode();
    if (check.readFailed || check.mode !== mode) await setAgentGlobalMode(mode, true);
  }
}
