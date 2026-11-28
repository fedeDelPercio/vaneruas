import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { clientEnv, serverEnv } from "@/lib/env";
import { runAgent } from "@/lib/agent/run";
import { ghlSendAllowed, ghlSendWhatsApp, ghlUpdateContact } from "@/lib/providers/ghl";
import { isAllowedComprobanteType } from "@/lib/payments/storage";
import { handleAttachmentIntake } from "@/lib/titles/handle";
import { resolveWhatsAppTurn } from "@/lib/agent/debounce";
import {
  decideContactEmailUpdate,
  isNewPurchaseEmail,
  newPurchaseEmailNote,
  extractContactEmail,
  normalizeContactEmail,
  secondEmailNote,
} from "@/lib/contact-email";
import { autoEnrollConversation } from "@/lib/tiendup/auto-enroll";
import { retryPendingEnrollments } from "@/lib/tiendup/retry-pending";
import {
  findContactEmailInHistory,
  findEmailNearPurchase,
  loadNewPurchaseContext,
} from "@/lib/payments/email-request";
import { markMessageDelivered } from "@/lib/whatsapp-delivery";
import { sendTeamNotificationAlert } from "@/lib/email/sender";
import { evaluateConversationCritical } from "@/lib/critical/evaluate";
import {
  HUMAN_WAITING_CATEGORY,
  HUMAN_WAITING_REASON,
  HUMAN_WAITING_SUMMARY,
  openHumanWaitingIntervention,
} from "@/lib/team-interventions";
import type { HistoryMessage } from "@/lib/agent/types";
import type { AgentJob } from "@/lib/supabase/types";
import { effectiveMode } from "@/lib/agent-global-mode";
import { getAgentGlobalMode } from "@/lib/agent-global-mode-server";

export const dynamic = "force-dynamic";
// El worker puede tardar: corre el agente completo. Vercel necesita el límite.
export const maxDuration = 300;

// ===========================================================================
// POST /api/jobs/process
//
// Worker de jobs. Lo dispara el cron de Vercel (cada minuto) o el auto-trigger
// del webhook entrante. Reclama hasta 5 jobs pending de forma atómica y corre
// el agente para cada uno. Protegido por CRON_SECRET (en dev se permite sin
// secret para el botón "Procesar ahora").
// ===========================================================================

const BATCH_SIZE = 5;
// Maximo de mensajes previos que se le pasan al orquestador como history.
// Mas history = mas contexto pero tambien mas tokens. 10 cubre conversaciones
// realistas (saludo + 4-5 idas y vueltas de descubrimiento) sin inflar el
// prompt en conversaciones muy largas.
const HISTORY_LIMIT = 10;

// Etiquetas legibles para las categorías comunes (cada cliente puede sumar
// las suyas en su rama). Cualquier otra categoría se humaniza automáticamente
// con `humanizeCategory()`.
const COMMON_CATEGORY_LABEL: Record<string, string> = {
  interes_compra: "Interés de compra",
  cliente_existente: "Cliente existente",
  fuera_de_conocimiento: "Consulta fuera de la base de conocimiento",
  escalado_manual: "Escalado manual",
  falla_tecnica: "Falla técnica",
};

/** Convierte una categoría snake_case en un texto legible para el cartel. */
function humanizeCategory(category: string): string {
  const known = COMMON_CATEGORY_LABEL[category];
  if (known) return known;
  return category
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function isAuthorized(req: NextRequest): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  const secret = serverEnv().CRON_SECRET;
  return (
    req.headers.get("x-cron-secret") === secret ||
    req.headers.get("authorization") === `Bearer ${secret}`
  );
}

export async function POST(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const supabase = getSupabaseServerClient();
  const { data: jobs, error } = await supabase.rpc("claim_agent_jobs", {
    p_limit: BATCH_SIZE,
  });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const claimed = jobs ?? [];
  let processed = 0;
  let failed = 0;
  // Secuencial: evita levantar varias sesiones del Agent SDK en paralelo.
  for (const job of claimed) {
    try {
      await processJob(job);
      processed++;
    } catch (err) {
      await handleJobFailure(job, err);
      failed++;
    }
  }

  // Reintentos de entrega a WhatsApp que quedaron pendientes (corre siempre,
  // incluso sin jobs nuevos, porque también lo dispara el cron de cada minuto).
  await drainWaOutbox();

  return NextResponse.json({ claimed: claimed.length, processed, failed });
}

