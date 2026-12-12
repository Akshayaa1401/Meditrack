/* ==========================================================================
   MediTrack — navigation + live-tracking helpers
   Shared by the collector dashboard, hospital dashboard and waste-journey page.

   MediTrack.mapsDirectionsUrl()      Google Maps directions link
   MediTrack.startLocationSharing()   collector side: real GPS -> server
   MediTrack.attachTracker()          viewer side: poll server, draw map
   MediTrack.initTrackingPanel()      wires a [data-role] panel to a tracker
   ========================================================================== */
(function (global) {
  'use strict';
  var MT = global.MediTrack = global.MediTrack || {};

  /* ---------------------------------------------------------------- utils */
  function logError(where, err) {
    if (global.console && global.console.error) global.console.error('MediTrack ' + where + ':', err);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  MT.esc = esc;

  /** Valid WGS-84 coordinate and not the "unset" 0,0 placeholder. */
  MT.isValidCoord = function (lat, lng) {
    return typeof lat === 'number' && typeof lng === 'number' &&
      isFinite(lat) && isFinite(lng) &&
      lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 &&
      !(lat === 0 && lng === 0);
  };

  MT.formatAge = function (sec) {
    if (sec == null || isNaN(sec) || sec < 0) return '';
    if (sec < 10) return 'just now';
    if (sec < 60) return Math.round(sec) + ' s ago';
    if (sec < 3600) return Math.floor(sec / 60) + ' min ago';
    return Math.floor(sec / 3600) + ' h ago';
  };

  MT.isMobile = function () {
    var ua = (global.navigator && global.navigator.userAgent) || '';
    return /Android|iPhone|iPad|iPod/i.test(ua);
  };

  /* ------------------------------------------------- Google Maps directions
     Phone  : no origin + dir_action=navigate  -> Google uses the live GPS and
              starts turn-by-turn navigation straight away.
     Desktop: origin = collector's last real GPS fix when we have one, otherwise
              omitted (Google then uses the browser/device location).        */
  MT.mapsDirectionsUrl = function (destLat, destLng, origin, opts) {
    opts = opts || {};
    var url = 'https://www.google.com/maps/dir/?api=1&destination=' +
      Number(destLat).toFixed(6) + ',' + Number(destLng).toFixed(6) +
      '&travelmode=driving';
    var mobile = opts.mobile != null ? opts.mobile : MT.isMobile();
    if (mobile) {
      url += '&dir_action=navigate';
    } else if (origin && MT.isValidCoord(origin.lat, origin.lng)) {
      url += '&origin=' + Number(origin.lat).toFixed(6) + ',' + Number(origin.lng).toFixed(6);
    }
    return url;
  };

  /* ------------------------------------------------------ collector sharing
     Uses the browser's REAL geolocation (never fabricated coordinates).
     Posts application/x-www-form-urlencoded (NOT FormData/multipart — the
     servlet reads plain request parameters).

     onStatus(state, detail): state is one of
       asking | active | denied | unavailable | insecure | unsupported |
       signedout | stopped | error                                          */
  MT.startLocationSharing = function (opts) {
    var ctx = opts.ctx || '';
    var ids = (opts.wasteIds || []).slice();
    var interval = opts.intervalMs || 10000;
    var onStatus = opts.onStatus || function () {};
    var onPosition = opts.onPosition || function () {};
    var nav = global.navigator;
    var st = { lastPos: null, lastSentAt: 0, watchId: null, timer: null, stopped: false, gpsOk: false };

    function stop() {
      st.stopped = true;
      if (st.watchId != null && nav && nav.geolocation) nav.geolocation.clearWatch(st.watchId);
      if (st.timer) clearInterval(st.timer);
    }
    var controller = { stop: stop, getLastPosition: function () { return st.lastPos; } };

    if (!ids.length) return controller;
    if (!nav || !nav.geolocation) { onStatus('unsupported', {}); return controller; }
    if (global.isSecureContext === false) { onStatus('insecure', {}); return controller; }

    function drop(id, status) {
      var i = ids.indexOf(id);
      if (i >= 0) ids.splice(i, 1);
      if (!ids.length) { stop(); onStatus('stopped', { status: status }); }
    }

    function sendAll() {
      if (st.stopped || !st.lastPos || !ids.length) return;
      st.lastSentAt = Date.now();
      var pos = st.lastPos;
      ids.slice().forEach(function (id) {
        fetch(ctx + '/api/collectorLocation', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: 'wasteId=' + encodeURIComponent(id) +
                '&latitude=' + encodeURIComponent(pos.lat) +
                '&longitude=' + encodeURIComponent(pos.lng)
        }).then(function (r) {
          return r.json().then(function (d) { return { http: r.status, d: d }; },
                               function () { return { http: r.status, d: {} }; });
        }).then(function (res) {
          if (res.http === 401) { onStatus('signedout', {}); stop(); return; }
          if (res.http === 403 || res.http === 404) { drop(id); return; }
          if (res.http >= 400) { onStatus('error', { http: res.http }); return; }
          if (res.d && res.d.tracking === false) { drop(id, res.d.status); return; }
          onStatus(st.gpsOk ? 'active' : 'unavailable', { sentAt: new Date(), hasLast: true });
        }).catch(function () { onStatus('error', { network: true }); });
      });
    }

    onStatus('asking', {});
    st.watchId = nav.geolocation.watchPosition(function (p) {
      st.gpsOk = true;
      st.lastPos = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, ts: p.timestamp || Date.now() };
      onPosition(st.lastPos);
      if (Date.now() - st.lastSentAt >= interval) sendAll();
    }, function (err) {
      st.gpsOk = false;
      if (err && err.code === 1) onStatus('denied', {});
      else onStatus('unavailable', { hasLast: !!st.lastPos });
    }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });

    // watchPosition only fires when the position CHANGES. Re-send the last real fix
    // so the hospital's "last updated" stays fresh while the vehicle is stationary.
    st.timer = setInterval(function () {
      if (st.lastPos && Date.now() - st.lastSentAt >= interval) sendAll();
    }, opts.tickMs || Math.max(2000, Math.floor(interval / 2)));

    return controller;
  };

  /* ------------------------------------------------------------ live tracker
     Polls GET /api/collectorLocation, draws hospital + collector on a Leaflet
     map and calls onUpdate(data) each time. Reloads the page (or calls
     onStatusChange) when the pickup status changes, so every screen stays in
     sync with the database. pollMs = 0 -> fetch once.                        */
  MT.attachTracker = function (opts) {
    var ctx = opts.ctx || '';
    var wasteId = opts.wasteId;
    var pollMs = opts.pollMs == null ? 10000 : opts.pollMs;
    var staleAfter = opts.staleAfterSec || 90;
    var mapEl = opts.mapEl || null;
    var onUpdate = opts.onUpdate || function () {};
    var onStatusChange = opts.onStatusChange || function () { global.location.reload(); };
    var known = opts.status || null;
    var T = { map: null, hMarker: null, cMarker: null, line: null, fitted: false, timer: null, stopped: false };

    function mapMessage(text) {
      if (mapEl) mapEl.innerHTML = '<div class="map-placeholder">' + esc(text) + '</div>';
    }

    function hospitalIcon() {
      return global.L.divIcon({
        html: '<div style="background:#0891B2;color:#fff;width:30px;height:30px;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.25);">H</div>',
        className: '', iconSize: [30, 30], iconAnchor: [15, 15]
      });
    }
    function truckIcon() {
      return global.L.divIcon({
        html: '<div style="background:#7C3AED;color:#fff;width:30px;height:30px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:15px;border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.25);">&#x1F69A;</div>',
        className: '', iconSize: [30, 30], iconAnchor: [15, 15]
      });
    }

    function ensureMap(d) {
      if (T.map || !mapEl) return;
      if (!global.L) { mapMessage('Map unavailable (could not load the map library). Status, distance and ETA still update.'); return; }
      if (!MT.isValidCoord(d.hospitalLatitude, d.hospitalLongitude)) {
        mapMessage('Hospital location is not set or invalid. Ask the hospital to update its profile.');
        return;
      }
      mapEl.innerHTML = '';
      T.map = global.L.map(mapEl).setView([d.hospitalLatitude, d.hospitalLongitude], 14);
      global.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        { attribution: '&copy; OpenStreetMap contributors', maxZoom: 19 }).addTo(T.map);
      T.hMarker = global.L.marker([d.hospitalLatitude, d.hospitalLongitude], { icon: hospitalIcon() })
        .addTo(T.map).bindPopup('<strong>' + esc(d.hospitalName || 'Hospital') + '</strong>');
    }

    function draw(d) {
      ensureMap(d);
      if (!T.map) return;
      var hasC = MT.isValidCoord(d.latitude, d.longitude);
      if (!hasC) {
        if (T.cMarker) { T.map.removeLayer(T.cMarker); T.cMarker = null; }
        if (T.line) { T.map.removeLayer(T.line); T.line = null; }
        return;
      }
      var cl = [d.latitude, d.longitude];
      var hl = [d.hospitalLatitude, d.hospitalLongitude];
      var label = '<strong>' + esc(d.collectorName || 'Collector') + '</strong>' +
                  (d.vehicleNumber ? '<br>' + esc(d.vehicleNumber) : '');
      if (T.cMarker) { T.cMarker.setLatLng(cl); T.cMarker.setPopupContent(label); }
      else T.cMarker = global.L.marker(cl, { icon: truckIcon() }).addTo(T.map).bindPopup(label);
      if (T.line) T.line.setLatLngs([cl, hl]);
      else T.line = global.L.polyline([cl, hl], { color: '#7C3AED', weight: 3, dashArray: '8 5', opacity: 0.8 }).addTo(T.map);
      // Fit once; afterwards only re-fit if the vehicle drifts out of view,
      // so the viewer's own panning/zooming is not fought on every update.
      var bounds = global.L.latLngBounds([cl, hl]);
      if (!T.fitted || !T.map.getBounds().contains(cl)) {
        T.map.fitBounds(bounds, { padding: [40, 40] });
        T.fitted = true;
      }
    }

    function schedule() {
      if (pollMs > 0 && !T.stopped) T.timer = setTimeout(poll, pollMs);
    }
    function stop() { T.stopped = true; if (T.timer) clearTimeout(T.timer); }

    function poll() {
      if (T.stopped) return;
      if (global.document && global.document.hidden) { schedule(); return; }   // don't poll background tabs
      fetch(ctx + '/api/collectorLocation?wasteId=' + encodeURIComponent(wasteId),
            { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) {
          return r.json().then(function (d) { return { http: r.status, d: d }; },
                               function () { return { http: r.status, d: {} }; });
        })
        .then(function (res) {
          if (res.http === 401) { onUpdate({ error: 'signedout' }); return; }       // session ended: stop polling
          if (res.http >= 400) { onUpdate({ error: (res.d && res.d.error) || ('http_' + res.http) }); schedule(); return; }
          var d = res.d || {};
          if (known && d.status && d.status !== known) { stop(); onStatusChange(d.status, d); return; }
          known = known || d.status || null;
          d.hasPosition = MT.isValidCoord(d.latitude, d.longitude);
          d.stale = !!(d.tracking && d.hasPosition && (d.secondsSinceUpdate == null || d.secondsSinceUpdate > staleAfter));
          d.ageText = MT.formatAge(d.secondsSinceUpdate);
          // A map-drawing problem must never hide the status / distance / ETA, and must
          // never be reported to the user as a "connection problem".
          try { draw(d); } catch (err) { logError('map drawing', err); }
          onUpdate(d);
          schedule();
        })
        .catch(function (err) { logError('poll', err); onUpdate({ error: 'network' }); schedule(); });
    }

    poll();
    return { refresh: poll, stop: stop, getMap: function () { return T.map; } };
  };

  /* ------------------------------------------------------------ panel wiring
     <div class="live-track" data-waste-id=".." data-status=".." data-poll="10000">
        [data-role=map|state|collector|vehicle|distance|eta|updated]
     Every element is optional.                                               */
  MT.initTrackingPanel = function (root, ctx, extra) {
    extra = extra || {};
    function q(role) { return root.querySelector('[data-role="' + role + '"]'); }
    function setText(role, text) { var el = q(role); if (el) el.textContent = text; }
    function setState(cls, text) {
      var el = q('state');
      if (!el) return;
      el.className = cls;
      el.textContent = text;
    }
    var poll = parseInt(root.getAttribute('data-poll'), 10);
    return MT.attachTracker({
      ctx: ctx,
      wasteId: root.getAttribute('data-waste-id'),
      status: root.getAttribute('data-status'),
      mapEl: q('map'),
      pollMs: isNaN(poll) ? 10000 : poll,
      onStatusChange: extra.onStatusChange,
      onUpdate: function (d) {
        if (d.error === 'signedout') { setState('tracking-stale-chip', 'Session expired. Please sign in again.'); return; }
        if (d.error) { setState('tracking-stale-chip', 'Connection problem. Retrying…'); return; }
        if (d.collectorName) setText('collector', d.collectorName);
        if (d.vehicleNumber) setText('vehicle', d.vehicleNumber);
        if (d.status === 'ARRIVED') { setText('distance', 'At hospital'); setText('eta', 'Arrived'); }
        else {
          setText('distance', d.distanceKm != null ? d.distanceKm + ' km' : '—');
          setText('eta', d.etaMinutes != null ? '~' + d.etaMinutes + ' min' : '—');
        }
        if (!d.tracking) {
          var st = d.status;
          var msg = (st === 'COLLECTED' || st === 'DISPOSED') ? 'Tracking ended. The waste has been collected.'
                  : (st === 'PENDING' || st === 'ASSIGNED' || st === 'ACCEPTED') ? 'Tracking starts when the collector begins the pickup'
                  : 'Tracking is not active for this pickup';
          setState('tracking-wait-chip', msg);
          setText('updated', '');
        } else if (!d.hasPosition) {
          setState('tracking-wait-chip', 'Pickup started. Waiting for the collector\u2019s location\u2026');
          setText('updated', '');
        } else if (d.stale) {
          setState('tracking-stale-chip', 'Location unavailable. Using last known location');
          setText('updated', 'Last updated ' + d.ageText);
        } else {
          setState('tracking-active-chip', 'Tracking Active');
          setText('updated', 'Last updated ' + d.ageText);
        }
        if (extra.onUpdate) extra.onUpdate(d);
      }
    });
  };

})(typeof window !== 'undefined' ? window : this);
