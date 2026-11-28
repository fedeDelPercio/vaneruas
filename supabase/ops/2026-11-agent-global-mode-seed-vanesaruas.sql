-- SEED del apagado general de la IA para vanesaruas. NO se aplicó. NO es una
-- migración de esquema: el código nuevo usa agent_settings.auto_send (jsonb)
-- que YA existe en prod, así que el deploy no requiere DDL.
--
-- Para qué: dejar el flag agent_global_mode = 'HUMAN' guardado ANTES de
-- deployar, así no hay ninguna ventana en la que una conversación nueva pueda
-- nacer en AI. El código viejo (el de prod hoy) ignora esta key, o sea que
-- aplicar este seed antes del deploy no cambia nada de lo que pasa hoy y deja
-- a Valentina apagada para siempre (también para conversaciones nuevas, desde
-- que se deploya el código).
--
-- Requiere OK explícito de Federico (escribe en prod). Es idempotente y
-- mergea con el resto de las keys del jsonb (no pisa tiendup_auto_enroll, etc.).
-- Para volver a encender la IA NO editar esto: usar el botón general del panel
-- (PATCH /api/agent-mode {mode:"AI"}), que también levanta el flag.

insert into public.agent_settings (client_slug, auto_send, updated_at)
values (
  'vanesaruas',
  jsonb_build_object('agent_global_mode', 'HUMAN', 'agent_global_mode_updated_at', now()),
  now()
)
on conflict (client_slug) do update
  set auto_send = coalesce(public.agent_settings.auto_send, '{}'::jsonb)
                  || jsonb_build_object('agent_global_mode', 'HUMAN', 'agent_global_mode_updated_at', now()),
      updated_at = now();

-- Verificación (solo lectura):
-- select client_slug, auto_send->>'agent_global_mode' as global_mode
--   from public.agent_settings where client_slug = 'vanesaruas';
