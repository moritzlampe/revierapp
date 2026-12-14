-- 173: kirrungen_nur_leitung -- wer als Gast an einer Jagd teilnimmt, bekommt Kirrungen, Salzlecken und Wildkameras
-- des Reviers nicht mehr (CN-651). Freigabe der Regel: Moritz 14.12.2026 („ja sollen sie nicht mehr sehen und in der
-- legende gar nicht anbieten" -- fuer jede Jagdart).
-- Begruendung: quickhunt-native/docs/migrationen/173_kirrungen_nur_leitung.md
--
-- ANLASS
--   Feedback #90. `objekt_in_sicht` (141/159/161) kennt keine Ausnahme nach Objektart: bei Sicht `alles` und im
--   `umkreis` liefert der Server einem Schuetzen auch Kirrungen und Wildkameras. Eine ausgeblendete Legende allein
--   waere kein Riegel -- die Zeilen kaemen weiter aufs Geraet.
--
-- REGEL
--   `kirrung`, `salzlecke`, `wildkamera` fallen aus den Zweigen `alles` und `umkreis`. Es bleiben:
--   * die Leitung der Jagd (`sicht_stufe` = `leitung`: Ersteller, Jagdleiter) -- sieht alles;
--   * der eigene Stand -- wer an einer Kirrung eingeteilt ist, sieht genau diese (`staende_der_teilnahme`);
--   * Revierbesitzer und Scheininhaber -- ueber ihre eigenen Policies (`map_objects_owner_select`,
--     `map_objects_jes_select`), die hier nicht beruehrt sind.
--   Der Wildacker bleibt sichtbar: er dient der Orientierung und ist im Gelaende ohnehin zu sehen. Ein Gruppenleiter
--   mit Sicht `alles` zaehlt als Gast.
--
-- INHALT: genau eine Funktion, sonst Zeichen fuer Zeichen wie live (161). Keine Policy, kein Grant, keine Daten.
--   Fotos, Pruefungen und `app-photos` haengen an `map_objects` und folgen von selbst.
--
-- FALLEN
--   * Die Typliste steht nur hier. Kommt eine Objektart dazu, die Gaeste nichts angeht, gehoert sie in diese Zeile --
--     und in `NUR_LEITUNG` der App (`src/lib/map/object-categories.ts`, nur fuer die Legende).
--   * `sitz_ort_der_jagd`/`stand_ort_im_treiben` (155) rufen `objekt_in_sicht`: VOR dem Start einer Jagd ergibt ein
--     FREMDER Stand an einer Kirrung fuer einen Gast damit keinen Ort mehr. Gemessen 14.12.2026: kein Objekt dieser drei
--     Arten traegt einen Sitz oder einen Treiben-Stand.
--   * Zwei Wege bleiben bewusst offen, solange jemand an einer Kirrung SITZT: der Stern unter Freunden (166,
--     `freundes_staende`) zeigt den Stand, den der Freund selbst freigibt, und der Gruppenleiter bekommt beim
--     Fremdeintrag nach dem Start den Ort des Schuetzen (155) -- eine Meldung wird nie verhindert.
--   * Sichtproben mit Heinrich in L7 nur ueber `objekt_in_sicht(id)` -- er hat dort einen Begehungsschein (161).
--
-- SPERRE: nur die Funktion selbst, bis zum commit.

begin;

create or replace function public.objekt_in_sicht(p_object_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
  select exists (
    select 1
      from public.map_objects o
      join public.hunts h on h.district_id = o.district_id
      join public.districts d on d.id = h.district_id
      join public.hunt_participants m
        on m.hunt_id = h.id
       and m.user_id = auth.uid()
       and m.entfernt_am is null
       and (m.status = 'joined'
            or (m.status = 'left' and m.joined_at is not null))
     where o.id = p_object_id
       -- Auch hier, obwohl die Policy es prueft: sonst verriete die RPC
       -- eine Papierkorb-ID (Schlusslesung Delta D3, 130 F5).
       and o.deleted_at is null
       and (h.creator_id = d.owner_id
            or public.schein_deckt_objekt(h.creator_id, o.district_id,
                                          o.id, o.position))
       and (
             public.sicht_stufe(h.id) = 'leitung'
          or (m.status = 'joined'
              and (o.type in ('notfall_treffpunkt', 'parkplatz',
                              'treffpunkt', 'unterkunft')
                   -- 173 (CN-651): Kirrung, Salzlecke und Wildkamera gehen
                   -- Gaeste nichts an, egal wie weit ihre Sicht ist.
                   or (o.type not in ('kirrung', 'salzlecke', 'wildkamera')
                       and case public.sicht_stufe(h.id)
                        when 'alles' then
                             public.revier_offen(h.status, h.scheduled_for,
                                                 h.scheduled_until, h.map_open)
                        when 'umkreis' then
                             public.revier_offen(h.status, h.scheduled_for,
                                                 h.scheduled_until, h.map_open)
                             and public.ort_in_umkreis(h.id, o.position)
                        else false
                      end)))
          or exists (select 1
                       from public.staende_der_teilnahme(m.id) e
                      where e.objekt_id = o.id)
           )
  );
$$;

commit;
