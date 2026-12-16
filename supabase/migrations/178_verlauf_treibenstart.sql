-- 178: Verlauf-Eintrag „treiben_start" (CN-642, Bauplan „Verlauf fuer den Schuetzen" CN-506, Fassung 2).
-- Freigabe Bauplan: Moritz 16.12.2026 („freigegeben", Weg B: „b klingt deutlich sauberer"; Altfaelle: „lass stehen").
-- Begruendung: quickhunt-native/docs/migrationen/178_verlauf_treibenstart.md
-- Bauplan:     quickhunt-native/docs/konzepte/QuickHunt_Bauplan_Verlauf_Schuetze_V1.md (E5, E6, §4)
--
-- ANLASS
--   Startet die Leitung ein Treiben, haengt `backfill_kills_on_drive_start` (056) jedes Stueck der Jagd ohne Treiben und
--   ohne Kontrolle aus den 30 Minuten vor `started_at` in dieses Treiben. Der Verlaufs-Trigger (152/165) sieht darin eine
--   Aenderung und schreibt `geaendert` mit `von = auth.uid()` -- dem, der das Treiben gestartet hat. Der Schuetze liest
--   „geaendert von <Jagdleiter> · vorher ohne Treiben", obwohl niemand an seinem Stueck etwas getan hat
--   (Generalprobe 02.12.2026; gemessen 16.12.2026: 2 solche Zeilen, beide 12.12.2026).
--
-- WAS SICH AENDERT
--   1. Der Backfill setzt vor seinem UPDATE die transaktionslokale Markierung `kill_verlauf.quelle = 'treiben_start'`
--      und danach wieder ''. Bauform 171 (`stand_verlauf.aus`).
--   2. `kill_verlauf_schreiben` schreibt im letzten Zweig `treiben_start` statt `geaendert`, wenn die Markierung steht
--      UND das Stueck von „kein Treiben" in ein Treiben wechselt. Sonst unveraendert (Live-Text = 165).
--      `von` bleibt der Starter, `von_rolle` seine Rolle: alte Builds zeigen `von = null` als „gelöschtes Konto".
--   3. CHECK `kill_verlauf_ereignis_wert` um 'treiben_start' erweitert (Obermenge, alle Bestandszeilen erfuellen ihn).
--   4. Tabellenkommentar nachgezogen (152 nannte sieben Ereignisse, `gefunden` aus 165 fehlte schon).
--   KEINE Datenkorrektur: die zwei Altfaelle vom 12.12.2026 bleiben `geaendert` (E6, Moritz „lass stehen") --
--   `kill_verlauf` ist seit 152 „nur anhaengen".
--
-- FALLEN
--   * Die Markierung muss VOR dem Verlaufs-Trigger stehen und DANACH weg sein. `trg_kills_verlauf` ist ein gewoehnlicher
--     AFTER-ROW-Trigger (152, kein CONSTRAINT-Trigger, nicht aufschiebbar): er feuert am Ende des inneren UPDATE, also
--     vor dem Zuruecksetzen. Ohne das Zuruecksetzen stuende sie bis zum Ende der Transaktion -- in PostgREST endet die
--     Transaktion mit der Anfrage, gemessen wird es trotzdem (Gegenprobe G3).
--   * Die zweite Bedingung (`old.drive_id is null and new.drive_id is not null`) haelt jede andere Aenderung derselben
--     Transaktion bei `geaendert`. Einziger weiterer kills-UPDATE im Fenster: `sync_wild_event_for_kill` setzt
--     `wild_event_id` an derselben, schon umgehaengten Zeile -- dort aendert sich kein verglichenes Feld.
--   * Die Markierung ist ein Etikett, kein Recht: setzt sie jemand selbst (`set_config` ist ueber PostgREST nicht rufbar,
--     gemessen 16.12.2026: PGRST202), steht hoechstens `treiben_start` statt `geaendert` an einem Stueck, das er ohnehin
--     aendern durfte. Niemand leitet aus `ereignis` ein Recht ab (kein Leser in Migrationen, App liest nur
--     gefunden/gemeldet, PWA liest `kill_verlauf` nicht).
--   * Auch das WIEDEREROEFFNEN eines Treibens (completed -> active, `started_at` bleibt) feuert den Backfill (056: WHEN
--     prueft nur den Statuswechsel). Es schreibt ebenfalls `treiben_start`; die App sagt deshalb „automatisch
--     uebernommen", nicht „beim Start". Dass dabei ein bewusst „ohne Treiben" gestelltes Stueck zurueckkommt, ist
--     vorbestehend (CN-670).
--   * `create or replace` behaelt Eigentuemer und Rechte (082: EXECUTE fuer anon/authenticated/service_role entzogen).
--     Beide Koepfe bleiben wortgleich, `pg_temp` am Ende des search_path.
--   * Der CHECK steht ZULETZT (wie 165): `alter table` haelt `kill_verlauf` exklusiv bis zum Commit. Solange warten jedes
--     Schreiben einer Erlegung (Verlaufs-Trigger), jedes Loeschen einer Erlegung (CASCADE) und jedes Lesen des Verlaufs.
--     Apply deshalb NUR bei 0 laufenden Jagden und 0 laufenden Treiben, unmittelbar davor gemessen.
--   * Alte Builds kennen `treiben_start` nicht und zeigen es als „geaendert" (Rueckfall in `verlaufText`), ohne den
--     Zusatz „vorher ohne Treiben". 178 deshalb am Tag des Builds, nicht Tage davor.
--
-- APPLY
--   psql -X -v ON_ERROR_STOP=1 -c "set lock_timeout = '5s'" -c "set statement_timeout = '60s'" -f 178_verlauf_treibenstart.sql
--   (Session-Pooler), Registrierung in supabase_migrations.schema_migrations von Hand.

begin;
set local lock_timeout = '5s';

-- 1. Der Backfill markiert seine Aenderungen (056, Live-Text bis auf die zwei set_config-Zeilen).
create or replace function public.backfill_kills_on_drive_start()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  perform set_config('kill_verlauf.quelle', 'treiben_start', true);
  update public.kills
     set drive_id = new.id
   where hunt_id = new.hunt_id
     and drive_id is null
     and kontrolle is null
     and coalesce(erlegt_am, created_at) >= new.started_at - interval '30 minutes'
     and coalesce(erlegt_am, created_at) <= new.started_at;
  perform set_config('kill_verlauf.quelle', '', true);
  return new;
end;
$function$;

-- 2. Verlaufs-Trigger (Live-Text = 165), nur die Zuweisung im letzten elsif-Zweig neu.
create or replace function public.kill_verlauf_schreiben()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_ereignis text;
  v_von      uuid;
  v_grund    text;
  v_rolle    text;
begin
  if tg_op = 'INSERT' then
    v_von := new.reporter_id;
    v_ereignis := case
                    when new.status = 'wounded' then 'nachsuche'
                    when new.kontrolle = 'eingetragen' then 'eingetragen'
                    else 'gemeldet'
                  end;
  else
    v_von := auth.uid();
    if old.kontrolle in ('doppelt', 'fehlmeldung')
       and coalesce(new.kontrolle, '') not in ('doppelt', 'fehlmeldung') then
      v_ereignis := 'zurueck';
    -- 165 (CN-584): Nachsuche gefunden -- vor dem Kontroll-Zweig, damit
    -- auch das „gefunden" der Leitung (das zugleich bestaetigt) so heisst; der
    -- Melder-Weg aendert `kontrolle_am` nicht und kaeme sonst als `geaendert`.
    elsif old.status = 'wounded' and new.status = 'harvested' then
      v_ereignis := 'gefunden';
    elsif new.kontrolle_am is distinct from old.kontrolle_am then
      v_ereignis := case new.kontrolle
                      when 'bestaetigt'  then 'bestaetigt'
                      when 'korrigiert'  then 'geaendert'
                      when 'doppelt'     then 'aus_strecke'
                      when 'fehlmeldung' then 'aus_strecke'
                    end;
      if v_ereignis = 'aus_strecke' then
        v_grund := new.kontrolle;
      end if;
    elsif (new.wildart_id, new.wild_art, new.geschlecht, new.status, new.drive_id)
            is distinct from
          (old.wildart_id, old.wild_art, old.geschlecht, old.status, old.drive_id)
       or new.position is distinct from old.position then
      -- 178 (CN-642): die Uebernahme durch den Backfill beim Start oder
      -- Wiedereroeffnen eines Treibens ist keine Aenderung durch den Starter.
      v_ereignis := case
                      when current_setting('kill_verlauf.quelle', true) = 'treiben_start'
                       and old.drive_id is null and new.drive_id is not null
                      then 'treiben_start'
                      else 'geaendert'
                    end;
    end if;

    if v_ereignis is null then
      return null;
    end if;
  end if;

  -- Rolle zum Zeitpunkt (Schnappschuss). Jagdleiter vor Ersteller: so
  -- heisst die Rolle, die der Ersteller in seiner Jagd fast immer traegt.
  -- 156 (CN-507): kein 'revierbesitzer' mehr -- der Besitzer bekommt die
  -- Rolle seiner Teilnahme.
  select case
           when v_von is null then null
           when t.role = 'jagdleiter' then 'jagdleiter'
           when h.creator_id = v_von then 'ersteller'
           when 'gruppenleiter' = any (t.tags) then 'gruppenleiter'
           when t.role = 'treiber' then 'treiber'
           when t.id is not null then 'schuetze'
         end
    into v_rolle
    from public.hunts h
    left join public.hunt_participants t on t.hunt_id = h.id and t.user_id = v_von
   where h.id = new.hunt_id;

  insert into public.kill_verlauf (kill_id, ereignis, von, von_rolle, vorher, nachher, grund)
  values (new.id, v_ereignis, v_von, v_rolle,
          case when tg_op = 'UPDATE' then public.kill_stand(old) end,
          public.kill_stand(new),
          v_grund);

  return null;
end;
$function$;

-- 3. CHECK um 'treiben_start' erweitert (Obermenge) -- ZULETZT, die exklusive Sperre haelt so nur bis zum Commit.
alter table public.kill_verlauf
  drop constraint kill_verlauf_ereignis_wert,
  add constraint kill_verlauf_ereignis_wert check (ereignis = any (array[
    'gemeldet', 'eingetragen', 'nachsuche', 'geaendert', 'bestaetigt', 'aus_strecke', 'zurueck', 'gefunden',
    'treiben_start']));

-- 4. Tabellenkommentar nachgezogen.
comment on table public.kill_verlauf is
  '152/165/178: Verlauf je Erlegung (gemeldet, eingetragen, nachsuche, geaendert, bestaetigt, aus_strecke, zurueck, gefunden, treiben_start). Nur anhaengen, einziger Schreiber trg_kills_verlauf. treiben_start: der Backfill beim Start oder Wiedereroeffnen eines Treibens (von = wer startete). vorher/nachher: Schnappschuss (Art, Name nur bei Katalogarten, Geschlecht, Status, Treiben samt Name, Ort, Kontrolle).';

commit;
