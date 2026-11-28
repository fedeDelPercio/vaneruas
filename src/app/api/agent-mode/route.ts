import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { clientEnv } from "@/lib/env";
import { ghlContactsWithPauseTag } from "@/lib/providers/ghl";
import { getAgentGlobalMode, setAgentGlobalMode } from "@/lib/agent-global-mode-server";

export const dynamic = "force-dynamic";

// ===========================================================================
// GET / PATCH /api/agent-mode
//
// Switch GLOBAL Humano <-> IA para todas las conversaciones de WhatsApp del
// cliente. Es el "interruptor general" del agente: en un evento con mucha
// consulta puntual conviene apagar a la IA y que atienda todo el equipo, y
// volver a encenderla después.
//
// Cómo funciona (dos capas):
//   1. Estado GLOBAL persistido (agent_settings.auto_send.agent_global_mode,
//      ver lib/agent-global-mode.ts). Con "HUMAN" la IA calla en TODAS las
//      conversaciones de WhatsApp, incluidas las que se creen después, y el
//      worker, la entrega y los webhooks lo respetan. Es lo que faltaba el
//      27/11: el apagado solo pisaba las filas existentes y las conversaciones
//      nuevas nacían en AI.
//   2. UPDATE masivo de conversations.mode (lo que ya hacía), para que el
//      panel muestre cada conversación en Humano.
//
// OJO: esto NO toca los tags de GoHighLevel. El switch por tag
// (/api/webhooks/ghl/mode) sigue existiendo y actúa por contacto: si alguien
// agrega/quita el tag de pausa en GHL, esa conversación puntual se recalcula.
// El botón global es el que manda para el resto.
// ===========================================================================

const patchSchema = z.object({ mode: z.enum(["AI", "HUMAN"]) });

/** Estado actual: modo global + cuántas conversaciones hay de cada lado. */
export async function GET() {
  const sb = getSupabaseServerClient();
  // client_slug explícito además de RLS (defensa en profundidad: el cliente
  // con JWT ya acota al tenant, pero esta ruta nunca debe depender solo de eso).
  const slug = clientEnv.NEXT_PUBLIC_CLIENT_SLUG;
  const { count: human } = await sb
    .from("conversations")
    .select("id", { count: "exact", head: true })
    .eq("client_slug", slug)
    .eq("source", "whatsapp")
    .eq("mode", "HUMAN");
  const { count: ai } = await sb
    .from("conversations")
    .select("id", { count: "exact", head: true })
    .eq("client_slug", slug)
    .eq("source", "whatsapp")
    .eq("mode", "AI");

  const humanCount = human ?? 0;
  const aiCount = ai ?? 0;
  const global = await getAgentGlobalMode();
  // Si hay estado global guardado, el botón lo refleja (con HUMAN dice Humano
  // aunque haya filas sueltas en AI). Sin estado global (o sin poder leerlo),
  // el modo "efectivo" es el de la mayoría, como antes.
  const mode = global.mode ?? (humanCount > aiCount ? "HUMAN" : "AI");
  return NextResponse.json({
    mode,
    human: humanCount,
    ai: aiCount,
    globalMode: global.mode,
    globalReadFailed: global.readFailed,
  });
}

/** Aplica el modo a TODAS las conversaciones de WhatsApp. */
export async function PATCH(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Modo inválido (AI | HUMAN)" }, { status: 400 });
  }
  const { mode } = parsed.data;
  const sb = getSupabaseServerClient();

  // APAGAR: primero el estado global (protege a las conversaciones que se
  // creen mientras corre el UPDATE masivo y a las que se creen después), y
  // recién después se pisan las filas existentes. Si el estado global no se
  // puede guardar igual apagamos las filas (mejor apagar parcial que nada) y
  // avisamos, porque las conversaciones nuevas quedarían sin proteger.
  let ghlWarning: string | null = null;
  if (mode === "HUMAN") {
    try {
      await setAgentGlobalMode("HUMAN");
    } catch (err) {
      console.error("[agent-mode] no se pudo guardar el modo global HUMAN:", err instanceof Error ? err.message : err);
      ghlWarning =
        "La IA se apagó en las conversaciones existentes, pero no se pudo guardar el apagado general: una conversación nueva podría recibir respuesta de la IA. Avisá al equipo técnico";
    }
  }

  let query = sb
    .from("conversations")
    // Sin tocar updated_at: ese campo ordena la lista del chat por última
    // actividad, y pisarlo en masa dejaba a todas las conversaciones con la
    // misma hora (el orden de la lista se perdía en cada cambio general).
    .update({ mode })
    .eq("client_slug", clientEnv.NEXT_PUBLIC_CLIENT_SLUG)
    .eq("source", "whatsapp")
    .neq("mode", mode);

  // Al ENCENDER la IA respetamos a quienes el equipo marcó a mano en GHL con el
  // tag de pausa: esos siguen en atención humana. (Al APAGAR no hace falta:
  // apagar es más restrictivo y aplica a todos.)
  let excluded = 0;
  if (mode === "AI") {
    const loc = clientEnv.NEXT_PUBLIC_GHL_LOCATION_ID;
    const paused = loc ? await ghlContactsWithPauseTag(loc) : null;
    if (paused === null) {
      // No pudimos consultar GHL. Encendemos igual (el equipo puede volver a
      // pausar), pero lo avisamos: puede haber contactos marcados que queden
      // con la IA activa.
      ghlWarning =
        "No se pudo consultar GoHighLevel: puede que se haya activado la IA en contactos marcados como humano";
    } else if (paused.length) {
      excluded = paused.length;
      // PostgREST: excluir por lista de external_id (contact_id de GHL).
      query = query.not(
        "external_id",
        "in",
        `(${paused.map((id) => `"${id}"`).join(",")})`,
      );
    }
  }

  const { data, error } = await query.select("id");
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // ENCENDER: el estado global se levanta DESPUÉS del UPDATE masivo. Si falla
  // acá, el global sigue en HUMAN y la IA sigue callada (falla seguro): se
  // devuelve error para que el equipo reintente, en vez de decir "encendida".
  if (mode === "AI") {
    try {
      await setAgentGlobalMode("AI");
    } catch (err) {
      console.error("[agent-mode] no se pudo guardar el modo global AI:", err instanceof Error ? err.message : err);
      return NextResponse.json(
        { error: "No se pudo encender la IA en general (la IA sigue apagada). Reintentá en un momento" },
        { status: 500 },
      );
    }
  }
  return NextResponse.json({
    ok: true,
    mode,
    updated: data?.length ?? 0,
    excluded,
    warning: ghlWarning,
  });
}
