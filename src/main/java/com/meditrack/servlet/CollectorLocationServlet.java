package com.meditrack.servlet;

import com.google.gson.Gson;
import com.meditrack.util.MongoDBConnection;
import com.meditrack.util.RouteOptimizer;
import com.meditrack.util.TrackingUtil;
import com.mongodb.client.MongoDatabase;
import org.bson.Document;
import org.bson.types.ObjectId;
import javax.servlet.ServletException;
import javax.servlet.annotation.WebServlet;
import javax.servlet.http.*;
import java.io.IOException;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * CollectorLocationServlet  —  /api/collectorLocation
 * -----------------------------------------------------
 *  POST  (collector browser)  wasteId, latitude, longitude   [x-www-form-urlencoded]
 *        Stores the collector's real GPS position on the waste record, but ONLY
 *        while tracking is active (EN_ROUTE / ARRIVED) and ONLY for the collector
 *        the record is assigned to.
 *
 *  GET   ?wasteId=...         (hospital / collector / admin browser, polled)
 *        Returns everything a tracking UI needs in one call: status, tracking flag,
 *        hospital coordinates, collector name/vehicle, the collector's last known
 *        position (only while tracking), its age, distance and a rough ETA.
 *
 * Access rules (the id of a waste record is not a secret, so every call is checked):
 *   ADMIN           any record
 *   HOSPITAL_STAFF  only records of their own hospital
 *   COLLECTOR       only records assigned to them
 */
@WebServlet("/api/collectorLocation")
public class CollectorLocationServlet extends HttpServlet {

    private static final Gson GSON = new Gson();

    // ───────────────────────────── POST ─────────────────────────────
    @Override
    protected void doPost(HttpServletRequest req, HttpServletResponse resp) throws ServletException, IOException {
        HttpSession session = req.getSession(false);
        String collectorId = session == null ? null : (String) session.getAttribute("collectorId");
        if (collectorId == null || !"COLLECTOR".equals(session.getAttribute("role"))) {
            json(resp, 403, "error", "collector_only"); return;
        }

        String wasteId = req.getParameter("wasteId");
        String latStr  = req.getParameter("latitude");
        String lngStr  = req.getParameter("longitude");
        if (wasteId == null || latStr == null || lngStr == null) {
            json(resp, 400, "error", "wasteId, latitude and longitude are required"); return;
        }

        double lat, lng;
        try {
            lat = Double.parseDouble(latStr.trim());
            lng = Double.parseDouble(lngStr.trim());
        } catch (NumberFormatException e) {
            json(resp, 400, "error", "invalid_coordinates"); return;
        }
        if (!TrackingUtil.isValidCoord(lat, lng)) {
            json(resp, 400, "error", "invalid_coordinates"); return;
        }

        ObjectId wasteOid;
        try { wasteOid = new ObjectId(wasteId); }
        catch (IllegalArgumentException e) { json(resp, 400, "error", "invalid_waste_id"); return; }

        MongoDatabase db = MongoDBConnection.getDatabase();
        Document waste = db.getCollection("wasteRecords").find(new Document("_id", wasteOid)).first();
        if (waste == null) { json(resp, 404, "error", "not_found"); return; }

        // A collector may only report a position for a pickup that is theirs.
        if (!collectorId.equals(waste.getString("assignedCollectorId"))) {
            json(resp, 403, "error", "not_your_pickup"); return;
        }

        String status = waste.getString("status");
        if (!TrackingUtil.isTracking(status)) {
            // Not an error: tells the browser to stop sending for this pickup.
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("tracking", false);
            r.put("status", status);
            write(resp, 200, r);
            return;
        }

        db.getCollection("wasteRecords").updateOne(
                new Document("_id", wasteOid),
                new Document("$set", new Document("collectorLatitude", lat)
                        .append("collectorLongitude", lng)
                        .append("lastLocationUpdate", Instant.now().toString())));

        Map<String, Object> r = new LinkedHashMap<>();
        r.put("tracking", true);
        r.put("status", status);
        write(resp, 200, r);
    }

