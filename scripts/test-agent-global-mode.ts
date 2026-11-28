// Tests deterministas del apagado GENERAL de la IA (lógica pura, sin red):
// lectura/merge del jsonb auto_send, modo efectivo y modo de conversaciones
// nuevas. Reproduce el incidente del 27/11: apagado general + conversación
// nueva (default AI) => igual tiene que quedar callada.
//   npx tsx scripts/test-agent-global-mode.ts
import {
  AGENT_GLOBAL_MODE_KEY,
  effectiveMode,
  globalModeFromAutoSend,
  mergeGlobalMode,
  modeForNewConversation,
} from "../src/lib/agent-global-mode";

let fail = 0;
function check(got: unknown, expected: unknown, label: string) {
  const g = JSON.stringify(got);
  const e = JSON.stringify(expected);
  if (g === e) console.log(`  ok  ${label}`);
  else {
    fail++;
    console.error(`FAIL  ${label} -> esperaba ${e}, dio ${g}`);
  }
}

// Lectura del jsonb.
check(globalModeFromAutoSend(null), null, "auto_send null");
check(globalModeFromAutoSend({}), null, "auto_send sin key");
check(globalModeFromAutoSend({ tiendup_auto_enroll: true }), null, "solo otras keys");
check(globalModeFromAutoSend({ [AGENT_GLOBAL_MODE_KEY]: "human" }), null, "valor inválido (minúscula) se ignora");
check(globalModeFromAutoSend({ [AGENT_GLOBAL_MODE_KEY]: true }), null, "valor no string se ignora");
check(globalModeFromAutoSend({ [AGENT_GLOBAL_MODE_KEY]: "HUMAN" }), "HUMAN", "HUMAN");
check(globalModeFromAutoSend({ [AGENT_GLOBAL_MODE_KEY]: "AI" }), "AI", "AI");
check(globalModeFromAutoSend([1, 2]), null, "array no es objeto");

// Merge: no pisa las otras keys de la fila compartida.
const merged = mergeGlobalMode(
  { tiendup_auto_enroll: false, tiendup_auto_enroll_updated_by: "u1" },
  "HUMAN",
  "2026-11-28T00:00:00.000Z",
);
check(merged.tiendup_auto_enroll, false, "merge conserva tiendup_auto_enroll");
check(merged.tiendup_auto_enroll_updated_by, "u1", "merge conserva meta de tiendup");
check(merged[AGENT_GLOBAL_MODE_KEY], "HUMAN", "merge setea el modo global");
check(mergeGlobalMode(null, "AI", "t")[AGENT_GLOBAL_MODE_KEY], "AI", "merge sobre auto_send null");

// Modo efectivo.
check(effectiveMode({ conversationMode: "AI", source: "whatsapp", globalMode: "HUMAN" }), "HUMAN", "INCIDENTE: global HUMAN + conv AI => HUMAN");
check(effectiveMode({ conversationMode: "AI", source: "whatsapp", globalMode: null }), "AI", "sin global: manda la conversación (AI)");
check(effectiveMode({ conversationMode: "HUMAN", source: "whatsapp", globalMode: null }), "HUMAN", "sin global: manda la conversación (HUMAN)");
check(effectiveMode({ conversationMode: "HUMAN", source: "whatsapp", globalMode: "AI" }), "HUMAN", "global AI no reactiva una conversación en HUMAN");
check(effectiveMode({ conversationMode: "AI", source: "whatsapp", globalMode: "AI" }), "AI", "global AI + conv AI => AI");
check(effectiveMode({ conversationMode: "AI", source: "test", globalMode: "HUMAN" }), "AI", "panel de prueba (source test) no se apaga con el global");
check(effectiveMode({ conversationMode: undefined, source: "whatsapp", globalMode: "HUMAN" }), "HUMAN", "sin fila + global HUMAN => HUMAN");

// Conversaciones nuevas.
check(modeForNewConversation({ mode: "HUMAN", readFailed: false }), "HUMAN", "nueva con global HUMAN nace HUMAN");
check(modeForNewConversation({ mode: "AI", readFailed: false }), undefined, "nueva con global AI: default de la columna");
check(modeForNewConversation({ mode: null, readFailed: false }), undefined, "nueva sin global: default de la columna");
check(modeForNewConversation({ mode: null, readFailed: true }), "HUMAN", "nueva con lectura fallida: falla cerrado (HUMAN)");

if (fail) {
  console.error(`\n${fail} test(s) fallaron`);
  process.exit(1);
}
console.log("\nTodo OK");
