-- 170: eigenes_stueck_aendern -- der Schuetze stellt Wildart, Geschlecht und Treiben an einem eigenen Stueck richtig
-- (CN-632). Freigabe des Bauplans Moritz 01.12.2026 („ja zu 1-3"). Bauplan: quickhunt-native/docs/konzepte/
-- QuickHunt_Bauplan_Strecke_Richtigstellen_V1.md (Fassung 2, E5). Begruendung:
-- quickhunt-native/docs/migrationen/170_eigenes_stueck_aendern.md
--
-- ANLASS
--   „wenn es zb kein frischling sondern ein überläufer war" (Moritz 01.12.2026). `set_kill_katalog` (096) haelt die
--   Wildart nach der Meldung fest; dem Schuetzen blieb nur loeschen und neu melden, nach Jagdende gar nichts.
--
-- INHALT: genau EINE neue Funktion. Kein Trigger, keine Policy, kein Grant an Bestehendem geaendert.
--   Recht: Melder UND Erleger bin ich, das Stueck ist unkontrolliert (`kontrolle is null`), die Jagd nicht gesichert --
--   oder ich bin Leitung. Compare-and-Swap ueber dieselben acht Felder wie `erlegung_kontrollieren` (152); die
--   Kontrollspalten bleiben unberuehrt, das Stueck bleibt fuer die Leitung offen. Enum und Trichinenpflicht leitet der
--   Server neu ab. Den Verlauf schreibt `kill_verlauf_schreiben` (`geaendert`, von = Schuetze).
--
-- FALLEN
--   * `hunts for no key update`, NICHT `for share`: `kontrolle_am` aendert sich nicht, also feuert
--     `trg_kills_activity_upd` und schreibt dieselbe Jagdzeile -- `for share` wuerde hochgestuft (165, 152 Abweichung a).
--   * Sperrfolge Erlegung -> Treiben -> Jagd wie 152. Gleichzeitiges Loeschen der JAGD laeuft andersherum und kann
--     40P01 geben (wie 152 B5), nichts halb geschrieben.
--   * Die vier Zweige der Artenfreigabe stehen jetzt an drei Stellen: `wildarten_select`, `erlegung_kontrollieren`,
--     hier. Wer eine aendert, aendert alle.
--   * „Ist = Ziel" steht VOR `gesichert`/`kontrolliert`: eine Wiederholung nach verlorener Antwort meldet so auch nach
--     Bestaetigung oder Sichern `unveraendert` statt einer Ablehnung, die der stehenden Aenderung widerspraeche.
--
-- SPERRE: CREATE FUNCTION nimmt keine Tabellensperre. Trotzdem nur bei 0 laufenden Jagden.

begin;

create function public.eigenes_stueck_aendern(p_kill uuid, p_erwartet jsonb, p_ziel jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path = public, extensions, pg_temp
as $function$
declare
  k              public.kills%rowtype;
  v_ich          uuid := auth.uid();
  v_erleger      uuid;
  v_gesichert    timestamptz;
  v_treiben_jagd uuid;
  v_enum         public.wild_art;
  v_gruppe       text;
  v_tp           boolean;
  e_wildart      uuid;
  e_wild_art     public.wild_art;
  e_geschlecht   public.geschlecht;
  e_drive        uuid;
  e_status       public.kill_status;
  e_kontrolle    text;
  e_von          uuid;
  e_stufe        text;
  z_wildart      uuid;
  z_wild_art     public.wild_art;
  z_geschlecht   public.geschlecht;
  z_drive        uuid;
  z_trichinen    boolean;
begin
  if v_ich is null then
    raise exception 'Nicht angemeldet' using errcode = '42501', hint = 'nicht_berechtigt';
  end if;
  if p_erwartet is null or jsonb_typeof(p_erwartet) <> 'object'
     or not (p_erwartet ?& array['wildart_id', 'wild_art', 'geschlecht', 'drive_id', 'status',
                                 'kontrolle', 'kontrolle_von', 'kontrolle_stufe']) then
    raise exception 'p_erwartet braucht alle acht Felder' using errcode = '22023';
  end if;
  if p_ziel is null or jsonb_typeof(p_ziel) <> 'object'
     or not (p_ziel ?& array['wildart_id', 'geschlecht', 'drive_id']) then
    raise exception 'p_ziel braucht wildart_id, geschlecht und drive_id' using errcode = '22023';
  end if;

  e_wildart    := (p_erwartet ->> 'wildart_id')::uuid;
  e_wild_art   := (p_erwartet ->> 'wild_art')::public.wild_art;
  e_geschlecht := (p_erwartet ->> 'geschlecht')::public.geschlecht;
  e_drive      := (p_erwartet ->> 'drive_id')::uuid;
  e_status     := (p_erwartet ->> 'status')::public.kill_status;
  e_kontrolle  := p_erwartet ->> 'kontrolle';
  e_von        := (p_erwartet ->> 'kontrolle_von')::uuid;
  e_stufe      := p_erwartet ->> 'kontrolle_stufe';
  z_wildart    := (p_ziel ->> 'wildart_id')::uuid;
  z_geschlecht := (p_ziel ->> 'geschlecht')::public.geschlecht;
  z_drive      := (p_ziel ->> 'drive_id')::uuid;

  -- 1. Nur mein eigenes Stueck. Fremd und „gibt es nicht" antworten gleich und sperren nichts (kein Orakel).
  select * into k from public.kills where id = p_kill and reporter_id = v_ich for no key update;
  if not found then
    return jsonb_build_object('ergebnis', 'nicht_sichtbar');
  end if;
  -- Melder eines Fremdeintrags: der Erleger ist ein anderer, der Weg ist die Kontrolle. Eine fehlende Teilnahme
  -- (kann es wegen des Fremdschluessels nicht geben) laesst `v_erleger` null -- also abgelehnt.
  if k.participant_id is not null then
    select p.user_id into v_erleger from public.hunt_participants p where p.id = k.participant_id;
    if v_erleger is distinct from v_ich then
      raise exception 'Das ist kein eigenes Stueck' using errcode = '42501', hint = 'nicht_berechtigt';
    end if;
  end if;

  z_wild_art := e_wild_art;

  -- 2. Sperrfolge Erlegung -> Treiben -> Jagd (FALLEN).
  if z_drive is not null and z_drive is distinct from k.drive_id then
    perform 1 from public.hunt_drives d where d.id = z_drive for key share;
  end if;
  select h.gesichert_am into v_gesichert from public.hunts h where h.id = k.hunt_id for no key update;

  -- 3. Ist = Ziel (Ausnahme fuer die Enum-Art nur beim Katalogwechsel, wie 152 Schritt 2).
  if (k.wildart_id, k.geschlecht, k.drive_id) is not distinct from (z_wildart, z_geschlecht, z_drive)
     and k.status is not distinct from e_status
     and (k.wild_art is not distinct from e_wild_art or z_wildart is distinct from e_wildart) then
    return jsonb_build_object('ergebnis', 'unveraendert', 'stand', public.kill_stand(k));
  end if;

  -- 4. Frist: bis „Jagd sichern", danach nur die Leitung (Stufe NACH dem Sperrwarten gelesen).
  if v_gesichert is not null and public.kontroll_stufe(k.hunt_id) is distinct from 'leitung' then
    raise exception 'Diese Jagd ist gesichert' using errcode = '42501', hint = 'gesichert';
  end if;
  -- 5. Nach der Kontrolle aendert nur noch die Kontrolle.
  if k.kontrolle is not null then
    raise exception 'Dieses Stueck ist kontrolliert' using errcode = '42501', hint = 'kontrolliert';
  end if;

  -- 6. Ist <> p_erwartet
  if (k.wildart_id, k.wild_art, k.geschlecht, k.drive_id, k.status,
      k.kontrolle, k.kontrolle_von, k.kontrolle_stufe)
       is distinct from
     (e_wildart, e_wild_art, e_geschlecht, e_drive, e_status, e_kontrolle, e_von, e_stufe) then
    return jsonb_build_object('ergebnis', 'ueberholt', 'stand', public.kill_stand(k));
  end if;

  -- 7. Art und Treiben. An einem Kachel-Stueck heisst null „Art bleibt"; an einem Katalog-Stueck findet null keine
  -- Zeile -- die Art laesst sich nicht entfernen.
  if z_wildart is distinct from k.wildart_id then
    select w.enum_wert, w.gruppe, w.trichinenpflichtig
      into v_enum, v_gruppe, v_tp
      from public.wildarten w
     where w.id = z_wildart
       and (w.besitzer_id is null
            or w.besitzer_id = v_ich
            or exists (select 1 from public.kills x
                        where x.wildart_id = w.id and x.reporter_id = v_ich)
            or exists (select 1 from public.kills x
                        where x.wildart_id = w.id
                          and x.participant_id in (select public.meine_angenommenen_teilnahmen())));
    if not found then
      raise exception 'Diese Wildart gibt es nicht oder sie ist fuer dich nicht sichtbar'
        using errcode = '42501', hint = 'art';
    end if;
    z_wild_art  := coalesce(v_enum, 'sonstiges'::public.wild_art);
    z_trichinen := coalesce(v_tp, false) or v_gruppe = 'schwarzwild';
  end if;
  if z_drive is not null and z_drive is distinct from k.drive_id then
    -- Erst hier gelesen: die Sperre haelt das Treiben, nicht seine Jagd (152, Codex Delta 2 E2).
    select d.hunt_id into v_treiben_jagd from public.hunt_drives d where d.id = z_drive;
    if not found or k.hunt_id is null or v_treiben_jagd is distinct from k.hunt_id then
      raise exception 'Das Treiben gehoert nicht zu dieser Jagd' using errcode = '42501', hint = 'treiben';
    end if;
  end if;

  update public.kills
     set wildart_id        = z_wildart,
         wild_art          = z_wild_art,
         trichinen_pflicht = coalesce(z_trichinen, trichinen_pflicht),
         geschlecht        = z_geschlecht,
         drive_id          = z_drive
   where id = p_kill
  returning * into k;

  return jsonb_build_object('ergebnis', 'ok', 'stand', public.kill_stand(k));
end;
$function$;

revoke all on function public.eigenes_stueck_aendern(uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.eigenes_stueck_aendern(uuid, jsonb, jsonb) to authenticated;

comment on function public.eigenes_stueck_aendern(uuid, jsonb, jsonb) is
  '170 (CN-632): der Schuetze stellt Wildart, Geschlecht und Treiben an einem eigenen, unkontrollierten Stueck richtig. '
  'Compare-and-Swap wie erlegung_kontrollieren; bis Jagd sichern, danach nur die Leitung.';

commit;
