# History Atlas — State Snapshot
fmt: dense/compressed; not for human reading; resume-context for AI assistants

## paths
proj=`D:\Storage Libraries\Documents\Projects\worldatlas\`
files: history-atlas.html (~7700L,5 inline scripts), data/external-loaders.js (~1757L,?v=22), data/cesium-mode.js (~12KB,?v=6), serve.js (~16KB), data/history-events.js (bundled HISTORY_EVENTS), data/places-gazetteer.js (window.GAZETTEER), serve.bat, memory/ (mempalace palace dir)
note: large files truncate at edits >~49KB → use python heredoc rebuilds via mcp__workspace__bash. file-end has been rebuilt 5×; current ending: `}  // end of initApp()` then `</script></body></html>`

## stack
Leaflet 1.9.4 + leaflet.markercluster 1.5.3 (optional CDN) + h3-js (optional) for 2D. CesiumJS 1.117 from unpkg lazy-loaded for 3D. Node serve.js zero-deps. Python+ChromaDB MemPalace 3.3.3 (`mempalace-mcp.exe` at `C:\Users\slinn\AppData\Local\Python\pythoncore-3.14-64\Scripts\`) for persistent memory via stdio JSON-RPC.

## arch
SimulationKernel + worldState + pluggable Systems. boot()→loadCss(LEAFLET)→loadScript(LEAFLET req)→loadScriptOptional(H3)→loadScriptOptional(MARKERCLUSTER)→initApp() wraps everything. world={time:{year,window,playing,allHistory},filters:{layers,activeCategories,hiddenSources:Set,searchQuery},entities:{events,cities,empires,people,flows},derived:{visibleEvents,visibleCities,visiblePeople,visibleFlows,searchHits,searchSource,h3Available},selection:{entity,tab},viewport:{bbox,h3Cells},camera:{mode}}. Event shape: `{id,kind:'event',subtype,title,description,time:{start,end},location:{lat,lon,h3:{}},refs:{qid,url,source,image,artist,voyager,medium,period,country,extract,model3d}}`.

## external-loaders.js internals
const CACHE_PREFIX='history-atlas:', CACHE_VERSION='v9' DEFAULT_TTL_DAYS=30. cacheKey/cacheGet/cacheSet/cacheClear with quota-fallback eviction.
WIKIDATA_ENDPOINT='https://query.wikidata.org/sparql'. QLEVER_ENDPOINT='https://qlever.dev/api/wikidata'.
WIKIDATA_BUCKETS (9 cats): war/disaster/politics/exploration/founding/religion/culture/science/other. ALL ORIGINAL CLASSES RESTORED.
INCEPTION_BUCKETS (P571/P580): founding/politics/religion/culture.
TIME_SHARDS=[(-4000,500),(500,1200),(1200,1600),(1600,1900),(1900,2030)].
QLEVER_FIRST=Set of known-massive subtrees. SHARD_BUDGET_MS=90000.
runShardedSparql: cacheHits/networkFetches counters; emits {stage:'resume-summary',cacheHits,networkFetches} on completion.
wikidataLoadEvents: 4-worker pool; label-backfill batch VALUES queries 100 QIDs each.
metLoadArtifacts/smithsonianLoadArtifacts/load3DModels: throttled, 4-consecutive-error backoff.
wikipediaLoadEvents: GeoSearch around named seeds.
Live sources: EONET natural events, USGS earthquakes.
Memory namespace: probe/store/search/get. MEMORY_BASE='/memory' on localhost.

## serve.js
PORT=8765, ROOT=__dirname.
PROXIES=[/met-api/→Met API, /si-api/→SI Open Access].
MemPalace bridge: spawn `mempalace-mcp.exe --palace <path>` (no shell:true on Win32). MEMPALACE_CMD/MEMPALACE_PALACE env vars. Init timeout 60s, call timeout 30s.
/memory endpoints: GET health, GET search?q&wing&limit, POST store {records[]}, POST rpc {tool,args}.
MemPalace tools confirmed (29): mempalace_status,list_wings,list_rooms,get_taxonomy,get_aaak_spec,kg_query,kg_add,kg_invalidate,kg_timeline,kg_stats,traverse,find_tunnels,graph_stats,create_tunnel,list_tunnels,delete_tunnel,follow_tunnels,search,check_duplicate,add_drawer,delete_drawer,get_drawer,list_drawers,update_drawer,diary_write,diary_read,hook_settings,memories_filed_away,reconnect.

## history-atlas.html structure (~6738 lines)
4 inline <script> blocks: #0(40K) loader/utils/SimulationKernel, #1(5K) bootstrap, #2(36K) systems/renderer, #3(~150K) UI handlers/controllers.
Header: search-input, status, counts, share-btn (🔗), screenshot-btn (📷).
Sidebar: Categories | Layers (events/cities/empires/people/flows/heatmap/ohm/migrations/radar/firms/gibs) | Camera (Explore/Narrative/Explain/Predict + 3D toggle + cesium-imagery-picker) | Geocoder | Entity Spotlight (QID) | Family tree (GEDCOM) | Data sources (wikidata/wikipedia/met/si/si3d/eonet/usgs + src-reload-btn + src-clear-cache + src-tally + si-api-key) | Custom data (JSON/CSV import drop zone, export btn, annotate-btn, annotation-counter, src-user toggle) | Visualisation filters (vis-eonet, vis-usgs-quakes).
Main: #map + #cesium-container (z-index:500 overlay).
Overlays: #narrative-panel (bottom-center, z-900), #explain-panel (right edge, z-850), #predict-panel (left edge, z-850), #kb-overlay (keyboard shortcuts), #annotation-form-template.
Bottom footer: #sparkline canvas + #density-ribbon SVG (density-bars/density-window/density-cursor/density-labels) + era-btns + year controls + #year-slider.

## Camera modes (all 4 live)
- **Explore** (default): free map interaction.
- **Narrative** (task 49): NarrativeController — builds waypoints from visibleEvents (≤120, evenly sampled), bottom-center panel with year/title/desc/progress-bar/prev-next/auto-advance-checkbox (5s). Pans map + selectEntity() per step.
- **Explain** (task 50): ExplainController — right panel; on selectEntity() fetches Wikipedia REST summary, shows thumb+extract, temporal neighbours (5, clickable), geo neighbours (5 by haversine, clickable), source link.
- **Predict** (task 51): PredictController — left panel; (1) category trend forecast (year-100..year-50 vs year-50..year, bar+arrows); (2) historical echoes (100/200/250/500/1000/2000-yr anniversaries ±12yr, clickable to select); (3) volatility hotspots (5°×5° grid, last 150yr, top-5 with pulsing cyan circleMarkers on map, clickable to pan).

## key wirings
runExternalLoaders: memory.probe → seed → Wikidata→Wikipedia→Met→SI→SI3D→EONET→USGS → per-loader memory.store → hidden-by-window expander.
Tally: fetched/added/errors + ↺N cache · 🌐N net + expander link.
selectEntity(ent): sets selection, marks derived, calls ExplainController.explain(ent) if camera.mode==='explain'.
User annotations: saveAnnotation() → mergeExternalEvents + MemPalace store. Inspector shows ✏ Edit (inline form pre-filled, updates in-memory+MemPalace) and 🗑 Delete (confirm → world+localStorage+mempalace_delete_drawer) for refs.source==='user' only.
Export: exportEventsAsJson() → merges MemPalace+in-memory, timestamped JSON download.
Search: substring + debounced MemPalace semantic. Search history dropdown (localStorage, 10 entries).
URL state: pushStateToHash (y/w/z/lat/lng/all/sel/layers) ↔ restoreFromHash. hashchange listener.
beforeunload: beacons _pendingMemBatch to /memory/store.
Keyboard: Space=play, ←/→=step year, Esc=close, F=fullscreen, ?=shortcuts overlay.
Screenshot: html2canvas lazy CDN, PNG with year overlay.
KG connections: inspector button → /memory/rpc mempalace_kg_query, results as clickable .kg-node spans.
Met gallery: lazy-load additional images on button click.
Wikipedia extract: fetched in enrich() → info.wikiExtract, shown in inspector below description.
Marker clustering: L.markerClusterGroup (maxClusterRadius:50, disableClusteringAtZoom:8).
GEDCOM: parse→geocode→person entities+flow arcs.
Star/notes: localStorage STAR_PREFIX / getNoteKey(). Note-badge and star-badge in event list.
Starred filter: _showStarredOnly toggle on starred-filter-btn.

## layers
events/cities/empires/people/flows: Leaflet layerGroups.
heatmap: L.heatLayer.
ohm: OpenHistoricalMap WMS.
migrations: HISTORICAL_MIGRATIONS (13 flows injected into world.entities.flows on toggle, amber #ffc850).
radar: NOAA NEXRAD WMS (mesonet.agron.iastate.edu).
firms: NASA FIRMS fire WMS (firms.modaps.eosdis.nasa.gov), range 24h/48h/7d.
gibs: NASA GIBS MODIS Terra TrueColor WMS.
layers state in world.filters.layers: {events,cities,empires,people,flows,heatmap,ohm,migrations,radar,firms,gibs}.

## HISTORICAL_MIGRATIONS (13 flows, refs.source='migrations')
Out-of-Africa, Polynesian Expansion, Silk Road E+W, Viking Atlantic+Russia, Mongol Expansion, Bantu Migration, Columbus to Americas, European Colonization Americas, Transatlantic Slave Trade, Indian Diaspora, Russian Expansion East.

## cesium-mode.js
window.HistoryAtlas3D={show,hide,toggle,sync,useIonToken,setImagery,viewer}. CESIUM_VERSION='1.117'. Imagery picker radios: Esri Satellite / OSM / GIBS. Cesium Ion token UI (localStorage). 750ms poll sync. didFitOnce flag for first flyTo.

## 2026-12-09 wake-up pass (after 7 months idle)
- basemap: Carto now returns "API KEY REQUIRED" tiles → default = Esri Dark Gray Canvas (base+reference layerGroup); alternates Satellite (Esri), OSM. sw.js TILE_ORIGINS updated, CACHE_NAME v2.
- FIX viewport filter: h3.polygonToCells on a bbox >180° wide picks the complement → only events OUTSIDE the view were shown (zoom 3 on wide screens: 5 visible instead of 3288). ViewportSystem now skips h3 when lonSpan>=170 (bbox fallback); currentBounds() wraps lon into -180..180 (span>=360 → whole world); 500-cull lonBuf handles wrapped boxes.
- Wikidata: loader emits {stage:'partial', rows} per finished job; runExternalLoaders merges progressively (redraw ≤ every 3 s) and copies backfilled labels onto early-merged placeholder titles. Before: 0 events after 4 min; after: ~7.8k at 45 s.
- Met: /v1/search retired 2026-10-01 → MET_SEARCH_ENDPOINT (/met-search proxy → v1.1, limit param). Objects still v1.
- serve.js: PORT env honoured; MEMPALACE_PALACE defaults to ./memory; MEMPALACE_CMD auto-found under %LOCALAPPDATA%\Python\*\Scripts. serve.bat finds Program Files node when not on PATH, honours PORT, CRLF.
- PWA paths made relative (manifest start_url/shortcuts, manifest link, sw register, sw STATIC_ASSETS) so install/offline works under GitHub Pages /history-atlas/.
- header subtitle prototype → alpha; welcome text honest about ~320 bundled events; og-image.png (1200×630) + og/twitter image tags.
- external-loaders.js?v=25.

## tasks completed (1–52)
1-32: bundled events, categories, search, empires, kernel, H3, renderer, gazetteer, GEDCOM, heatmap, Wikidata SPARQL, museum APIs, Wikipedia GeoSearch, tally, source toggles, window expansion, Met images, SI 3D, source diff markers, thumbnails.
33: restore Q-IDs; 34: recursive shard splitting; 35: QLever fallback; 36: MemPalace bridge; 37: per-loader persist; 38: smoke verify; 39: 4-worker parallelize; 40: label-backfill; 41: SI api-key UI; 42: hidden-by-window expander; 43: auto-seed; 44: markercluster; 45: semantic search.
46: Loader resume indicator (cacheHits/networkFetches in tally).
47: Bulk JSON export (exportEventsAsJson, src-export-btn).
48: Historical Migrations layer (13 flows, checkbox, amber color, inject/remove from flows).
49: Narrative camera mode (NarrativeController).
50: Explain camera mode (ExplainController, Wikipedia REST, temporal+geo neighbours).
51: Predict camera mode (PredictController, trend forecast, historical echoes, volatility hotspots).
52: Edit/Delete user annotations (inline inspector form, MemPalace update/delete_drawer, localStorage cleanup).

## known limitations
QLever returns synthetic titles; backfill converts. Q486972 produces ~0 useful rows. No real terrain in 3D. DEMO_KEY 30/hr. Met CF WAF blocks Iran/Iraq → silenced. Edit tool truncates >49KB → python heredoc rebuild.

## resume cmds (fresh terminal)
PowerShell:
  `$env:Path += ";C:\Users\slinn\AppData\Local\Python\pythoncore-3.14-64\Scripts"`
  `$env:MEMPALACE_PALACE = "D:\Storage Libraries\Documents\Projects\worldatlas\memory"`
  `cd "D:\Storage Libraries\Documents\Projects\worldatlas"`
  `node serve.js`   (or just double-click serve.bat; node.exe is at C:\Program Files
odejs and not on PATH)
Browser: http://localhost:8765/history-atlas.html (or `?bust=N`)

## env mounts (workspace bash) — OLD Cowork sessions (May 2026); not used since
/sessions/youthful-dreamy-darwin/mnt/worldatlas/ ↔ project root (NOTE: session name changes each restart — always check system prompt for current mount path)
/sessions/youthful-dreamy-darwin/mnt/outputs/ ↔ scratch

## patch scripts (all applied, in outputs/)
patch_migration_flows.py, patch_resume_indicator.py, patch_bulk_export.py, patch_narrative_mode.py, patch_explain_mode.py, patch_predict_mode.py, patch_edit_annotations.py

## what's next (potential)
- KML / GeoJSON export of visible events (Google Earth, QGIS)
- Lasso / rectangle region filter — draw polygon on map to filter events to area
- Event deduplication UI — show suspected duplicates, merge action
- Per-category heatmap (colour heatmap by active category)
- Timeline zoom brush — drag on density ribbon to set year range
- Wikidata property explorer — show all P-props for selected entity in inspector
- Offline / PWA service worker
- Inspector: related Wikipedia articles section (backlinks)
- Playback speed control UI
