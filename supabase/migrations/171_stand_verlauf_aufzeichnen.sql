-- 171: hunt_stand_verlauf -- wer im Treiben an welchem Stand eingecheckt war, wird mitgeschrieben (CN-633, Schritt 1).
-- Freigabe des Bauplans Moritz 01.12.2026 („1. ja"). Bauplan: quickhunt-native/docs/konzepte/
-- QuickHunt_Bauplan_Standverlauf_Aufzeichnen_V1.md (Fassung 3). Begruendung:
-- quickhunt-native/docs/migrationen/171_stand_verlauf_aufzeichnen.md
--
-- ANLASS
--   Nach dem Treiben ansehen, wer wo stand. `hunt_stand_bezug` traegt nur den Ist-Zustand und leert sich bei
--   „Hahn in Ruh"; was nicht mitgeschrieben ist, gibt es hinterher nicht (Polen 06.-10.12.).
--
-- INHALT: eine Tabelle, eine Triggerfunktion, ein AFTER-Trigger an `hunt_stand_bezug`. Keine Policy, kein Grant, keine
--   bestehende Funktion geaendert, kein Client-Code. Gelesen wird erst mit Schritt 2 (DEFINER-Funktion mit Sichtregeln).
--   Eine Zeile je Kante, nie ein UPDATE. Nur selbst getippte Staende (`source = 'manual'`), nur Gruppenjagden, kein
--   Personenname. Ein „aus" darf fehlen: jeder Abschnitt endet beim Lesen am naechsten Ereignis derselben Teilnahme,
--   spaetestens am Ende von Treiben bzw. Jagd.
--
-- OBERSTE REGEL: Ein- und Auschecken darf an der Aufzeichnung nie scheitern und nie auf sie warten.
--   * Rumpf in `begin ... exception when others`, keine Variablen (Initialisierer liefen ungefangen).
--   * `for key share of p skip locked`: haelt jemand die Teilnahme, fehlt der Eintrag -- ohne Warten. Damit haelt der
--     Trigger die Sperre, die seine FK-Pruefung braucht, schon selbst. Luecke: wer die Teilnahme erst aendert und DANN
--     exklusiv sperrt, laesst SKIP LOCKED doch warten (Schlusslesung F1) -- dafuer der Riegel.
--   * Riegel je Transaktion (`stand_verlauf.aus`): nach der ersten Sperre (55P03) schreibt dieselbe Transaktion nichts mehr.
--     Ohne ihn summierte sich das Netz je Zeile: „Hahn in Ruh" mit 40 Eingecheckten brach nach 8 s ab (gemessen).
--   * `lock table ... nowait`: ist die Verlaufstabelle gesperrt (Wartung, spaetere Migration), fehlt der Eintrag -- sonst
--     wartete „Hahn in Ruh" je Eingechecktem auf das Netz (Codex 171, Punkt 2).
--   * GENAU EIN Fremdschluessel (Teilnahme). Einer auf `hunts` liess den Standwechsel gegen eine gehaltene Jagdzeile in
--     den Timeout laufen und machte „Jagd beenden" zum Deadlock-Opfer (gemessen, Bauplan F1).
--   * `lock_timeout` an der Funktion ist das Netz (er gilt je ZEILE, der Riegel macht daraus hoechstens einmal 250 ms je
--     Transaktion). Ein Statement-Timeout (57014) laeuft bewusst durch -- er gehoert dem Aufrufer.
--
-- FALLEN
--   * GPS-Bezuege gehoeren NICHT hinein: eine abgeleitete Positionsaussage faellt mit der Einwilligung (Konzept
--     Standbezug L8). Wer sie aufnimmt, muss Widerruf und Kontoloeschung mitregeln.
--   * Name und Ort nur von einem Stand DIESER Jagd: den Verweis im eigenen Bezug waehlt der Client frei.
--   * `am` ist clock_timestamp(), nicht now() -- sonst traegt eine ganze Transaktion dieselbe Zeit.
--   * Die Identity-Sequenz hat eigene Standardrechte; `revoke` auf die Tabelle allein laesst nextval() offen.
--
-- SPERRE: CREATE TRIGGER und der Fremdschluessel sperren `hunt_stand_bezug` und `hunt_participants` gegen Schreiben
--   (nicht gegen Lesen) bis COMMIT. Nur bei 0 laufenden Jagden.

begin;

create table public.hunt_stand_verlauf (
  id                 bigint generated always as identity primary key,
  -- Der einzige Fremdschluessel: die Zeile geht mit der Teilnahme und ueber sie mit der Jagd.
  participant_id     uuid not null references public.hunt_participants (id) on delete cascade,
  hunt_id            uuid not null,
  am                 timestamptz not null default clock_timestamp(),
  ereignis           text not null check (ereignis in ('ein', 'aus')),
  -- Verweise OHNE Fremdschluessel: der Stand darf verschwinden, der Schnappschuss bleibt.
  map_object_id      uuid,
  seat_assignment_id uuid,
  stand_name         text,
  ort                extensions.geography(Point, 4326),
  auftrag_id         uuid,
  auftrag_am         timestamptz
);
create index hunt_stand_verlauf_teilnahme_idx on public.hunt_stand_verlauf (participant_id, id);

alter table public.hunt_stand_verlauf enable row level security;
revoke all on table public.hunt_stand_verlauf from public, anon, authenticated, service_role;
revoke all on sequence public.hunt_stand_verlauf_id_seq from public, anon, authenticated, service_role;

comment on table public.hunt_stand_verlauf is
  'Protokoll der getippten Stand-Bezuege (171): eine Zeile je Ein- und Auschecken. Nur der Trigger schreibt, niemand liest direkt.';

create function public.stand_verlauf_schreiben()
 returns trigger
 language plpgsql
 security definer
 set search_path = public, extensions, pg_temp
 set lock_timeout = '250ms'
as $function$
begin
  begin
    if current_setting('stand_verlauf.aus', true) = 'an' then
      return null;
    end if;
    lock table public.hunt_stand_verlauf in row exclusive mode nowait;
    -- Getippter Stand verlassen: geloescht, auf eine andere Teilnahme umgeschrieben oder per GPS woanders.
    if tg_op <> 'INSERT'
       and old.source = 'manual'
       and (tg_op = 'DELETE'
            or new.participant_id <> old.participant_id
            or (new.source <> 'manual'
                and (new.map_object_id is distinct from old.map_object_id
                     or new.seat_assignment_id is distinct from old.seat_assignment_id))) then
      insert into public.hunt_stand_verlauf (participant_id, hunt_id, ereignis, map_object_id, seat_assignment_id)
      select p.id, h.id, 'aus', old.map_object_id, old.seat_assignment_id
        from public.hunt_participants p
        join public.hunts h on h.id = p.hunt_id
       where p.id = old.participant_id and h.kind = 'group'
         for key share of p skip locked;
    end if;
    -- Getippter Stand bezogen. Von Stand zu Stand gibt es nur dieses „ein", es beendet den vorigen.
    if tg_op <> 'DELETE'
       and new.source = 'manual'
       and (tg_op = 'INSERT'
            or new.participant_id <> old.participant_id
            or old.source <> 'manual'
            or new.map_object_id is distinct from old.map_object_id
            or new.seat_assignment_id is distinct from old.seat_assignment_id) then
      insert into public.hunt_stand_verlauf
             (participant_id, hunt_id, ereignis, map_object_id, seat_assignment_id,
              stand_name, ort, auftrag_id, auftrag_am)
      select p.id, h.id, 'ein', new.map_object_id, new.seat_assignment_id,
             coalesce(s.seat_name, o.name),
             coalesce(case when s.position_lat between -90 and 90 and s.position_lng between -180 and 180
                           then st_setsrid(st_makepoint(s.position_lng, s.position_lat), 4326)::geography end,
                      o.position::geography),
             -- Der Auftrag gehoert dem Setzer; wer sich auf einen fremden Selbststand eincheckt, traegt ihn nicht.
             case when s.gesetzt_von = p.user_id then s.auftrag_id end,
             case when s.gesetzt_von = p.user_id then s.auftrag_am end
        from public.hunt_participants p
        join public.hunts h on h.id = p.hunt_id
        left join public.hunt_seat_assignments s on s.id = new.seat_assignment_id and s.hunt_id = h.id
        left join public.map_objects o on o.id = coalesce(new.map_object_id, s.seat_id) and o.district_id = h.district_id
       where p.id = new.participant_id and h.kind = 'group'
         for key share of p skip locked;
    end if;
  exception when others then
    if sqlstate = '55P03' then
      perform set_config('stand_verlauf.aus', 'an', true);
    end if;
    raise log 'stand_verlauf: % %', sqlstate, sqlerrm;   -- Server-Log; der Client sieht LOG bei der Vorgabe nicht
  end;
  return null;
end;
$function$;

revoke all on function public.stand_verlauf_schreiben() from public, anon, authenticated, service_role;

create trigger trg_stand_verlauf
  after insert or update or delete on public.hunt_stand_bezug
  for each row execute function public.stand_verlauf_schreiben();

commit;
