import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    calendarService,
    isCalendarAuthorizationError,
    isCalendarRateLimitError
} from '../services/CalendarService';
import type { EnsureAccessOptions } from './useCalendarConnection';
import { CalendarEvent, toCalendarEvents } from '../utils/calendarEvents';
import {
    EVENT_CACHE_TTL_MS,
    getEventCacheGeneration,
    isCacheFresh,
    readCachedEvents,
    subscribeToEventCache,
    writeCachedEvents
} from '../utils/eventCache';
import { logger } from '../utils/logger';
import { getUserFacingErrorMessage } from '../utils/userFacingErrors';

/** The years a view spans, so events are fetched and cached year by year. */
const getViewYears = (year: number, startMonth: number, monthsToShow: number): number[] => (
    [...new Set(
        Array.from({ length: monthsToShow }, (_, i) => year + Math.floor((startMonth + i) / 12))
    )]
);

/** Google wants RFC3339 instants; a whole local year is [Jan 1, next Jan 1). */
const getYearBounds = (year: number) => ({
    timeMin: new Date(year, 0, 1).toISOString(),
    timeMax: new Date(year + 1, 0, 1).toISOString()
});

export interface CalendarEventsState {
    events: CalendarEvent[];
    loading: boolean;
    /** True while refreshing in the background with cached events on screen. */
    refreshing: boolean;
    error: string | null;
    lastFetchedAt: number | null;
    refresh: () => Promise<void>;
}

interface UseCalendarEventsOptions {
    calendarIds?: string[];
    /** Backward-compatible shorthand for one calendar. */
    calendarId?: string | null;
    year: number;
    startMonth: number;
    monthsToShow: number;
    /** Checks for a valid token (or requests one interactively on explicit refresh). */
    ensureAccess: (options?: EnsureAccessOptions) => Promise<boolean>;
    /** Triggers a background load when a lapsed token is restored. */
    hasToken?: boolean;
}

const collectCached = (calendarId: string, years: number[]) => {
    const events: CalendarEvent[] = [];
    const staleYears: number[] = [];
    let oldestFetchedAt: number | null = null;

    for (const year of years) {
        const cached = readCachedEvents(calendarId, year);
        if (cached) {
            events.push(...cached.events);
            oldestFetchedAt = oldestFetchedAt === null
                ? cached.fetchedAt
                : Math.min(oldestFetchedAt, cached.fetchedAt);
        }

        if (!isCacheFresh(cached)) staleYears.push(year);
    }

    return { events, staleYears, oldestFetchedAt, hasAnyCache: events.length > 0 || oldestFetchedAt !== null };
};

const namespaceEvents = (events: CalendarEvent[], calendarId: string): CalendarEvent[] => (
    events.map((event) => ({
        ...event,
        id: `${calendarId}:${event.id}`,
        styleKey: `${calendarId}:${event.styleKey}`
    }))
);

/**
 * Reads events straight from Google, cached client-side per calendar-year.
 * Nothing here is persisted server side - Firestore only holds which calendar
 * to read.
 */
