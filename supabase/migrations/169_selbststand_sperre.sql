-- 169: stand_hier_setzen -- die 5-Minuten-Sperre (zu_oft) nur noch bei eingeschraenkter Sicht (CN-591).
-- Freigabe Moritz 01.12.2026 („ja so in ordnung"). Bauplan: quickhunt-native/docs/konzepte/
-- QuickHunt_Bauplan_Selbststand_Korrektur_V1.md (E1). Begruendung: docs/migrationen/169_selbststand_sperre.md
--
-- ANLASS (gemessen, Jagd 30.11.2026)
--   Ein Schuetze setzte seinen Selbststand 2,8 km daneben; acht Korrekturen in drei Minuten lehnte die RPC
--   mit zu_oft ab. Die Sperre (164, E1-6) soll verhindern, dass jemand seinen Umkreis-Mittelpunkt durchs
--   Revier faehrt und so Nachbarn abfragt. Bei Sicht „alles" gibt es nichts abzufahren -- 14 von 14
--   Gruppenjagden stehen auf „alles".
--
-- INHALT
--   Eine Bedingung mehr vor zu_oft: sicht_stufe(p_hunt) nicht in (alles, leitung). Sonst wortgleich zu 164
--   (der Rumpf wird gegen den md5 der Produktion gehalten). Der Anker wird weiter gefuehrt: engt die Leitung
--   die Sicht mitten in der Jagd ein, gilt die Sperre ab dem letzten Anker.
--   `coalesce(…, 'eigener')`: eine unbekannte Stufe sperrt (NULL in NOT IN liesse sonst durch).
--
-- SPERRE: CREATE OR REPLACE FUNCTION nimmt keine Tabellensperre. Trotzdem nur bei 0 laufenden Jagden.

begin;

do $$
begin
  if (select md5(p.prosrc) from pg_proc p
       where p.oid = 'public.stand_hier_setzen(uuid,uuid,double precision,double precision,timestamptz)'::regprocedure)
     is distinct from '0e91bf53f46a287f867beb26eb382c13' then
    raise exception '169: stand_hier_setzen ist nicht der Stand aus 164 -- Rumpf neu ziehen';
  end if;
end $$;

create or replace function public.stand_hier_setzen(
  p_auftrag     uuid,
  p_hunt        uuid,
  p_lat         double precision,
  p_lng         double precision,
  p_gesendet_am timestamptz
)
returns table (sitz_id uuid, sitz_name text, art text)
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_ich        uuid := auth.uid();
  v_status     public.hunt_status;
  v_kind       text;
  v_gesichert  timestamptz;
  v_teilnahme  uuid;
  v_rolle      text;
  v_tags       text[];
  v_treiben    uuid;
  v_alt        public.hunt_seat_assignments%rowtype;
  v_hat_alt    boolean := false;
  v_eigen      boolean;  -- eigene Zeile ist mein Selbststand
  v_belegt     boolean;
  v_ort        geography;
  v_anker_lat  double precision;
  v_anker_lng  double precision;
  v_anker_am   timestamptz;
  v_name       text;
  v_id         uuid;
  v_art        text;
  v_stempel    timestamptz;
  v_constraint text;
begin
  -- auth.uid() NULL faellt unten durch die Teilnahme-Pruefung (keine_teilnahme).
  if p_auftrag is null or p_gesendet_am is null or not isfinite(p_gesendet_am) then
    raise exception 'auftrag_ungueltig' using errcode = '22023';
  end if;
  v_stempel := least(p_gesendet_am, now());  -- nie in der Zukunft speichern (s. veraltet)
  -- NaN faellt durch `between` (NaN ist in Postgres groesser als jede Zahl),
  -- ebenso +-Infinity.
  if p_lat is null or p_lng is null
     or not (p_lat between -90 and 90) or not (p_lng between -180 and 180) then
    raise exception 'koordinaten_ungueltig' using errcode = '22023';
  end if;

  -- Erst beteiligt, dann sperren (163, Bauregel 152).
  if not exists (select 1 from public.hunt_participants hp
                  where hp.hunt_id = p_hunt and hp.user_id = v_ich
                    and hp.status = 'joined' and hp.entfernt_am is null) then
    raise exception 'keine_teilnahme' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('cn566:' || p_hunt::text, 0));

  -- E1-2 Wiederholung: irgendeine Sitzzeile der Jagd traegt diesen Auftrag —
  -- auch nach einer Uebernahme durch die Leitung. Nichts schreiben.
  select s.id, s.seat_name into v_id, v_name
    from public.hunt_seat_assignments s
   where s.hunt_id = p_hunt
     and s.auftrag_id = p_auftrag
     and s.gesetzt_von = v_ich;
  if found then
    return query select v_id, v_name, 'wiederholt'::text;
    return;
  end if;

  -- E1-2 aelterer Auftrag (Codex 164 P4): verglichen mit dem juengsten Auftrag
  -- ueber ALLE Zeilen, die ich in dieser Jagd gesetzt habe — auch eine
  -- ersetzte oder von der Leitung uebernommene. Sonst legte ein spaet
  -- wiederholter alter Auftrag nach einer Uebernahme einen neuen Stand an.
  -- Gespeichert wird hoechstens die Serverzeit (v_stempel, s. unten): ein
  -- Stempel aus der Zukunft (vorgehende Geraeteuhr) blockierte sonst nach der
  -- Uhrkorrektur jeden Auftrag (Codex 164 S9, Delta 5, Schlusslesung B4).
  -- Preis: auf einem Geraet, dessen Uhr vorgeht, gibt es keinen Schutz gegen
  -- Reihenfolge-Vertauschung.
  if p_gesendet_am < (select max(s.auftrag_am)
                        from public.hunt_seat_assignments s
                       where s.hunt_id = p_hunt
                         and s.gesetzt_von = v_ich) then
    raise exception 'veraltet' using errcode = 'P0001';
  end if;

  select h.status, h.kind::text, h.gesichert_am
    into v_status, v_kind, v_gesichert
    from public.hunts h
   where h.id = p_hunt
     for share;
  if v_status is distinct from 'active' or v_gesichert is not null then
    raise exception 'beendet' using errcode = 'P0001';
  end if;
  if v_kind is distinct from 'group' then
    raise exception 'keine_gruppenjagd' using errcode = 'P0001';
  end if;

  select hp.id, hp.role::text, coalesce(hp.tags, '{}')
    into v_teilnahme, v_rolle, v_tags
    from public.hunt_participants hp
   where hp.hunt_id = p_hunt and hp.user_id = v_ich
     and hp.status = 'joined' and hp.entfernt_am is null
     for no key update;
  if not found then
    raise exception 'keine_teilnahme' using errcode = '42501';
  end if;
  if v_rolle is distinct from 'schuetze' or 'hundefuehrer' = any (v_tags) then
    raise exception 'nicht_schuetze' using errcode = 'P0001';
  end if;

  -- Bezug-Sperre der eigenen Teilnahme, BEVOR eine Sitzzeile gesperrt wird
  -- (Codex 164 P3, Delta 3, Runde 3 B1, Schlusslesung B2). Jeder Upsert des
  -- eigenen Geraets nimmt dieselbe Sperre im BEFORE-INSERT-Trigger (Abschnitt
  -- 9) — also bevor er Zeile, Primaerschluessel oder FK-Sperren haelt — und
  -- wartet auf uns; wir warten nie auf ihn. Das Bezug-DELETE selbst steht am
  -- Ende, NACH der Sitzsperre: in derselben Richtung wie die Kaskade
  -- Sitz → Bezug, wenn die Leitung den Stand loescht (Schlusslesung Delta F2;
  -- vorgezogen ergab es mit diesem Loeschen einen Zyklus).
  perform pg_advisory_xact_lock(hashtextextended('bezug:' || v_teilnahme::text, 0));

  -- E1-4 Wirksamer Stand wie der Client (assignment.ts: treibenInKraft,
  -- effectiveStand, buildHuntSeating).
  -- (a) Treiben in Kraft: das laufende; laeuft keins und gibt es genau eins,
  --     das noch geplant ist, dann dieses.
  select d.id into v_treiben
    from public.hunt_drives d
   where d.hunt_id = p_hunt and d.status = 'active'
   limit 1;
  if v_treiben is null
     and (select count(*) from public.hunt_drives d where d.hunt_id = p_hunt) = 1 then
    select d.id into v_treiben
      from public.hunt_drives d
     where d.hunt_id = p_hunt and d.status = 'pending';
  end if;
  if v_treiben is not null and exists (
       select 1 from public.hunt_drive_stands ds
        where ds.drive_id = v_treiben and ds.participant_id = v_teilnahme) then
    raise exception 'eingeteilt' using errcode = 'P0001';
  end if;

  -- (b) Eigene Sitzzeile. UNIQUE (hunt_id, user_id): hoechstens eine.
  -- FOR NO KEY UPDATE, nicht FOR UPDATE (Codex 164 P3): FK-Pruefungen (KEY
  -- SHARE) von Bezuegen UND Treiben-Verweisen warten nicht auf uns; andere
  -- Schreiber der Zeile schon. Beim Ersetzen hebt `user_id = NULL` die Sperre
  -- auf eine volle (UNIQUE-Spalte) — der Zyklus mit dem eigenen Bezug ist
  -- trotzdem zu, weil jeder Bezug-INSERT dieser Teilnahme an der Bezug-Sperre
  -- oben wartet, bevor er etwas haelt (Schlusslesung Delta 2, F3).
  select s.* into v_alt
    from public.hunt_seat_assignments s
   where s.hunt_id = p_hunt and s.user_id = v_ich
     for no key update;
  v_hat_alt := found;
  -- Mein Selbststand: von mir gesetzt UND noch ein Ad-hoc-Stand ohne Objekt
  -- (hat die Leitung die Zeile auf ein Kartenobjekt umgestellt, ist es ihre).
  -- `is not distinct from`, nicht `=`: bei gesetzt_von NULL (Leitungszeile)
  -- muss v_eigen false sein, nicht NULL — sonst faellt `not v_eigen` unten aus.
  v_eigen := v_hat_alt and v_alt.gesetzt_von is not distinct from v_ich
             and v_alt.seat_type = 'adhoc' and v_alt.seat_id is null;

  if v_hat_alt
     and not v_eigen
     and ((v_alt.seat_type = 'assigned' and v_alt.seat_id is not null)
          or (v_alt.seat_type = 'adhoc'
              and v_alt.position_lat is not null and v_alt.position_lng is not null)) then
    -- Zaehlt (positiv wie buildHuntSeating) und ist nicht mein Selbststand.
    raise exception 'eingeteilt' using errcode = 'P0001';
  end if;

  v_ort := st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography;

  -- Anker (E1-6): ein Umzug weiter als 50 m vom Anker hoechstens alle 5 min --
  -- seit 169 nur bei eingeschraenkter Sicht, s. unten.
  -- Gilt fuer Verschieben UND Ersetzen, damit eine Fremdbelegung den Riegel
  -- nicht umgeht. Ohne eigenen Selbststand: neuer Anker.
  v_anker_lat := p_lat;
  v_anker_lng := p_lng;
  v_anker_am  := now();
  if v_eigen
     and v_alt.anker_lat is not null and v_alt.anker_lng is not null then
    if st_distance(v_ort,
                   st_setsrid(st_makepoint(v_alt.anker_lng, v_alt.anker_lat), 4326)::geography)
       > 50 then
      -- 169 (CN-591): die Sperre gilt dem Abfahren des Umkreis-Mittelpunkts. Wer
      -- ohnehin alles sieht, faehrt nichts ab -- ihn hinderte sie nur daran,
      -- einen Fehltipp zu berichtigen (30.11.2026: acht Versuche, 2,8 km daneben).
      if v_alt.anker_am is not null and v_alt.anker_am > now() - interval '5 minutes'
         and coalesce(public.sicht_stufe(p_hunt), 'eigener') not in ('alles', 'leitung') then
        raise exception 'zu_oft' using errcode = 'P0001';
      end if;
    else
      v_anker_lat := v_alt.anker_lat;
      v_anker_lng := v_alt.anker_lng;
      v_anker_am  := v_alt.anker_am;
    end if;
  end if;

  if v_eigen then
    -- E1-6 Eigener Selbststand: von anderen belegt? Eine Einteilung in
    -- IRGENDEINEM Treiben mit fremder Teilnahme oder ein fremder Bezug.
    v_belegt := exists (select 1 from public.hunt_drive_stands ds
                         where ds.seat_assignment_id = v_alt.id
                           and ds.participant_id is not null
                           and ds.participant_id <> v_teilnahme)
             or exists (select 1 from public.hunt_stand_bezug b
                         where b.seat_assignment_id = v_alt.id
                           and b.participant_id <> v_teilnahme);
    if v_belegt then
      -- Freimachen: bleibt als Stand stehen, ist aber nicht mehr meiner.
      update public.hunt_seat_assignments set user_id = null where id = v_alt.id;
      v_art := 'ersetzt';
    else
      update public.hunt_seat_assignments
         set position_lat = p_lat, position_lng = p_lng,
             auftrag_id = p_auftrag, auftrag_am = v_stempel,
             anker_lat = v_anker_lat, anker_lng = v_anker_lng, anker_am = v_anker_am
       where id = v_alt.id;
      v_id   := v_alt.id;
      v_name := v_alt.seat_name;
      v_art  := 'verschoben';
    end if;
  end if;

  if v_id is null then
    -- E1-7 Name „Stand N" ueber alle Sitzzeilen der Jagd, unter dem Lock.
    -- Doppelte Namen mit dem Leitungs-Client/PWA (ohne Lock) sind hingenommen.
    select 'Stand ' || (coalesce(max(substring(s.seat_name from '^Stand ([0-9]{1,4})$')::int), 0) + 1)
      into v_name
      from public.hunt_seat_assignments s
     where s.hunt_id = p_hunt
       and s.seat_name ~ '^Stand [0-9]{1,4}$';

    if v_hat_alt and v_art is null then
      -- E1-5 Eigene Zeile, die nicht zaehlt (free_pos, adhoc ohne Ort,
      -- assigned ohne seat_id): umwandeln statt anlegen (sonst 23505 an
      -- UNIQUE (hunt_id, user_id)).
      update public.hunt_seat_assignments
         set seat_type = 'adhoc', seat_id = null, seat_name = v_name,
             position_lat = p_lat, position_lng = p_lng,
             gesetzt_von = v_ich, auftrag_id = p_auftrag, auftrag_am = v_stempel,
             anker_lat = v_anker_lat, anker_lng = v_anker_lng, anker_am = v_anker_am
       where id = v_alt.id;
      v_id  := v_alt.id;
      v_art := 'umgewandelt';
    else
      -- Codex 164 P5: die Leitung (PWA, ohne Advisory-Lock) kann mich im selben
      -- Augenblick einem Sitz zuweisen — dann trifft das INSERT UNIQUE
      -- (hunt_id, user_id). Das ist „eingeteilt", kein Serverfehler.
      begin
        insert into public.hunt_seat_assignments
          (hunt_id, user_id, seat_id, seat_type, seat_name, position_lat, position_lng,
           gesetzt_von, auftrag_id, auftrag_am, anker_lat, anker_lng, anker_am)
        values
          (p_hunt, v_ich, null, 'adhoc', v_name, p_lat, p_lng,
           v_ich, p_auftrag, v_stempel, v_anker_lat, v_anker_lng, v_anker_am)
        returning id into v_id;
      exception when unique_violation then
        -- Nur dieser Schluessel ist „eingeteilt" (Codex Delta 2); alles andere laut.
        get stacked diagnostics v_constraint = constraint_name;
        if v_constraint = 'hunt_seat_assignments_hunt_id_user_id_key' then
          raise exception 'eingeteilt' using errcode = 'P0001';
        end if;
        raise;
      end;
      v_art := coalesce(v_art, 'neu');
    end if;
  end if;

  -- E1-8 Bezug: loeschen, dann neu (DELETE + INSERT, damit jedes Geraet ein
  -- Ereignis bekommt — das DELETE geht ungefiltert an alle). Ein 23505 durch
  -- einen gleichzeitigen Upsert des eigenen Geraets (Schlusslesung B3) gibt es
  -- nicht mehr: der wartet an der Bezug-Sperre oben.
  delete from public.hunt_stand_bezug where participant_id = v_teilnahme;
  insert into public.hunt_stand_bezug (participant_id, hunt_id, seat_assignment_id, source, since)
  values (v_teilnahme, p_hunt, v_id, 'manual', now());

  return query select v_id, v_name, v_art;
end;
$$;

commit;
