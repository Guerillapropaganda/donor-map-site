---
title: "ADR-0031: Organizing Map App (Menifee pilot)"
type: adr
status: accepted
date: 2026-12-20
last-amended: 2026-12-20
relates-to: 0002, 0009, 0017, 0021, 0029, 0030
amends: null
---

# ADR-0031: Organizing Map App (Menifee pilot)

## Status

**Accepted 2026-12-20 by David.** Phase 0 and Phase 1 shipped the same day. The voter-file application (Phase 4 prerequisite) is explicitly deferred by David: *"let's skip the application. That can be done at a later date."*

## Context

David asked for an interactive geographic tool that works on a computer now and on a phone later: "like Google Maps but for data," tracking where people are, where money moves, and the information that helps organizing work such as door knocking and walking blocks. The first cut, a three-layer map of Menifee (streets, aerial imagery, hot zones), shipped 2026-12-20 as `prototype/menifee-map.html` with an offline build script.

The Donor Map today is a static site plus a private ops app. Nothing in it is geographic. The vault holds the money data (FEC, Cal-Access, USASpending, IRS 990) and the FEC individual file carries a ZIP on every row, so the raw material for a money layer already exists. Everything else (Census, elections, environment, housing) is new input.

Two constraints shape the design. First, Rule 3: the project is in a CSV-only phase, so every layer must arrive as a downloaded file, never a live API call from our code. Second, the legal line between aggregate and individual data, which decides what can ever appear on the public site.

## Options considered

1. **Grow the Menifee prototype into the app.** Keep the page, drive it from a layer catalog, add overlays, then swap in a stronger map engine and an installable shell. Reuses the data work already done.
2. **Start a standalone application** in a new top-level folder with its own build. Cleaner separation, slower to first use, duplicates the data pipeline.
3. **Adopt an existing open-source canvassing tool** and feed it our layers. Fastest door-knocker, but it dictates the design and the data model and gives up the "map for data" idea.

## Decision

**Option 1.** The organizing map is built by growing the Menifee prototype, in phases, under these rules:

### Legal classes (binding on every layer)

Every layer in the catalog declares a `use_class`:

- **public-aggregate.** Area statistics, nobody identified (Census, CalEnviroScreen, precinct totals, FEC and Cal-Access summed by ZIP). May render on the public site once the usual publication gate (Rule 10) passes.
- **public-record-entity.** Named organizations or committees from public filings, no private individuals (mobile home parks, HUD properties, named recipient committees). Public site OK. Rule 13 URL verification applies to any citation.
- **restricted-individual.** Individual people at addresses. Login-only, never on the public site, never in this repository or the public build, held only under the source's own use terms. **Not built in this phase.**

Two specific prohibitions follow from federal and state law and are enforced in the catalog notes and in review:

- FEC contributor records are aggregated by ZIP only. They are never used to build a door list or any contact list (52 U.S.C. 30111(a)(4), the sale-or-use restriction).
- The California voter file (Elections Code 2194) is the only lawful source of names at doors. It requires an application for political, journalistic, scholarly or governmental use, and it cannot be reposted. Obtaining it is deferred; using it needs a separate ADR covering storage, auth (ADR-0009) and retention.

### Layer catalog

`data/map-layers.json` is the single list of geographies, statistical layers and overlays: source, license, expected file name under `data/bulk/geography/`, join rule, field map, status and use class. It is configuration, not a canonical fact store, so the new-data-store checklist does not apply to it. `scripts/build-menifee-geography.cjs` reads the catalog; the page renders whatever the build emits. Adding a layer means adding a catalog entry and dropping a file. No code change.

If zone statistics are ever promoted to a canonical store (for example to feed profiles), that store goes through `content/Checklists/new-data-store.md` and its own ADR.

### Data movement

No code fetches. David downloads each file (the catalog and README carry the pointers), the build runs offline, and the output is inlined into the prototype page. This keeps Rule 3 intact and keeps Rule 13's protection where it belongs: at the citation layer.

### Phases

- **Phase 0 (shipped 2026-12-20).** Three-layer Menifee page. Streets (OpenStreetMap), overhead (USGS NAIP), hot zones (ACS by tract and ZIP, FEC dollars by ZIP). Registered in the prototype server and ops Site Preview as draft-isolated.
- **Phase 1 (shipped 2026-12-20, this ADR).** Catalog-driven build. Four zone geographies (2020 tracts, 2010 tracts for CalEnviroScreen, ZCTAs, precincts). Statistical layers: ACS profile (8 fields), CalEnviroScreen 4.0, CDC PLACES, precinct registration and turnout, FEC by ZIP. Overlays: council districts, fire hazard zones, flood zones, mobile home parks, vote sites, bus stops, HUD housing. Page builds its geography switch, statistic dropdown (grouped) and overlay toggles from the data.
- **Phase 2 (next).** Real inputs arrive and get wired as they land. Builders still to write: Cal-Access by ZIP (from the existing derived file), parcel-ownership summarizer (absentee and LLC share per tract; owner names never leave the build machine), Menifee Form 460 aggregation (developer-money share goes through Rule 14 Tier 2 class-tag application), schools by nearest-school FRPM.
- **Phase 3.** Installable shell. Replace Leaflet with MapLibre GL for vector tiles and smooth mobile interaction, add a web-app manifest and service worker so the page installs to a phone home screen and works offline, add GPS "where am I." Same code on desktop and phone. App-store wrapping (Capacitor) only if David wants store listing.
- **Phase 4 (gated).** Organizing tools: draw a turf, get a block list, log a door, shared notes that sync. Requires the voter file (deferred), login (ADR-0009 Clerk), encrypted storage, a retention policy, and a new ADR. Nothing from Phase 4 touches the public site.

## Rationale

Option 1 keeps the data pipeline, which is the real asset, under one roof with the vault's money data, and it had a working page within a day. The catalog makes the thing David asked for ("what other data could we implement") a list he can read and extend rather than code. Declaring use classes up front means the legal question is answered per layer at the moment it is added, not discovered at publication time.

## Consequences

- New config file `data/map-layers.json`; new prototype `prototype/menifee-map.html`; new script `scripts/build-menifee-geography.cjs`; new bulk folder `data/bulk/geography/` (gitignored except README).
- Live tile hosts (tile.openstreetmap.org, basemap.nationalmap.gov, unpkg.com for Leaflet) must be allowed in the Cloudflare security headers before any public exposure. The hot-zone view has no external dependency.
- The pilot is Menifee. A second city means a second pilot block in the catalog and a `--pilot` flag on the build; the script already keys off the catalog's pilot block.
- Phase 3 adds a build dependency (MapLibre) and a service worker; that is a separate commit with its own review of the deps-staging sentinel.
- Phase 4 cannot start without the voter-file decision. Until then the app is a map for looking, not a door-knocking tool.

## Closes

- "Can we build a geographic map of Menifee with layers" (2026-12-20 session). Yes; shipped.
- "What other data could we implement" (same session). Answered by the catalog.

## Opens

- Voter-file application and the restricted-individual data ADR (deferred by David).
- Parcel-ownership summarizer once the Riverside assessor export format is in hand.
- Local campaign finance (Form 460) builder and the developer-money class tag through Rule 14.
- Cloudflare header allowlist for tile hosts, before any public route.
- Phase 3 engine swap and installable shell.