export const useCalendarEvents = ({
    calendarIds: requestedCalendarIds,
    calendarId,
    year,
    startMonth,
    monthsToShow,
    ensureAccess,
    hasToken
}: UseCalendarEventsOptions): CalendarEventsState => {
    const [events, setEvents] = useState<CalendarEvent[]>([]);
    const [loading, setLoading] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [lastFetchedAt, setLastFetchedAt] = useState<number | null>(null);
    // Identifies what the in-flight load is fetching, so a load for a
    // *different* calendar or range is never swallowed by the re-entrancy
    // guard, and a superseded response is never written to state.
    const inFlightKeyRef = useRef<string | null>(null);
    const latestRequestRef = useRef(0);
    const prevHasTokenRef = useRef(hasToken);

    useEffect(() => () => {
        latestRequestRef.current += 1;
        inFlightKeyRef.current = null;
    }, []);

    const years = useMemo(
        () => getViewYears(year, startMonth, monthsToShow),
        [monthsToShow, startMonth, year]
    );
    const yearsKey = years.join(',');
    const requestedIdsKey = JSON.stringify(requestedCalendarIds?.length
        ? requestedCalendarIds
        : calendarId ? [calendarId] : []);
    const calendarIds = useMemo(
        () => requestedCalendarIds?.length ? [...new Set(requestedCalendarIds)] : calendarId ? [calendarId] : [],
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [requestedIdsKey]
    );
    const calendarIdsKey = JSON.stringify(calendarIds);

    const load = useCallback(async (force: boolean) => {
        if (calendarIds.length === 0) {
            latestRequestRef.current += 1;
            inFlightKeyRef.current = null;
            setEvents([]);
            setLastFetchedAt(null);
            setLoading(false);
            setRefreshing(false);
            setError(null);
            return;
        }

        const requestKey = `${calendarIdsKey}|${years.join(',')}`;
        // Only skip when an identical load is already running.
        if (inFlightKeyRef.current === requestKey) return;

        const requestId = ++latestRequestRef.current;
        const generation = getEventCacheGeneration();
        const isCurrent = () => latestRequestRef.current === requestId
            && generation === getEventCacheGeneration();

        const cachedByCalendar = calendarIds.map((id) => ({ id, ...collectCached(id, years) }));
        const cachedEvents = cachedByCalendar.flatMap(({ id, events: cached }) => (
            calendarIds.length === 1 ? cached : namespaceEvents(cached, id)
        ));
        const cachedDates = cachedByCalendar
            .map(({ oldestFetchedAt }) => oldestFetchedAt)
            .filter((value): value is number => value !== null);
        const hasAnyCache = cachedByCalendar.some(({ hasAnyCache: hasCache }) => hasCache);
        const oldestFetchedAt = cachedDates.length ? Math.min(...cachedDates) : null;
        const fetches = cachedByCalendar.flatMap(({ id, staleYears }) => (
            (force ? years : staleYears).map((fetchYear) => ({ id, year: fetchYear }))
        ));

        // Show whatever is cached immediately, even when it is stale.
        if (hasAnyCache) {
            setEvents(cachedEvents);
            setLastFetchedAt(oldestFetchedAt);
        } else {
            setEvents([]);
            setLastFetchedAt(null);
        }

        if (fetches.length === 0) {
            setError(null);
            return;
        }

        inFlightKeyRef.current = requestKey;
        if (hasAnyCache) setRefreshing(true);
        else setLoading(true);

        try {
            // Only allow an interactive OAuth popup on an explicit user-triggered
            // refresh (`force === true`). Background loads check silently and let
            // the UI offer a Reconnect button if the token has expired.
            const hasAccess = await ensureAccess({ interactive: force });
            if (!isCurrent()) return;
            if (!hasAccess) {
                if (isCurrent() && !hasAnyCache) {
                    setError('Reconnect Google Calendar to load your events.');
                }
                return;
            }

            const fetchedAt = Date.now();
            const fetchedYears = await Promise.all(
                fetches.map(async ({ id, year: fetchYear }) => {
                    const { timeMin, timeMax } = getYearBounds(fetchYear);
                    const googleEvents = await calendarService.listEvents(id, timeMin, timeMax);
                    return { id, year: fetchYear, events: toCalendarEvents(googleEvents) };
                })
            );

            // Logout, unmount, or an account/range change invalidates this work.
            if (!isCurrent()) return;
            for (const fetched of fetchedYears) {
                writeCachedEvents(fetched.id, fetched.year, fetched.events, fetchedAt);
            }

            // A newer load (calendar switch, range change) has taken over.
            if (!isCurrent()) return;

            // Re-read so untouched years keep their cached copies.
            const merged = calendarIds.map((id) => ({ id, ...collectCached(id, years) }));
            setEvents(merged.flatMap(({ id, events: calendarEvents }) => (
                calendarIds.length === 1 ? calendarEvents : namespaceEvents(calendarEvents, id)
            )));
            const fetchedDates = merged
                .map(({ oldestFetchedAt: date }) => date)
                .filter((value): value is number => value !== null);
            setLastFetchedAt(fetchedDates.length ? Math.min(...fetchedDates) : null);
            setError(null);
        } catch (err) {
            logger.error('Failed to load Google Calendar events', err);
            if (!isCurrent()) return;

            if (isCalendarAuthorizationError(err)) {
                calendarService.clearAccessToken();
                setError('Reconnect Google Calendar to load your events.');
            } else if (isCalendarRateLimitError(err)) {
                setError('Google is rate limiting requests. Showing the last cached events.');
            } else {
                setError(getUserFacingErrorMessage(err, 'Could not load events from Google Calendar.'));
            }
        } finally {
            if (inFlightKeyRef.current === requestKey) inFlightKeyRef.current = null;
            if (isCurrent()) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [calendarIds, calendarIdsKey, ensureAccess, years]);

    useEffect(() => {
        void load(false);
        // `years` is captured through `load`; yearsKey keeps the effect stable
        // when the array identity changes but its contents do not.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [calendarIdsKey, yearsKey]);

    // When a lapsed token is restored (user clicked Reconnect, or another tab
    // refreshed it), load any missing or stale years immediately.
    useEffect(() => {
        const wasMissingToken = prevHasTokenRef.current === false;
        prevHasTokenRef.current = hasToken;
        if (wasMissingToken && hasToken) {
            void load(false);
        }
    }, [hasToken, load]);

    // When another tab refreshes cached events in localStorage, adopt them
    // immediately so this tab stays fresh without issuing a duplicate fetch.
    useEffect(() => {
        if (calendarIds.length === 0) return;

        return subscribeToEventCache(() => {
            const cachedByCalendar = calendarIds.map((id) => ({ id, ...collectCached(id, years) }));
            const hasAnyCache = cachedByCalendar.some(({ hasAnyCache: hasCache }) => hasCache);
            if (!hasAnyCache) return;

            setEvents(cachedByCalendar.flatMap(({ id, events: cached }) => (
                calendarIds.length === 1 ? cached : namespaceEvents(cached, id)
            )));
            const cachedDates = cachedByCalendar
                .map(({ oldestFetchedAt }) => oldestFetchedAt)
                .filter((value): value is number => value !== null);
            setLastFetchedAt(cachedDates.length ? Math.min(...cachedDates) : null);

            const hasStale = cachedByCalendar.some(({ staleYears }) => staleYears.length > 0);
            if (!hasStale) setError(null);
        });
    }, [calendarIds, calendarIdsKey, years, yearsKey]);

    useEffect(() => {
        if (calendarIds.length === 0) return;

        const refreshIfStale = () => {
            if (document.visibilityState === 'hidden') return;
            void load(false);
        };

        // The TTL only bites when the app is actually being looked at, so poll
        // on an interval and on refocus rather than waking a background tab.
        const interval = window.setInterval(refreshIfStale, EVENT_CACHE_TTL_MS);
        window.addEventListener('focus', refreshIfStale);
        document.addEventListener('visibilitychange', refreshIfStale);

        return () => {
            window.clearInterval(interval);
            window.removeEventListener('focus', refreshIfStale);
            document.removeEventListener('visibilitychange', refreshIfStale);
        };
    }, [calendarIds.length, calendarIdsKey, load]);

    const refresh = useCallback(() => load(true), [load]);

    return useMemo(() => ({
        events,
        loading,
        refreshing,
        error,
        lastFetchedAt,
        refresh
    }), [error, events, lastFetchedAt, loading, refresh, refreshing]);
};