    // ───────────────────────────── GET ──────────────────────────────
    @Override
    protected void doGet(HttpServletRequest req, HttpServletResponse resp) throws ServletException, IOException {
        HttpSession session = req.getSession(false);
        if (session == null || session.getAttribute("role") == null) {
            json(resp, 401, "error", "not_authenticated"); return;
        }
        String role = (String) session.getAttribute("role");

        String wasteId = req.getParameter("wasteId");
        if (wasteId == null || wasteId.trim().isEmpty()) { json(resp, 400, "error", "wasteId_required"); return; }

        ObjectId wasteOid;
        try { wasteOid = new ObjectId(wasteId.trim()); }
        catch (IllegalArgumentException e) { json(resp, 400, "error", "invalid_waste_id"); return; }

        MongoDatabase db = MongoDBConnection.getDatabase();
        Document waste = db.getCollection("wasteRecords").find(new Document("_id", wasteOid)).first();
        if (waste == null) { json(resp, 404, "error", "not_found"); return; }

        // ── authorisation ──
        String assignedCollectorId = waste.getString("assignedCollectorId");
        boolean allowed;
        if ("ADMIN".equals(role)) {
            allowed = true;
        } else if ("HOSPITAL_STAFF".equals(role)) {
            String myHospital = (String) session.getAttribute("hospitalId");
            allowed = myHospital != null && myHospital.equals(waste.getString("hospitalId"));
        } else if ("COLLECTOR".equals(role)) {
            String myCollector = (String) session.getAttribute("collectorId");
            allowed = myCollector != null && myCollector.equals(assignedCollectorId);
        } else {
            allowed = false;
        }
        if (!allowed) { json(resp, 403, "error", "forbidden"); return; }

        String status = waste.getString("status");
        boolean tracking = TrackingUtil.isTracking(status);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("status", status);
        out.put("tracking", tracking);
        out.put("wasteType", waste.getString("wasteType"));

        // ── hospital (destination) ──
        double hLat = Double.NaN, hLng = Double.NaN;
        String hospitalId = waste.getString("hospitalId");
        if (hospitalId != null) {
            try {
                Document hospital = db.getCollection("hospitals")
                        .find(new Document("_id", new ObjectId(hospitalId))).first();
                if (hospital != null) {
                    out.put("hospitalName", hospital.getString("name"));
                    hLat = TrackingUtil.toDouble(hospital.get("latitude"));
                    hLng = TrackingUtil.toDouble(hospital.get("longitude"));
                }
            } catch (IllegalArgumentException ignored) { /* malformed id on an old record */ }
        }
        boolean hospitalOk = TrackingUtil.isValidCoord(hLat, hLng);
        if (hospitalOk) {
            out.put("hospitalLatitude", hLat);
            out.put("hospitalLongitude", hLng);
        }
        if (out.get("hospitalName") == null && waste.getString("hospitalName") != null) {
            out.put("hospitalName", waste.getString("hospitalName"));
        }

        // ── collector ──
        if (assignedCollectorId != null) {
            try {
                Document collector = db.getCollection("collectors")
                        .find(new Document("_id", new ObjectId(assignedCollectorId))).first();
                if (collector != null) {
                    if (collector.getString("fullName") != null)      out.put("collectorName", collector.getString("fullName"));
                    if (collector.getString("vehicleNumber") != null) out.put("vehicleNumber", collector.getString("vehicleNumber"));
                }
            } catch (IllegalArgumentException ignored) { }
        }

        // ── live position: exposed ONLY while tracking is active ──
        if (tracking) {
            double cLat = TrackingUtil.toDouble(waste.get("collectorLatitude"));
            double cLng = TrackingUtil.toDouble(waste.get("collectorLongitude"));
            if (TrackingUtil.isValidCoord(cLat, cLng)) {
                out.put("latitude", cLat);
                out.put("longitude", cLng);
                String last = waste.getString("lastLocationUpdate");
                if (last != null) {
                    out.put("lastLocationUpdate", last);
                    long age = TrackingUtil.secondsSince(last);
                    if (age >= 0) out.put("secondsSinceUpdate", age);
                }
                if (hospitalOk) {
                    double km = RouteOptimizer.haversineDistanceKm(cLat, cLng, hLat, hLng);
                    out.put("distanceKm", Math.round(km * 10.0) / 10.0);
                    out.put("etaMinutes", TrackingUtil.etaMinutes(km));
                }
            }
        }

        write(resp, 200, out);
    }

    // ───────────────────────────── helpers ──────────────────────────
    private static void json(HttpServletResponse resp, int code, String key, String value) throws IOException {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put(key, value);
        write(resp, code, m);
    }

    private static void write(HttpServletResponse resp, int code, Map<String, Object> body) throws IOException {
        resp.setStatus(code);
        resp.setContentType("application/json");
        resp.setCharacterEncoding("UTF-8");
        resp.setHeader("Cache-Control", "no-store");
        resp.getWriter().print(GSON.toJson(body));
    }
}
