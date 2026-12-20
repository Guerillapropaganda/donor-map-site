# Geography bulk inputs (Menifee map prototype)

Drop files here for `scripts/build-menifee-geography.cjs`. Everything in this
folder except this README is gitignored. Nothing in the build script fetches
from the network: David downloads, the script joins.

All six inputs are optional. The script reports which it found and builds
whatever it can. The street and overhead layers of the prototype work with
none of them; the hot-zone layer needs at least one boundary file.

## 1. Boundaries (Census TIGERweb, returns GeoJSON directly)

TIGERweb is the Census Bureau's own map service. Each URL below is one
query that returns a GeoJSON FeatureCollection. Open it in a browser and
save the response under the filename shown. Not tested from the Claude
container (its network is restricted); if a layer number has shifted,
the service directory at https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb
lists the current ones.

**menifee-place.geojson** (city limits)

    https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Places_CouSub_ConCity_SubMCD/MapServer/4/query?where=STATE%3D%2706%27%20AND%20NAME%3D%27Menifee%27&outFields=GEOID,NAME,BASENAME&outSR=4326&f=geojson

**riverside-tracts.geojson** (every tract in Riverside County; the script keeps the Menifee ones)

    https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Tracts_Blocks/MapServer/0/query?where=STATE%3D%2706%27%20AND%20COUNTY%3D%27065%27&outFields=GEOID,NAME,NAMELSAD&outSR=4326&f=geojson

If that query is capped at 1,000 features and Riverside has more, add
`&resultOffset=1000` for a second page and paste the features together,
or narrow it with `AND TRACT LIKE '427%'` (Menifee tracts sit in the 4270 to 4279 range of the 2020 numbering; check a tract on data.census.gov first).

**menifee-zctas.geojson** (the four ZIP Code Tabulation Areas)

    https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1/query?where=ZCTA5%20IN%20(%2792584%27,%2792585%27,%2792586%27,%2792587%27)&outFields=GEOID,ZCTA5,BASENAME&outSR=4326&f=geojson

Fallback for any layer: download the shapefile from
https://www.census.gov/geographies/mapping-files/time-series/geo/cartographic-boundary.html
and convert with `npx mapshaper in.shp -o format=geojson out.geojson`.

## 2. Statistics (ACS 5-year Data Profile)

The Census API returns JSON with no key for light use. Same idea: open the
URL, save the response. Vintage 2023 shown; pass `--acs-vintage 2022` to
the script if you pull a different year.

**acs-tracts.json**

    https://api.census.gov/data/2023/acs/acs5/profile?get=NAME,DP05_0001E,DP03_0062E,DP03_0062M,DP03_0128PE,DP03_0128PM,DP04_0047PE,DP04_0047PM&for=tract:*&in=state:06%20county:065

**acs-zctas.json**

    https://api.census.gov/data/2023/acs/acs5/profile?get=NAME,DP05_0001E,DP03_0062E,DP03_0062M,DP03_0128PE,DP03_0128PM,DP04_0047PE,DP04_0047PM&for=zip%20code%20tabulation%20area:92584,92585,92586,92587

Variables: DP05_0001E total population · DP03_0062E/M median household
income · DP03_0128PE/PM percent of people below poverty · DP04_0047PE/PM
percent renter-occupied. If a code is missing for the vintage you pull, the
script says which one and leaves that statistic blank. Variable list:
https://api.census.gov/data/2023/acs/acs5/profile/variables.html

A table CSV exported from data.census.gov (`ACSDP5Y2023.DP03-Data.csv`
style, with the GEO_ID column) is also accepted; save it as
`acs-tracts.csv` or `acs-zctas.csv`.

## 3. FEC individual contributions (already on David's PC)

No new download. The script reads the standard bulk tree the other FEC
ingests use, `C:\donor-map-data\bulk\Contributions by Individuals\*.zip`,
and filters to ZIPs 92584, 92585, 92586, 92587. Elsewhere it falls back to
`data/bulk/fec-individual-contributions-*.zip`, or pass `--fec-dir`.

## 4. Build

    node scripts/build-menifee-geography.cjs --dry-run   # see what it found
    node scripts/build-menifee-geography.cjs             # write + inline into the prototype

Then open http://localhost:8096/menifee-map and switch to Hot zones.
