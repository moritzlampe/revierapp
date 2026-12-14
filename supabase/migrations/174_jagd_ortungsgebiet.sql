-- 174: jagd_ortungsgebiet -- das Gebiet, ausserhalb dessen die App keinen Standort teilt (CN-657).
-- Freigabe der Regel: Moritz 14.12.2026 (bis 2 km ums Revier, ohne bekannte Grenze erst nach einem Ja).
-- Begruendung: quickhunt-native/docs/migrationen/174_jagd_ortungsgebiet.md
--
-- ANLASS
--   Die App muss je Fix entscheiden, ob er in der Naehe des Jagdgebiets liegt. Aus der Tabelle `zones` kann sie das nicht:
--   Treiber und Schuetzen mit enger Sicht bekommen dort still 0 Zeilen (141/161), Scheininhaber nur die Zonen ihres
--   Scheins. Fuer sie haette die Regel nie gegriffen.
--
-- ANTWORT (jsonb)
--   {"art":"flaechen","flaechen":[<GeoJSON Polygon, nur aeusserer Ring>, ...]}  Grenze UND Zonen vereinigt, vereinfacht
--   {"art":"keins"}                                                              freie Jagd, oder nichts eingezeichnet
--   {"art":"frei"}                                                               Einzeljagd
--   null                                                                         nicht beigetreten, Jagd zu Ende, gibt es nicht
--   `null` sagt absichtlich nicht, welcher der drei Faelle es ist.
--
-- WER
--   Wer `joined` ist, gleich welcher Rolle und Sicht. Zonen nur, wenn der Ersteller der Jagd der Besitzer des Reviers ist
--   (Bedingung aus 161): ein Scheininhaber liest sonst ueber eine selbst angelegte Jagd fremde Zonen. In einer solchen
--   Jagd ohne Grenze lautet die Antwort `keins`, obwohl es Zonen gibt -- die App fragt dann "kennt keine Reviergrenze".
--
-- PREIS (bewusst, Bauplan E2)
--   Jeder Beigetretene kann den groben Umriss der Zonen lesen, auch vor dem Jagdtag und bei Sicht `eigener`. Die Grenze
--   liest er heute schon (`is_hunt_participant_of_district`). Namen, Farben und Anzahl der Zonen verraet sie nicht.
--
-- FALLEN
--   * 0.001 Grad sind in Nord-Sued rund 111 m, in Ost-West rund 68 m. Die App rechnet 2 km dazu; die Abweichung spielt
--     keine Rolle. `st_simplifypreservetopology`, NICHT `st_simplify`: das laesst kleine Flaechen verschwinden.
--   * Die Form nie ausmessen oder anzeigen -- dafuer gibt es `districts.boundary` und `zones.polygon`.
--   * Loecher fallen weg (nur der aeussere Ring): wer in einem Loch steht, ist im Gebiet.
--
-- SPERRE: keine. Eine neue Funktion, keine Tabelle, keine Policy, keine Daten.

begin;

create function public.jagd_ortungsgebiet(p_hunt_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
  select case
           when h.kind = 'solo' then jsonb_build_object('art', 'frei')
           when g.flaechen is null then jsonb_build_object('art', 'keins')
           else jsonb_build_object('art', 'flaechen', 'flaechen', g.flaechen)
         end
    from public.hunts h
    join public.hunt_participants m
      on m.hunt_id = h.id
     and m.user_id = auth.uid()
     and m.status = 'joined'
     and m.entfernt_am is null
    cross join lateral (
      select jsonb_agg(st_asgeojson(st_makepolygon(st_exteriorring(t.geom)), 5)::jsonb) as flaechen
        from st_dump(st_simplifypreservetopology((
               select st_union(st_makevalid(f.geom))
                 from (select d.boundary as geom
                         from public.districts d
                        where d.id = h.district_id
                       union all
                       select z.polygon
                         from public.zones z
                         join public.districts d on d.id = z.district_id
                        where z.district_id = h.district_id
                          and d.owner_id = h.creator_id) f
             ), 0.001)) t
       -- `st_makevalid` kann neben Flaechen auch Linien liefern.
       where geometrytype(t.geom) = 'POLYGON'
         and not st_isempty(t.geom)
    ) g
   where h.id = p_hunt_id
     and h.status not in ('completed', 'auto_completed');
$$;

revoke all on function public.jagd_ortungsgebiet(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.jagd_ortungsgebiet(uuid) to authenticated;

commit;
