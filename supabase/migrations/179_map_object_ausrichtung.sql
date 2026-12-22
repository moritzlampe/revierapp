-- 179: map_object_ausrichtung -- wohin ein Hochsitz schaut, wird gespeichert (CN-685).
-- Bauplan: quickhunt-native/docs/konzepte/QuickHunt_Bauplan_Revierkarte_Hochsitzbau_V1.md, E9 und Entscheidung O7 = (C).
-- Begruendung: quickhunt-native/docs/migrationen/179_map_object_ausrichtung.md
--
-- WARUM EINE EIGENE TABELLE
--   Eine Spalte in `map_objects` laese jeder Jagdgast, der den Stand sieht. Zwei Staende, die auf dieselbe Kirrung schauen,
--   verraten ihre Lage per Kreuzpeilung -- und genau die verbirgt 173 den Gaesten.
--
-- REGEL
--   * Lesen: Revierbesitzer, oder ein gueltiger Schein, der GENAU DIESES Objekt deckt (`schein_deckt_objekt`, 129/130).
--     Kein Gaestezweig. Nicht `kann_revier_pflegen`: das kennt keinen Bereichs- oder Standschein.
--   * Schreiben: `kann_kartenobjekt_verwalten` (wie Bearbeiten und Verschieben), das Objekt lebt, und es liegt in der
--     angegebenen Revier-ID.
--   * Entfernen heisst `grad = null`. Es gibt kein DELETE fuer Clients.
--
-- INHALT: eine Tabelle, drei Policies, ein `updated_at`-Trigger mit der vorhandenen Funktion. Keine neue Funktion, nichts an
--   `map_objects`, keine Daten, nicht in Realtime.
--
-- FALLEN
--   * In den Unterabfragen heisst `district_id` ohne Tabellennamen `map_objects.district_id`. Die Revier-Schranke verglich
--     dann die Spalte mit sich selbst und waere immer wahr -- deshalb steht der Tabellenname ueberall davor.
--   * Die Policies lesen `map_objects` mit den Rechten des Aufrufers. Wer dort die Lese-Policies aendert, aendert sie hier
--     mit; enger werden kann es dadurch, weiter nicht.
--   * Der Primaerschluessel ist die Objekt-ID allein. Mit (Objekt, Revier) waere die Tabelle fuer PostgREST eine
--     Zuordnungstabelle und braeche jede Einbettung zwischen `map_objects` und `districts` (PGRST201, 154).
--   * Zieht ein Objekt in ein anderes Revier um, bleibt hier die alte Revier-ID stehen. Gelesen wird nach dem Objekt, also
--     richtig; das naechste Speichern zieht sie nach. Wird vorher das alte Revier geloescht, ist die Ausrichtung weg, das
--     Objekt nicht. Kein Client haengt Objekte heute um.
--   * Deadlock moeglich, hingenommen: das ERSTE Speichern an einem Objekt sperrt Objekt, dann Revier; Kontoloeschung (132/166)
--     und direktes Revier-Loeschen (PWA) sperren umgekehrt. Treffen kann es jeden, der in diesem Moment speichert. Postgres
--     bricht einen der beiden Vorgaenge ganz ab (40P01), es bleibt nichts halb.
--   * Die Policies haengen an `schein_deckt_objekt` und `kann_kartenobjekt_verwalten`. Wer eine davon weitet, weitet Lesen
--     oder Schreiben hier mit.
--   * Objekte ohne Revier tragen keine Ausrichtung (`district_id` ist Pflicht).
--   * Kein Personenbezug: wer gespeichert hat, steht nicht da. Kommt je eine solche Spalte dazu, braucht 132 eine Zeile.
--
-- SPERRE: die zwei Fremdschluessel sperren `map_objects` und `districts` bis zum commit gegen Schreiben, nicht gegen Lesen.
--   Nur bei 0 laufenden Jagden anwenden.

begin;

-- Lieber abbrechen als warten: hinter einer wartenden Sperre stauen sich alle Schreiber der Karte.
set local lock_timeout = '5s';

create table public.map_object_ausrichtung (
  map_object_id uuid primary key references public.map_objects (id) on delete cascade,
  district_id   uuid not null references public.districts (id) on delete cascade,
  -- Grad gegen Norden, im Uhrzeigersinn. null = keine Ausrichtung.
  grad          smallint check (grad between 0 and 359),
  updated_at    timestamptz not null default now()
);

-- Fuer die Kaskade beim Loeschen eines Reviers; die Karte liest nach Objekt-ID.
create index map_object_ausrichtung_district_idx on public.map_object_ausrichtung (district_id);

comment on table public.map_object_ausrichtung is
  'Wohin ein Hochsitz schaut (179). Lesen nur Revierbesitzer und deckende Scheine, NIE Jagdgaeste: zwei Ausrichtungen '
  'verraten die Lage einer Kirrung (173). Vor einer Anzeige auf der Jagdkarte braucht es einen eigenen Plan.';

create trigger trg_map_object_ausrichtung_updated
  before update on public.map_object_ausrichtung
  for each row execute function public.update_updated_at();

alter table public.map_object_ausrichtung enable row level security;

-- Supabase vergibt auf neue Tabellen alles an alle drei Rollen. `anon` behaelt SELECT und bekommt 0 Zeilen statt 42501.
-- `updated_at` darf kein Client schreiben.
revoke all on table public.map_object_ausrichtung from public, anon, authenticated, service_role;
grant select on table public.map_object_ausrichtung to anon, authenticated;
grant insert (map_object_id, district_id, grad), update (map_object_id, district_id, grad)
  on table public.map_object_ausrichtung to authenticated;

create policy map_object_ausrichtung_select on public.map_object_ausrichtung
  for select to authenticated
  using (exists (
    select 1 from public.map_objects o
     where o.id = map_object_ausrichtung.map_object_id
       and o.deleted_at is null
       and (exists (select 1 from public.districts d
                     where d.id = o.district_id and d.owner_id = auth.uid())
            or public.schein_deckt_objekt(o.district_id, o.id, o.position))
  ));

create policy map_object_ausrichtung_insert on public.map_object_ausrichtung
  for insert to authenticated
  with check (
    public.kann_kartenobjekt_verwalten(map_object_ausrichtung.map_object_id)
    and exists (select 1 from public.map_objects o
                 where o.id = map_object_ausrichtung.map_object_id
                   and o.district_id = map_object_ausrichtung.district_id
                   and o.deleted_at is null)
  );

-- `using` ohne Revier-Schranke: nach einem Umzug muss die alte Zeile aenderbar sein, `with check` verlangt die neue ID.
create policy map_object_ausrichtung_update on public.map_object_ausrichtung
  for update to authenticated
  using (
    public.kann_kartenobjekt_verwalten(map_object_ausrichtung.map_object_id)
    and exists (select 1 from public.map_objects o
                 where o.id = map_object_ausrichtung.map_object_id
                   and o.deleted_at is null)
  )
  with check (
    public.kann_kartenobjekt_verwalten(map_object_ausrichtung.map_object_id)
    and exists (select 1 from public.map_objects o
                 where o.id = map_object_ausrichtung.map_object_id
                   and o.district_id = map_object_ausrichtung.district_id
                   and o.deleted_at is null)
  );

commit;
