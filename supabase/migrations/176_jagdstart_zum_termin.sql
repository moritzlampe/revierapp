-- 176: Geplante Jagd geht zum Termin live (CN-460) -- die Umschaltung.
--
-- Moritz 14.12.2026: "ja automatisch live gehen waere doch das sinnvollste".
-- Bauplan: quickhunt-native/docs/konzepte/QuickHunt_Bauplan_Jagd_Auto_Start_V1.md (E1, E2, §4)
-- Begruendung und Pruefkette: quickhunt-native/docs/migrationen/176_jagdstart_zum_termin.md
--
-- Der Job `activate-scheduled-hunts` (060) startete eine vergessene Jagd 4 h
-- nach dem Termin. Ab jetzt startet er jede geplante Jagd, sobald
-- `jagd_live_ab` (175) erreicht ist: zum Termin, mit Jagdzeiten im ersten
-- Fenster ab dem Termin. `live_automatisch_am` haelt fest, dass es der Server
-- war -- daran haengt die Push an die Leitung (175).
--
-- ⚠ Reihenfolge: 175 → App mit "Beginn und Ende" → Push-Route → 176. Ohne die
-- Route startet die Jagd, ohne dass die Leitung es erfaehrt.
--
-- Zurueck: derselbe Aufruf, nur die Bedingung wieder `scheduled_for + interval '4 hours'`
-- (060). `live_automatisch_am` MUSS dabei gesetzt bleiben: ohne die Marke haelt die
-- Push-Route eine vergessene Jagd fuer einen Start von Hand und ruft alle Teilnehmer.
-- Kein `\set ON_ERROR_STOP` in der Datei (120-Muster); Aufruf: .review/m176/.

begin;

do $$
declare
  ziel bigint;
begin
  -- `strict`: kein oder ein zweiter Job gleichen Namens bricht ab (147-Muster).
  select jobid into strict ziel
    from cron.job
   where jobname = 'activate-scheduled-hunts'
     and username = 'postgres';

  perform cron.alter_job(
    job_id  => ziel,
    active  => true,
    command => $job$
    UPDATE public.hunts
       SET status              = 'active',
           started_at          = COALESCE(started_at, now()),
           -- Volle Millisekunden: die Push-Route vergleicht darauf (175).
           live_automatisch_am = date_trunc('milliseconds', now()),
           last_activity_at    = now()
     WHERE status = 'scheduled'
       AND now() >= public.jagd_live_ab(scheduled_for, scheduled_until, jagdzeiten)
  $job$
  );
end;
$$;

commit;
