package com.meditrack.util;

import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * TrackingUtil
 * -------------
 * Single source of truth for live-tracking rules, so the collector page,
 * hospital dashboard, waste-journey page and the JSON API can never disagree.
 *
 * Tracking is ACTIVE only while the collector is travelling to / waiting at
 * the hospital:  EN_ROUTE  and  ARRIVED.
 * It is NOT active before the pickup is started (ASSIGNED / ACCEPTED) and it
 * stops as soon as the waste is COLLECTED / DISPOSED / OVERDUE / CANCELLED.
 */
public final class TrackingUtil {

    private TrackingUtil() {}

    public static final Set<String> TRACKING_STATUSES =
            Collections.unmodifiableSet(new HashSet<>(Arrays.asList("EN_ROUTE", "ARRIVED")));

    /** Average city driving speed used for the rough ETA (km/h). */
    public static final double ETA_SPEED_KMH = 30.0;

    public static boolean isTracking(String status) {
        return status != null && TRACKING_STATUSES.contains(status);
    }

    /** Valid WGS-84 coordinate, and not the "unset" 0,0 placeholder. */
    public static boolean isValidCoord(double lat, double lng) {
        if (Double.isNaN(lat) || Double.isNaN(lng) || Double.isInfinite(lat) || Double.isInfinite(lng)) return false;
        if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
        return !(lat == 0 && lng == 0);
    }

    /** Null-safe, type-safe conversion of a Mongo value to double (NaN when absent). */
    public static double toDouble(Object o) {
        return (o instanceof Number) ? ((Number) o).doubleValue() : Double.NaN;
    }

    public static boolean isValidCoord(Object lat, Object lng) {
        return isValidCoord(toDouble(lat), toDouble(lng));
    }

    /** Locale-independent coordinate text for URLs / HTML ("17.385044", never "17,385044" or "1.0E-4"). */
    public static String formatCoord(double v) {
        return String.format(Locale.US, "%.6f", v);
    }

    /** Whole seconds since the ISO-8601 instant, or -1 if missing / unparsable. */
    public static long secondsSince(String isoInstant) {
        if (isoInstant == null) return -1;
        try {
            long s = Duration.between(Instant.parse(isoInstant), Instant.now()).getSeconds();
            return Math.max(0, s);
        } catch (Exception e) {
            return -1;
        }
    }

    public static int etaMinutes(double distanceKm) {
        return (int) Math.ceil((distanceKm / ETA_SPEED_KMH) * 60.0);
    }
}
