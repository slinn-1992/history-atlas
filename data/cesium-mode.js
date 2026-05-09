// History Atlas — 3D globe mode (CesiumJS, free imagery, no API key required).
//
// Lazy-loads CesiumJS from unpkg on first activation, mounts a viewer in
// #cesium-container, and re-projects the current world.derived.visibleEvents
// onto the globe as point entities. Click → opens the existing inspector.
//
// Imagery providers (no API key needed):
//   - Esri World Imagery (default — closest visual match to Google Satellite)
//   - OpenStreetMap (fallback)
//
// Future: a Cesium Ion access token + Bing Maps Aerial + Cesium World Terrain
// makes this look essentially identical to Google Earth. Power-user feature
// for later — stub left at the bottom of this file.

(function () {
  'use strict';

  const CESIUM_VERSION = '1.117';
  const CESIUM_BASE = 'https://unpkg.com/cesium@' + CESIUM_VERSION + '/Build/Cesium/';

  let viewer = null;
  let initPromise = null;
  let pollTimer = null;
  let lastSig = '';
  let visible = false;
  let currentImagery = 'esri';  // 'esri' | 'osm' — last free-imagery selection
  let _firmsImageryLayer = null;  // FIRMS fire overlay layer

  // -----------------------------------------------------------------------
  // Lazy loader: pulls Cesium.js + widgets.css the first time show() is called.
  // -----------------------------------------------------------------------
  async function ensureCesium() {
    if (window.Cesium) return;
    if (initPromise) return initPromise;
    window.CESIUM_BASE_URL = CESIUM_BASE;
    initPromise = (async () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = CESIUM_BASE + 'Widgets/widgets.css';
      document.head.appendChild(link);
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = CESIUM_BASE + 'Cesium.js';
        s.onload = resolve;
        s.onerror = () => reject(new Error('failed to load Cesium from unpkg'));
        document.head.appendChild(s);
      });
    })();
    return initPromise;
  }

  // -----------------------------------------------------------------------
  // Marker color from event category — reuses the atlas's color scheme if
  // window.CATEGORY_COLOR is exported, otherwise falls back to a small map.
  // -----------------------------------------------------------------------
  const FALLBACK_CAT_COLOR = {
    war: '#e44', disaster: '#f80', politics: '#48f', exploration: '#2c8',
    founding: '#fc4', religion: '#a8f', culture: '#f6c', science: '#0cd',
    other: '#ccc'
  };
  function colorFor(ev) {
    const cat = ev && (ev.subtype || ev.cat) || 'other';
    if (typeof window.CATEGORY_COLOR === 'function') {
      const c = window.CATEGORY_COLOR(cat);
      if (c) return c;
    }
    return FALLBACK_CAT_COLOR[cat] || FALLBACK_CAT_COLOR.other;
  }

  // -----------------------------------------------------------------------
  // Build / refresh entities from a world object.
  // -----------------------------------------------------------------------
  function eventsSignature(events) {
    // Cheap change-detector: count + first/last id + a hash of every 200th id.
    if (!events || !events.length) return '0';
    const sample = [];
    for (let i = 0; i < events.length; i += 200) sample.push(events[i].id);
    return events.length + '|' + (events[0].id || '') + '|' + (events[events.length - 1].id || '') + '|' + sample.join(',');
  }

  let didFitOnce = false;

  function syncFromWorld(world) {
    if (!viewer || !window.Cesium) return;
    const events = (world && world.derived && world.derived.visibleEvents) ||
                   (world && world.entities && world.entities.events) ||
                   [];
    const sig = eventsSignature(events);
    if (sig === lastSig) return;
    lastSig = sig;

    viewer.entities.suspendEvents();
    viewer.entities.removeAll();
    let added = 0;
    let minLat =  90, maxLat = -90, minLon = 180, maxLon = -180;
    for (const ev of events) {
      // Atlas events normalize coords into ev.location.{lat,lon}; external
      // loaders return ev.{lat,lon} directly. Try both.
      const rawLat = (ev.location && ev.location.lat != null) ? ev.location.lat : ev.lat;
      const rawLon = (ev.location && ev.location.lon != null) ? ev.location.lon : ev.lon;
      const lat = Number(rawLat), lon = Number(rawLon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
      if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon; if (lon > maxLon) maxLon = lon;
      // Source-aware pin styling
      let pinColor = Cesium.Color.WHITE;
      let pinSize = 12;
      const src = ev.refs && ev.refs.source;

      if (src === 'eonet') {
        // EONET events: orange, larger
        pinColor = Cesium.Color.ORANGE;
        pinSize = 16;
      } else if (src === 'usgs-quakes') {
        // USGS earthquakes: red, size scaled by magnitude
        pinColor = Cesium.Color.RED;
        const mMatch = (ev.title || '').match(/^M([\d.]+)/);
        pinSize = mMatch ? Math.min(24, Math.max(8, parseFloat(mMatch[1]) * 3)) : 12;
      } else if (src === 'smithsonian-3d') {
        // Smithsonian 3D events: gold
        pinColor = Cesium.Color.GOLD;
        pinSize = 14;
      } else {
        // Default: use category color, fallback to white
        const catColor = colorFor(ev);
        pinColor = Cesium.Color.fromCssColorString(catColor);
      }

      // Position slightly above the ellipsoid so pins sit on the surface,
      // not buried in it. No CLAMP_TO_GROUND because we have no real terrain
      // (EllipsoidTerrainProvider). No disableDepthTestDistance so pins on
      // the far side of the globe are properly occluded.
      viewer.entities.add({
        id: ev.id || ('ev-' + added),
        position: Cesium.Cartesian3.fromDegrees(lon, lat, 0),
        point: {
          pixelSize: pinSize,
          color: pinColor,
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 2
        },
        label: ev.title ? {
          text: ev.title,
          font: '13px sans-serif',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          showBackground: true,
          backgroundColor: new Cesium.Color(0, 0, 0, 0.65),
          backgroundPadding: new Cesium.Cartesian2(5, 3),
          pixelOffset: new Cesium.Cartesian2(0, -22),
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 3e6)
        } : undefined,
        properties: { event: ev }
      });
      added++;
    }
    viewer.entities.resumeEvents();
    console.log('[3D] sync:', added, 'entities added (of', events.length, 'visible events)');

    // Auto-zoom on the first non-empty sync so the user sees their data.
    if (added > 0 && !didFitOnce) {
      didFitOnce = true;
      try {
        if (added === 1) {
          // Single event — zoom in close
          const only = events.find(e => {
            const la = (e.location && e.location.lat != null) ? e.location.lat : e.lat;
            const lo = (e.location && e.location.lon != null) ? e.location.lon : e.lon;
            return Number.isFinite(Number(la)) && Number.isFinite(Number(lo));
          });
          const oLat = Number((only.location && only.location.lat != null) ? only.location.lat : only.lat);
          const oLon = Number((only.location && only.location.lon != null) ? only.location.lon : only.lon);
          viewer.camera.flyTo({
            destination: Cesium.Cartesian3.fromDegrees(oLon, oLat, 5e6),
            duration: 1.5
          });
        } else {
          // Multi-event — fit a rectangle around them with some padding
          const padLat = Math.max((maxLat - minLat) * 0.15, 5);
          const padLon = Math.max((maxLon - minLon) * 0.15, 5);
          viewer.camera.flyTo({
            destination: Cesium.Rectangle.fromDegrees(
              Math.max(-180, minLon - padLon),
              Math.max(-90,  minLat - padLat),
              Math.min( 180, maxLon + padLon),
              Math.min( 90,  maxLat + padLat)
            ),
            duration: 1.5
          });
        }
      } catch (e) { console.warn('[3D] flyTo failed:', e); }
    }
    return added;
  }

  // -----------------------------------------------------------------------
  // FIRMS fire overlay management.
  // -----------------------------------------------------------------------
  function addFirmsOverlay(viewer) {
    if (_firmsImageryLayer) return;
    try {
      const provider = new Cesium.WebMapServiceImageryProvider({
        url: 'https://firms.modaps.eosdis.nasa.gov/mapserver/wms/fires/no_key/',
        layers: 'fires_viirs_snpp_24',
        parameters: { transparent: 'true', format: 'image/png' }
      });
      _firmsImageryLayer = viewer.imageryLayers.addImageryProvider(provider);
      _firmsImageryLayer.alpha = 0.85;
      console.log('[3D] FIRMS fire overlay added');
    } catch(e) {
      console.warn('[3D] FIRMS overlay failed:', e);
    }
  }

  function removeFirmsOverlay(viewer) {
    if (_firmsImageryLayer && viewer) {
      viewer.imageryLayers.remove(_firmsImageryLayer, true);
      _firmsImageryLayer = null;
      console.log('[3D] FIRMS fire overlay removed');
    }
  }

  // -----------------------------------------------------------------------
  // Imagery switcher — swaps free base imagery (Esri satellite / OSM).
  // Called at viewer init and whenever the user picks a different layer.
  // -----------------------------------------------------------------------
  async function setImagery(type) {  // -----------------------------------------------------------------------
  // Imagery switcher — swaps free base imagery (Esri satellite / OSM).
  // Called at viewer init and whenever the user picks a different layer.
  // -----------------------------------------------------------------------
  async function setImagery(type) {
    currentImagery = type || 'esri';
    if (!viewer || !window.Cesium) return;  // will be applied on next show()
    viewer.imageryLayers.removeAll();
    if (currentImagery === 'osm') {
      try {
        const osm = new Cesium.OpenStreetMapImageryProvider({
          url: 'https://a.tile.openstreetmap.org/'
        });
        viewer.imageryLayers.addImageryProvider(osm);
        console.log('[3D] imagery: OpenStreetMap');
      } catch (e) {
        console.warn('[3D] OSM imagery failed:', e);
      }
    } else {
      // default: esri
      try {
        const esri = await Cesium.ArcGisMapServerImageryProvider.fromUrl(
          'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer',
          { enablePickFeatures: false }
        );
        viewer.imageryLayers.addImageryProvider(esri);
        console.log('[3D] imagery: Esri World Imagery');
      } catch (e) {
        console.warn('[3D] Esri imagery failed, falling back to OSM:', e);
        try {
          const osm = new Cesium.OpenStreetMapImageryProvider({
            url: 'https://a.tile.openstreetmap.org/'
          });
          viewer.imageryLayers.addImageryProvider(osm);
          console.log('[3D] imagery: OpenStreetMap (Esri fallback)');
        } catch (e2) {
          console.error('[3D] OSM fallback also failed:', e2);
        }
      }
    }
  }

  // -----------------------------------------------------------------------
  // Public API: show / hide / sync.
  // -----------------------------------------------------------------------
  async function show(world) {
    await ensureCesium();
    const container = document.getElementById('cesium-container');
    if (!container) {
      console.error('[3D] no #cesium-container element');
      return;
    }
    container.style.display = 'block';

    if (!viewer) {
      // Cesium 1.105+ removed the `imageryProvider` constructor option.
      // Build the viewer with no Ion default, then attach a free imagery
      // layer manually. Try Esri World Imagery first (Google-Sat-equivalent),
      // fall back to OSM if Esri's tile endpoint fails or 403s.
      viewer = new Cesium.Viewer(container, {
        baseLayer: false,         // no default Bing/Ion layer
        terrainProvider: new Cesium.EllipsoidTerrainProvider(),
        baseLayerPicker: false,
        timeline: false,
        animation: false,
        geocoder: false,
        homeButton: true,
        sceneModePicker: true,    // 3D / Columbus / 2D toggle in the toolbar
        navigationHelpButton: false,
        fullscreenButton: true,
        infoBox: false,            // we handle clicks ourselves to reuse the atlas inspector
        selectionIndicator: true
      });

      // Attach imagery using the currently-selected free provider.
      setImagery(currentImagery);
      // Add FIRMS fire overlay if it was enabled in 2D mode
      if (window.world && window.world.filters && window.world.filters.layers && window.world.filters.layers.firms) {
        addFirmsOverlay(viewer);
      }
      // Keep a starfield instead of black space — feels more "Earth view".
      viewer.scene.globe.enableLighting = true;
      viewer.scene.skyBox.show = true;

      // Click handler → reuse atlas inspector by looking up the entity in
      // window.world.entities.events and calling window.selectEntity(ent).
      const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
      handler.setInputAction((click) => {
        const picked = viewer.scene.pick(click.position);
        if (!picked || !picked.id || !picked.id.id) return;
        const id = picked.id.id;
        const w = window.world;
        if (!w || !w.entities) {
          console.warn('[3D] window.world.entities not available for click lookup');
          return;
        }
        // Search across all entity buckets so this works for events, cities,
        // people, etc. Events first since that's the common case.
        const buckets = [
          w.entities.events,
          w.entities.cities,
          w.entities.people,
          w.entities.flows
        ].filter(Array.isArray);
        let ent = null;
        for (const b of buckets) {
          ent = b.find(e => e && e.id === id);
          if (ent) break;
        }
        if (!ent) { console.warn('[3D] no entity matched id:', id); return; }
        if (typeof window.selectEntity === 'function') {
          window.selectEntity(ent);
          // Make sure the right-side panel is visible/focused
          const aside = document.querySelector('aside');
          if (aside) aside.classList.add('open');
        } else {
          console.log('[3D] clicked event:', ent);
        }
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
    }

    visible = true;
    didFitOnce = false;   // re-fit camera each time 3D is opened
    lastSig = '';         // force a sync even if event list hasn't changed
    syncFromWorld(world);

    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!visible) return;
      syncFromWorld(world);
    }, 750);
  }

  function hide() {
    visible = false;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    removeFirmsOverlay(viewer);
    const container = document.getElementById('cesium-container');
    if (container) container.style.display = 'none';
  }

  function toggle(world) {
    const container = document.getElementById('cesium-container');
    if (container && container.style.display === 'block') {
      hide();
      return false;
    } else {
      show(world);
      return true;
    }
  }

  async function useIonToken(token) {
    await ensureCesium();
    Cesium.Ion.defaultAccessToken = token;
    if (viewer) {
      viewer.scene.terrainProvider = await Cesium.createWorldTerrainAsync();
      viewer.imageryLayers.removeAll();
      viewer.imageryLayers.addImageryProvider(
        await Cesium.createWorldImageryAsync({ style: Cesium.IonWorldImageryStyle.AERIAL_WITH_LABELS })
      );
    }
  }

  function setFirms(enabled) {
    if (!viewer) return;
    if (enabled) {
      addFirmsOverlay(viewer);
    } else {
      removeFirmsOverlay(viewer);
    }
  }

  window.HistoryAtlas3D = {
    show: show,
    hide: hide,
    toggle: toggle,
    sync: syncFromWorld,
    useIonToken: useIonToken,
    setImagery: setImagery,
    setFirms: setFirms,
    get viewer() { return viewer; }
  };
})();
