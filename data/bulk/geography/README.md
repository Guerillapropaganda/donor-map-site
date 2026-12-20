# Geography bulk inputs (organizing map, ADR-0031)

Drop files here for `scripts/build-menifee-geography.cjs`. Everything in this
folder except this README is gitignored. Nothing in the build script fetches
from the network: David downloads, the script joins.

The authoritative list of what the script expects is the layer catalog,
`data/map-layers.json`. To see it against what is on disk right now:

    node scripts/build-menifee-geography.cjs --list

Every input is optional. The script reports which it found and builds
whatever it can. The street and overhead layers of the prototype work with
none of them; the hot-zone layer needs at least one boundary file.

## File names the catalog expects

Boundaries (GeoJSON):

| file | what | source |
|---|---|---|
| `menifee-place.geojson` | city limits | Census TIGERweb Places |
| `riverside-tracts.geojson` | 2020 census tracts, Riverside County | Census TIGERweb Tracts |
| `riverside-tracts-2010.geojson` | 2010 census tracts (CalEnviroScreen 4.0 lines) | Census TIGERweb Census2010 |
| `menifee-zctas.geojson` | ZIP Code Tabulation Areas 92584-92587 | Census TIGERweb ZCTA |
| `menifee-precincts.geojson` | voting precincts for one election | Statewide Database (shapefile, convert) |

Statistics (`.json` from the Census API, or `.csv`):

| file | what | source |
|---|---|---|
| `acs-tracts.json` / `acs-zctas.json` | ACS 5-year profile variables | api.census.gov |
| `calenviroscreen.csv` | CalEnviroScreen 4.0 results sheet | OEHHA (xlsx, save as CSV) |
| `cdc-places.csv` | CDC PLACES tract data, Riverside County rows | data.cdc.gov |
| `precinct-registration.csv` | registration by precinct | Statewide Database |
| `precinct-results.csv` | statement of vote by precinct | Statewide Database |
| `parcel-ownership-by-tract.csv` | absentee / LLC share per tract | summarizer to be written |
| `menifee-form460-schedule-a.csv` | city council donations | NetFile export |
| `schools-frpm-by-tract.csv` | free/reduced lunch share | CDE |

Overlays (GeoJSON, polygons or points):

`menifee-council-districts.geojson`, `menifee-fire-hazard.geojson`,
`menifee-flood-zones.geojson`, `menifee-mobile-home-parks.geojson`,
`menifee-vote-sites.geojson`, `menifee-transit-stops.geojson`,
`menifee-hud-housing.geojson`

FEC individual contributions need no download: the script reads
`C:\donor-map-data\bulk\Contributions by Individuals\*.zip` through the
shared helper, or `--fec-dir`.

## Pointers for the first five downloads

TIGERweb is the Census Bureau's own map service. Each URL is one query that
returns GeoJSON; open it in a browser and save the response under the name
above. Not tested from the Claude container (its network is restricted). If
a layer number has shifted, the service directory at
https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb lists the
current ones.

**menifee-place.geojson**

    https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Places_CouSub_ConCity_SubMCD/MapServer/4/query?where=STATE%3D%2706%27%20AND%20NAME%3D%27Menifee%27&outFields=GEOID,NAME,BASENAME&outSR=4326&f=geojson

**riverside-tracts.geojson** (the script keeps the Menifee ones)

    https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Tracts_Blocks/MapServer/0/query?where=STATE%3D%2706%27%20AND%20COUNTY%3D%27065%27&outFields=GEOID,NAME,NAMELSAD&outSR=4326&f=geojson

If the query caps at 1,000 features, add `&resultOffset=1000` for a second
page and paste the features together, or narrow with `AND TRACT LIKE '427%'`
after checking a Menifee tract number on data.census.gov.

**menifee-zctas.geojson**

    https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1/query?where=ZCTA5%20IN%20(%2792584%27,%2792585%27,%2792586%27,%2792587%27)&outFields=GEOID,ZCTA5,BASENAME&outSR=4326&f=geojson

**acs-tracts.json** and **acs-zctas.json** (Census API, no key for light use;
vintage 2023, pass `--acs-vintage` if different)

    https://api.census.gov/data/2023/acs/acs5/profile?get=NAME,DP05_0001E,DP05_0018E,DP05_0018M,DP03_0062E,DP03_0062M,DP03_0128PE,DP03_0128PM,DP03_0099PE,DP03_0099PM,DP04_0047PE,DP04_0047PM,DP04_0058PE,DP04_0058PM,DP02_0068PE,DP02_0068PM&for=tract:*&in=state:06%20county:065

    https://api.census.gov/data/2023/acs/acs5/profile?get=NAME,DP05_0001E,DP05_0018E,DP05_0018M,DP03_0062E,DP03_0062M,DP03_0128PE,DP03_0128PM,DP03_0099PE,DP03_0099PM,DP04_0047PE,DP04_0047PM,DP04_0058PE,DP04_0058PM,DP02_0068PE,DP02_0068PM&for=zip%20code%20tabulation%20area:92584,92585,92586,92587

If a variable code is missing for the vintage you pull, the build says which
and leaves that statistic blank. Variable list:
https://api.census.gov/data/2023/acs/acs5/profile/variables.html

Shapefile fallback for any boundary layer: download from
https://www.census.gov/geographies/mapping-files/time-series/geo/cartographic-boundary.html
and convert with `npx mapshaper in.shp -o format=geojson out.geojson`.

## Build

    node scripts/build-menifee-geography.cjs --dry-run   # report only
    node scripts/build-menifee-geography.cjs             # write + inline into the prototype

Then open http://localhost:8096/menifee-map and switch to Hot zones.

## Legal classes

Each catalog layer carries a `use_class`. Aggregate statistics and named
organizations can reach the public site through the normal gates. Anything
about individual people at addresses (the voter file) is login-only, never
in this repo, and deferred until David decides to apply for it. FEC
contributor rows are summed by ZIP and never used as a contact list.