/**
 * GET = cron de Vercel (los crons siempre llaman con GET). Corre SOLO la cola
 * de reintentos de Tiendup: los POST de los webhooks no la disparan, porque
 * cada mensaje entrante sumaría llamadas a Tiendup justo cuando está caído.
 */
export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }
  try {
    const retries = await retryPendingEnrollments({ sb: getSupabaseServerClient() });
    return NextResponse.json({ retries });
  } catch (err) {
    console.error("[tiendup] reintentos: falló la corrida:", err instanceof Error ? err.message : err);
    return NextResponse.json({ retries: null });
  }
}

/** Procesa un job: corre el agente y persiste la respuesta. */
async function processJob(job: AgentJob): Promise<void> {
  const supabase = getSupabaseServerClient();

  // Comprobante de pago: si el mensaje trae una imagen/PDF adjunto, corre el
  // flujo de captura de pago (lee con vision, registra en payment_validations,
  // avisa al equipo, confirma a la profesional) y termina. No pasa por el
  // orquestador/KB. Se hace antes del freeze guard para capturar el pago
  // aunque un asesor haya tomado la conversación.
  const { data: attachMsg } = await supabase
    .from("messages")
    .select("content, attachment_path, attachment_type")
    .eq("id", job.user_message_id)
    .maybeSingle();

  // Si la imagen "otro" trae texto de otra intención, el intake NO la maneja y
  // cae al flujo normal del agente (que se presenta y deriva). Lo recordamos
  // para forzar el turno sobre ESE mensaje (sin debounce sobre adjuntos).
  let attachmentFellThrough = false;
  if (
    attachMsg?.attachment_path &&
    attachMsg.attachment_type &&
    isAllowedComprobanteType(attachMsg.attachment_type)
  ) {
    const { data: convForEmail } = await supabase
      .from("conversations")
      .select("source, external_id")
      .eq("id", job.conversation_id)
      .maybeSingle();
    // Gate de título profesional: si la contacta no está registrada y no
    // acreditó su título, se le pide antes de mandar el comprobante a aprobar.
    // Registradas / con título validado → flujo de comprobante normal.
    const { handled } = await handleAttachmentIntake({
      conversationId: job.conversation_id,
      messageId: job.user_message_id,
      attachmentPath: attachMsg.attachment_path,
      attachmentType: attachMsg.attachment_type,
      caption: attachMsg.content,
    });
    if (handled) {
      // El correo que viene en el mismo mensaje que el comprobante (el patrón
      // más común: "Nombre · mail · Masterclass" + la foto) se guarda ACÁ
      // porque este camino corta el job y nunca llega al `captureContactEmail`
      // de más abajo. Sin esto, el pago se aprueba y no tenemos a dónde
      // mandarle el acceso, aunque la persona lo haya escrito.
      await captureContactEmail(job.conversation_id, attachMsg.content, {
        externalId: convForEmail?.external_id ?? null,
        source: convForEmail?.source ?? null,
        afterComprobante: true,
      });
      await supabase
        .from("agent_jobs")
        .update({ status: "completed", completed_at: new Date().toISOString() })
        .eq("id", job.id);
      return;
    }
    attachmentFellThrough = true;
  }

  // Freeze guard: el agente se calla SOLO si un asesor humano tomó el
  // control de la conversación (modo HUMAN). Una notificación al equipo por
  // sí sola NO congela: el agente sigue respondiendo lo que la KB cubre
  // hasta que una persona tome la conversación manualmente desde el panel.
  // (Antes congelábamos ante cualquier notificación, lo que dejaba al
  // cliente sin respuesta apenas se derivaba — ej. tras interes_compra.)
  const { data: convState } = await supabase
    .from("conversations")
    .select("mode, source, external_id, wa_jid")
    .eq("id", job.conversation_id)
    .maybeSingle();

  // Apagado GENERAL de la IA (agent_settings): gana sobre conversations.mode,
  // así una conversación nacida o vuelta a AI después del apagado tampoco
  // recibe respuesta. Si no se puede leer el estado, el job falla y se
  // reintenta (handleJobFailure): nunca se contesta "a ciegas".
  const globalRead = await getAgentGlobalMode();
  if (globalRead.readFailed) {
    throw new Error("No se pudo leer el apagado general de la IA; se reintenta el job");
  }
  const modeNow = effectiveMode({
    conversationMode: convState?.mode,
    source: convState?.source,
    globalMode: globalRead.mode,
  });

  if (convState && modeNow === "HUMAN") {
    // La contacta escribió y la IA está en pausa: si nadie tiene ya algo
    // pendiente en esta conversación, se abre una intervención para que el
    // equipo le conteste (se cierra sola cuando alguien responde). Los
    // comprobantes y títulos no llegan hasta acá: los corta el intake de
    // arriba con su propia notificación (validacion_pago).
    if (convState.source === "whatsapp") {
      await openHumanWaitingNotice(job.conversation_id);
    }
    await supabase
      .from("agent_jobs")
      .update({
        status: "completed",
        completed_at: new Date().toISOString(),
        error: "Conversación en modo humano: la atiende un asesor.",
      })
      .eq("id", job.id);
    // Tag "Crítico" también con la IA en pausa. Una vez por turno: solo el job
    // del último mensaje de la contacta evalúa (el debounce ya demoró el job;
    // los de mensajes anteriores del mismo tirón se saltean).
    if (convState.source === "whatsapp" && (await isLatestInbound(job))) {
      await evaluateConversationCritical(job.conversation_id);
    }
    return;
  }

  // Todos los mensajes de la conversación (para historial y, en WhatsApp, para
  // consolidar el turno de mensajes acumulados por el debounce).
  const { data: msgs } = await supabase
    .from("messages")
    .select("id, role, content, created_at, attachment_path")
    .eq("conversation_id", job.conversation_id)
    .order("created_at", { ascending: true });
  const allMsgs = msgs ?? [];

  // Resolver el "turno" a responder:
  //  - WhatsApp: acumulación de mensajes. Esperamos un período de silencio
  //    (debounce) y consolidamos los mensajes seguidos en una sola respuesta.
  //    Si la ventana todavía no pasó, re-diferimos el job y salimos sin
  //    responder (lo procesa un disparo posterior, cuando haya silencio).
  //  - Panel Testing (source != whatsapp): turno = el mensaje que originó el job.
  const isWhatsApp = convState?.source === "whatsapp";
  const debounceSeconds = serverEnv().MESSAGE_DEBOUNCE_SECONDS;

  let turnUserMessage: string;
  let anchorMessageId: string;
  let turnMessageIds: Set<string>;

  if (isWhatsApp && debounceSeconds > 0 && !attachmentFellThrough) {
    const decision = resolveWhatsAppTurn(allMsgs, debounceSeconds, Date.now());
    if (decision.action === "skip") {
      // Turno ya respondido o solo adjuntos: no-op.
      await markJobCompleted(job.id);
      return;
    }
    if (decision.action === "defer") {
      // Todavía acumulando: re-diferimos el job y salimos sin responder.
      await deferJob(job, decision.processAfter);
      return;
    }
    turnUserMessage = decision.userMessage;
    anchorMessageId = decision.anchorMessageId;
    turnMessageIds = new Set(decision.turnMessageIds);
  } else {
    const originMsg = allMsgs.find((m) => m.id === job.user_message_id);
    if (!originMsg) throw new Error("No se encontró el mensaje del usuario");
    turnUserMessage = originMsg.content ?? "";
    anchorMessageId = job.user_message_id;
    turnMessageIds = new Set([job.user_message_id]);
  }

  // Captura del correo: si el turno trae un email (típico tras validar el pago,
  // cuando le pedimos el correo para el acceso), lo guardamos en la conversación
  // y lo seteamos en el contacto de GHL. Best-effort: no corta el flujo del agente.
  await captureContactEmail(job.conversation_id, turnUserMessage, {
    externalId: convState?.external_id ?? null,
    source: convState?.source ?? null,
  });

  // Historial: mensajes previos al turno actual, últimos N.
  const history: HistoryMessage[] = allMsgs
    .filter((m) => !turnMessageIds.has(m.id))
    .slice(-HISTORY_LIMIT)
    .map((m) => ({ role: m.role as HistoryMessage["role"], content: m.content }));

  // Correr el agente.
  const result = await runAgent({
    conversationId: job.conversation_id,
    userMessageId: anchorMessageId,
    userMessage: turnUserMessage,
    history,
  });

  // El equipo pudo tomar la conversación MIENTRAS Valentina redactaba (el
  // modo se leyó arriba, antes de correr el agente, y redactar lleva varios
  // segundos). Si pasó, la respuesta se descarta: mandarla sería contestarle
  // encima a la persona que acaba de escribir.
  const { data: convNow } = await supabase
    .from("conversations")
    .select("mode, source")
    .eq("id", job.conversation_id)
    .maybeSingle();
  // Se relee también el apagado general: pudo apagarse mientras se redactaba.
  const globalNow = await getAgentGlobalMode();
  if (globalNow.readFailed) {
    throw new Error("No se pudo leer el apagado general de la IA antes de enviar; se reintenta el job");
  }
  // Si la relectura de la conversación falla (convNow null), se usa lo leído
  // antes: nunca se envía solo porque una lectura falló.
  if (
    (convNow ?? convState) &&
    effectiveMode({
      conversationMode: convNow?.mode ?? convState?.mode,
      source: convNow?.source ?? convState?.source,
      globalMode: globalNow.mode,
    }) === "HUMAN"
  ) {
    await supabase
      .from("agent_jobs")
      .update({
        status: "completed",
        completed_at: new Date().toISOString(),
        error: "El equipo tomó la conversación mientras se redactaba: respuesta descartada.",
      })
      .eq("id", job.id);
    return;
  }

  // El agente puede devolver varios mensajes cortos separados por una línea
  // con "---" (estilo mensajería). Se insertan como burbujas separadas.
  // Si assistantMessage viene vacío (caso típico: derivación a humano sin
  // respuesta al lead) NO se inserta ninguna burbuja del asistente — el
  // cartel de notificación (más abajo) es la única señal visible.
  const segments = result.assistantMessage
    .split(/\n\s*---\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  let lastMessageId: string | null = null;
  // Burbujas insertadas (id + texto) para entregarlas al canal y, en WhatsApp,
  // guardar el messageId de GHL en cada una (dedup del webhook OutboundMessage).
  const insertedSegments: { id: string; content: string }[] = [];
  for (let i = 0; i < segments.length; i++) {
    const isLast = i === segments.length - 1;
    const segment = segments[i] ?? "";
    const { data: msg } = await supabase
      .from("messages")
      .insert({
        conversation_id: job.conversation_id,
        role: "assistant",
        content: segment,
        // Solo el último mensaje del turno lleva el trace.
        trace_id: isLast ? result.traceId : null,
      })
      .select("id")
      .single();
    if (msg) insertedSegments.push({ id: msg.id, content: segment });
    if (isLast && msg) lastMessageId = msg.id;
  }

  if (lastMessageId) {
    await supabase
      .from("agent_traces")
      .update({ assistant_message_id: lastMessageId })
      .eq("id", result.traceId);
  }

  // Si hubo notificación NUEVA, se inserta un "cartel" de sistema visible en
  // el panel. Si la conversación ya tenía una notificación de la misma
  // categoría (escalationIsNew === false), no repetimos el cartel: el agente
  // sigue conversando tras derivar y no queremos duplicar el aviso.
  // Mensaje sobrio (sin emoji, sin caps, sin em dash). El render le agrega el
  // ícono y la chip — ver MessageBubble role==="system".
  if (
    (result.status === "escalated" || result.status === "failed") &&
    result.escalationIsNew !== false
  ) {
    const label = humanizeCategory(result.escalationReason ?? "Notificación");
    await supabase.from("messages").insert({
      conversation_id: job.conversation_id,
      role: "system",
      content: `Derivado al equipo: ${label}`,
    });
  }

  // Reordenar la conversación.
  await supabase
    .from("conversations")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", job.conversation_id);

  // Entrega externa del canal. Para WhatsApp (GHL) se manda cada burbuja por
  // separado; para el panel (test) es no-op (Realtime ya refleja `messages`).
  await deliverAgentReply({
    source: convState?.source ?? "test",
    contactId: convState?.external_id ?? null,
    phone: convState?.wa_jid ?? null,
    conversationId: job.conversation_id,
    segments: insertedSegments,
  });

  // Job terminado. El estado real del agente vive en el trace.
  await supabase
    .from("agent_jobs")
    .update({
      status: "completed",
      completed_at: new Date().toISOString(),
      trace_id: result.traceId,
    })
    .eq("id", job.id);

  // Tag "Crítico": una vez por turno ya consolidado (después del debounce y de
  // la respuesta, para no demorarla). Apagado salvo CRITICAL_CLASSIFIER_ENABLED;
  // nunca lanza.
  if (isWhatsApp) await evaluateConversationCritical(job.conversation_id);
}

/** ¿El mensaje de este job es el último que mandó la contacta? */
async function isLatestInbound(job: AgentJob): Promise<boolean> {
  const { data } = await getSupabaseServerClient()
    .from("messages")
    .select("id")
    .eq("conversation_id", job.conversation_id)
    .eq("role", "user")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data?.id === job.user_message_id;
}

/**
 * Abre la intervención "humano_sin_respuesta" (una sola abierta por
 * conversación) y, solo si es nueva, avisa al equipo por email igual que una
 * derivación. Best-effort: nunca corta el job.
 */
async function openHumanWaitingNotice(conversationId: string): Promise<void> {
  try {
    const { opened, error } = await openHumanWaitingIntervention(getSupabaseServerClient(), {
      conversationId,
      clientSlug: clientEnv.NEXT_PUBLIC_CLIENT_SLUG,
    });
    if (error) {
      console.error("[jobs] no se pudo abrir la intervención de modo humano:", error);
      return;
    }
    if (!opened) return;
    await sendTeamNotificationAlert({
      category: HUMAN_WAITING_CATEGORY,
      reason: HUMAN_WAITING_REASON,
      summary: HUMAN_WAITING_SUMMARY,
      conversationId,
      conversationSource: "whatsapp",
    });
  } catch (err) {
    console.error("[jobs] falló el aviso de modo humano:", err instanceof Error ? err.message : err);
  }
}

/**
 * Si el mensaje del usuario contiene un correo válido, lo guarda en
 * conversations.contact_email: es el correo que usa el alta en Tiendup. Si ya
 * teníamos otro, se pisa solo mientras no haya pago validado ni intento de alta
 * (la persona lo está corrigiendo); después se deja el primero y se registra el
 * nuevo en una nota de sistema para el equipo (`decideContactEmailUpdate`,
 * D-72), salvo que sea el correo de una compra nueva: ahí pisa al anterior y
 * deja nota (`isNewPurchaseEmail`). Se valida el formato
 * (`normalizeContactEmail`) para no inscribir con basura y crear un cliente
 * fantasma. Si el correo es nuevo y hay un pago validado esperando el acceso,
 * dispara el alta automática. Best-effort: cualquier error se loguea y no
 * interrumpe el procesamiento del job.
 */
async function captureContactEmail(
  conversationId: string,
  content: string | null,
  opts: { externalId: string | null; source: string | null; afterComprobante?: boolean },
): Promise<void> {
  try {
    const sb = getSupabaseServerClient();
    const slug = clientEnv.NEXT_PUBLIC_CLIENT_SLUG;
    const { data: conv } = await sb
      .from("conversations")
      .select("contact_email")
      .eq("id", conversationId)
      .eq("client_slug", slug)
      .maybeSingle();
    const current = normalizeContactEmail(conv?.contact_email);
    let email = extractContactEmail(content);

    // Rescate: el correo puede haber llegado en un mensaje ANTERIOR. Pasa
    // seguido: la contacta escribe "Nombre + mail" y un segundo después manda
    // la foto del comprobante o del título (el debounce reancla el turno al
    // adjunto y este camino solo ve su texto, que viene vacío), o lo dejó mucho
    // antes de que se lo pidan en una conversación larga. Se busca en TODO el
    // historial (findContactEmailInHistory), solo si todavía NO tenemos un
    // correo válido, para no pisar uno bueno con otro viejo ya corregido.
    let incomingAtIso = new Date().toISOString();
    if (!email && current) {
      // Ya hay correo y este mensaje no trae otro. Solo al llegar un comprobante
      // se mira si escribió uno distinto justo antes ("nombre + mail" y después
      // la foto): recién ahora se sabe que ese correo era de una compra nueva.
      if (!opts.afterComprobante) return;
      const period = await loadNewPurchaseContext(sb, {
        conversationId,
        storedEmail: current,
        incomingAtIso,
      });
      if (!period) return;
      const near = await findEmailNearPurchase(sb, conversationId, period.periodStartIso);
      if (!near || near.email === current) return;
      // Este rescate solo sirve para una compra nueva: si no, un correo viejo
      // del chat podría pisar uno que corrigió el equipo.
      if (!isNewPurchaseEmail({ ...period, incomingAtIso: near.atIso })) return;
      email = near.email;
      incomingAtIso = near.atIso;
    } else if (!email) {
      email = await findContactEmailInHistory(sb, conversationId, slug);
    }
    if (!email || email === current) return;

    // Ya teníamos otro correo: ¿hubo pago validado o intento de alta?
    let accessInProgress = false;
    let paysFailed = false;
    if (current) {
      const { data: pays, error: paysErr } = await sb
        .from("payment_validations")
        .select("status, course_access_granted_at, course_access_error")
        .eq("conversation_id", conversationId)
        .eq("client_slug", slug)
        .limit(50);
      // Ante error de lectura no se pisa: perder el correo bueno es peor.
      paysFailed = Boolean(paysErr);
      accessInProgress =
        Boolean(paysErr) ||
        (pays ?? []).some(
          (p) => p.status === "validated" || p.course_access_granted_at || p.course_access_error,
        );
    }
    const purchase =
      current && accessInProgress && !paysFailed
        ? await loadNewPurchaseContext(sb, { conversationId, storedEmail: current, incomingAtIso })
        : null;
    const decision = decideContactEmailUpdate({ current, incoming: email, accessInProgress, purchase });
    if (decision === "ignore") return;
    if (decision === "keep_and_note" && current) {
      const note = secondEmailNote(current, email);
      const { data: dup } = await sb
        .from("messages")
        .select("id")
        .eq("conversation_id", conversationId)
        .eq("client_slug", slug)
        .eq("role", "system")
        .eq("content", note)
        .limit(1);
      if (!dup?.length) {
        await sb
          .from("messages")
          .insert({ conversation_id: conversationId, client_slug: slug, role: "system", content: note });
      }
      return;
    }

    await sb
      .from("conversations")
      .update({ contact_email: email })
      .eq("id", conversationId)
      .eq("client_slug", slug);
    // Compra nueva: el equipo ve qué correo reemplazó a cuál.
    if (decision === "replace" && current && accessInProgress) {
      await sb.from("messages").insert({
        conversation_id: conversationId,
        client_slug: slug,
        role: "system",
        content: newPurchaseEmailNote(current, email),
      });
    }
    // Empujar el correo al contacto de GHL (best-effort, requiere contacts.write).
    if (opts.source === "whatsapp" && opts.externalId) {
      await ghlUpdateContact(opts.externalId, { email });
    }
    // Correo nuevo: si había un pago validado esperando el acceso (o un alta
    // pendiente por falta de correo), se da de alta ahora. Nunca lanza.
    await autoEnrollConversation(conversationId, { trigger: "correo capturado" });
  } catch (err) {
    console.error("[jobs] no se pudo guardar el correo de la contacta:", err);
  }
}

/** Marca un job como terminado sin respuesta (turno ya respondido / vacío). */
async function markJobCompleted(jobId: string): Promise<void> {
  await getSupabaseServerClient()
    .from("agent_jobs")
    .update({ status: "completed", completed_at: new Date().toISOString() })
    .eq("id", jobId);
}

/**
 * Re-difiere un job: el turno todavía está acumulando mensajes (llegó uno
 * dentro de la ventana de debounce). Vuelve a 'pending' con un nuevo
 * `process_after` y devuelve el intento (no fue un fallo, no debe contar para
 * el límite de reintentos).
 */
async function deferJob(job: AgentJob, processAfter: string): Promise<void> {
  await getSupabaseServerClient()
    .from("agent_jobs")
    .update({
      status: "pending",
      process_after: processAfter,
      attempts: Math.max(0, job.attempts - 1),
      started_at: null,
    })
    .eq("id", job.id);
}

/**
 * Maneja un fallo de infraestructura al procesar el job (no un fallo del
 * agente, que runAgent absorbe). Reintenta si quedan intentos.
 */
async function handleJobFailure(job: AgentJob, err: unknown): Promise<void> {
  const supabase = getSupabaseServerClient();
  const message = err instanceof Error ? err.message : "error desconocido";
  const exhausted = job.attempts >= job.max_attempts;

  await supabase
    .from("agent_jobs")
    .update({
      status: exhausted ? "failed" : "pending",
      error: message,
      completed_at: exhausted ? new Date().toISOString() : null,
    })
    .eq("id", job.id);

  console.error(
    `[jobs] job ${job.id} falló (intento ${job.attempts}/${job.max_attempts}): ${message}`,
  );
}

// Máximo de reintentos de entrega antes de abandonar una fila del outbox.
const MAX_OUTBOX_ATTEMPTS = 5;

/**
 * Entrega la respuesta del agente por el canal. Para WhatsApp manda cada
 * burbuja a GHL; si el envío falla, encola en `wa_outbox` para que el cron
 * reintente. Respeta la allowlist (fail-closed). Para el panel (test) es
 * no-op: Realtime ya refleja la tabla `messages`.
 */
async function deliverAgentReply(opts: {
  source: string;
  contactId: string | null;
  phone: string | null;
  conversationId: string;
  segments: { id: string; content: string }[];
}): Promise<void> {
  if (opts.source !== "whatsapp") return;
  const { contactId } = opts;
  if (!contactId) return;

  // Guardrail: solo se envía a contactos habilitados en la allowlist.
  if (!ghlSendAllowed(contactId)) {
    console.debug(`[ghl] envío omitido (fuera de allowlist): ${contactId}`);
    return;
  }

  const supabase = getSupabaseServerClient();
  for (const segment of opts.segments) {
    try {
      const ghlMessageId = await ghlSendWhatsApp(contactId, segment.content);
      // Guardar el messageId de GHL en la burbuja, para deduplicar después el
      // webhook OutboundMessage (que va a reportar este mismo envío).
      await markMessageDelivered(segment.id, ghlMessageId);
    } catch (err) {
      const message = err instanceof Error ? err.message : "error desconocido";
      console.error(`[ghl] envío falló, encolo en wa_outbox: ${message}`);
      await supabase.from("wa_outbox").insert({
        conversation_id: opts.conversationId,
        phone: opts.phone ?? contactId,
        content: segment.content,
        attempts: 1,
        error: message,
      });
    }
  }
}

/**
 * Reintenta las entregas pendientes en `wa_outbox` (las que el envío inline
 * no pudo completar). Lo llama el cron cada minuto. Resuelve el contactId
 * desde la conversación y respeta la allowlist.
 */
async function drainWaOutbox(): Promise<void> {
  const supabase = getSupabaseServerClient();
  const { data: rows } = await supabase
    .from("wa_outbox")
    .select("id, conversation_id, content, attempts")
    .is("sent_at", null)
    .lt("attempts", MAX_OUTBOX_ATTEMPTS)
    .order("created_at", { ascending: true })
    .limit(20);
  if (!rows || rows.length === 0) return;

  const globalRead = await getAgentGlobalMode();

  for (const row of rows) {
    const { data: conv } = await supabase
      .from("conversations")
      .select("external_id, mode, source")
      .eq("id", row.conversation_id)
      .maybeSingle();
    const contactId = conv?.external_id ?? null;

    // Una respuesta vieja de la IA que quedó en la cola NO sale si ahora la
    // conversación está en Humano o la IA está apagada en general (si no se
    // pudo leer el estado general, se deja para el próximo cron, sin gastar
    // intento). Se descarta sin reintentos: ya no corresponde mandarla.
    if (globalRead.readFailed) continue;
    if (
      conv &&
      effectiveMode({ conversationMode: conv.mode, source: conv.source, globalMode: globalRead.mode }) === "HUMAN"
    ) {
      await supabase
        .from("wa_outbox")
        .update({ attempts: MAX_OUTBOX_ATTEMPTS, error: "descartado: conversación en modo humano / IA apagada" })
        .eq("id", row.id);
      continue;
    }

    if (!contactId || !ghlSendAllowed(contactId)) {
      // Sin destino o fuera de allowlist: cuenta el intento para que no se
      // reintente para siempre, pero no se envía.
      await supabase
        .from("wa_outbox")
        .update({ attempts: row.attempts + 1, error: "sin contactId o fuera de allowlist" })
        .eq("id", row.id);
      continue;
    }

    try {
      await ghlSendWhatsApp(contactId, row.content);
      await supabase
        .from("wa_outbox")
        .update({ sent_at: new Date().toISOString(), error: null })
        .eq("id", row.id);
      // El reintento salió: la burbuja original cuenta como entregada (si era
      // un pedido de correo, no se vuelve a pedir).
      await supabase
        .from("messages")
        .update({ delivered_at: new Date().toISOString() })
        .eq("conversation_id", row.conversation_id)
        .eq("role", "assistant")
        .eq("content", row.content)
        .is("external_id", null)
        .is("delivered_at", null);
    } catch (err) {
      const message = err instanceof Error ? err.message : "error desconocido";
      await supabase
        .from("wa_outbox")
        .update({ attempts: row.attempts + 1, error: message })
        .eq("id", row.id);
    }
  }
}
