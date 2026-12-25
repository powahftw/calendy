import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import toast from 'react-hot-toast';
import {
    GoogleCalendar,
    calendarService,
    isCalendarAuthorizationError,
    isCalendarRateLimitError,
    isGoogleCalendarConfigured,
    preloadGoogleIdentityApi
} from '../services/CalendarService';
import { saveCalendarSelection, subscribeToCalendarSelection } from '../firestoreSync';
import { getSelectedCalendarIds, type CalendarSelection } from '../firestoreSync';
import { logger } from '../utils/logger';
import { getUserFacingErrorMessage } from '../utils/userFacingErrors';
import { getEventCacheGeneration } from '../utils/eventCache';

export type CalendarConnectionStatus =
    /** No token yet, or the token lapsed and needs a user gesture to renew. */
    | 'disconnected'
    /** Connected, but the user has not picked a calendar to look at. */
    | 'needs-calendar'
    | 'connected';

export interface EnsureAccessOptions {
    /**
     * When true (explicit user gesture such as clicking "Refresh now"), GIS
     * may open a popup to mint a fresh token. Background callers leave this
     * false so expired tokens surface a calm Reconnect prompt instead of
     * flashing an unsolicited popup window.
     */
    interactive?: boolean;
}

export interface CalendarConnection {
    status: CalendarConnectionStatus;
    /** True once a fetch needed a token that could not be satisfied silently. */
    authorizationRequired: boolean;
    connecting: boolean;
    calendars: GoogleCalendar[];
    calendarsLoading: boolean;
    selection: CalendarSelection | null;
    selectionLoading: boolean;
    error: string | null;
    connect: () => Promise<boolean>;
    loadCalendars: () => Promise<void>;
    toggleCalendar: (calendar: GoogleCalendar) => Promise<boolean>;
    /** Checks for a valid token (or requests one interactively on user gesture). */
    ensureAccess: (options?: EnsureAccessOptions) => Promise<boolean>;
}

const sortCalendars = (calendars: GoogleCalendar[]): GoogleCalendar[] => (
    [...calendars].sort((a, b) => {
        if (a.primary !== b.primary) return a.primary ? -1 : 1;
        return (a.summaryOverride || a.summary || '').localeCompare(b.summaryOverride || b.summary || '');
    })
);

export const getCalendarName = (calendar: GoogleCalendar): string => (
    calendar.summaryOverride || calendar.summary || calendar.id
);

const describeError = (err: unknown, fallback: string): string => (
    isCalendarRateLimitError(err)
        ? 'Google is rate limiting requests. Try again in a minute.'
        : getUserFacingErrorMessage(err, fallback)
);

export const useCalendarConnection = (user: User | null): CalendarConnection => {
    const userUid = user?.uid ?? null;
    const userEmail = user?.email ?? null;

    const [hasToken, setHasToken] = useState(() => calendarService.hasValidToken());
    const [authorizationRequired, setAuthorizationRequired] = useState(false);
    const [connecting, setConnecting] = useState(false);
    const [calendars, setCalendars] = useState<GoogleCalendar[]>([]);
    const [calendarsLoading, setCalendarsLoading] = useState(false);
    const [selection, setSelection] = useState<CalendarSelection | null>(null);
    const [selectionLoading, setSelectionLoading] = useState(Boolean(userUid));
    const [error, setError] = useState<string | null>(null);
    const calendarsRequestInFlightRef = useRef(false);

    useEffect(() => {
        preloadGoogleIdentityApi();
    }, []);

    useEffect(() => {
        if (!userUid) {
            setSelection(null);
            setSelectionLoading(false);
            return;
        }

        setSelectionLoading(true);
        return subscribeToCalendarSelection(userUid, (next) => {
            setSelection(next);
            setSelectionLoading(false);
        });
    }, [userUid]);

    // Stay in sync with token changes from sign-in seeding, 401 clears, or
    // another open tab refreshing the token in localStorage — without ever
    // opening a background popup.
    useEffect(() => {
        const syncTokenState = () => {
            calendarService.syncFromStorage?.();
            const valid = calendarService.hasValidToken();
            setHasToken(valid);
            if (valid) setAuthorizationRequired(false);
        };

        syncTokenState();
        const unsubscribe = calendarService.subscribe?.(syncTokenState);

        const handleVisibility = () => {
            if (document.visibilityState === 'visible') syncTokenState();
        };

        window.addEventListener('focus', syncTokenState);
        document.addEventListener('visibilitychange', handleVisibility);
        return () => {
            unsubscribe?.();
            window.removeEventListener('focus', syncTokenState);
            document.removeEventListener('visibilitychange', handleVisibility);
        };
    }, [userUid]);

    const loadCalendars = useCallback(async () => {
        calendarService.syncFromStorage?.();
        if (!calendarService.hasValidToken() || calendarsRequestInFlightRef.current) return;

        const generation = getEventCacheGeneration();
        const isCurrent = () => generation === getEventCacheGeneration();

        calendarsRequestInFlightRef.current = true;
        setCalendarsLoading(true);
        try {
            const list = await calendarService.listCalendars();
            if (!isCurrent()) return;
            setCalendars(sortCalendars(list));
            setError(null);
        } catch (err) {
            if (!isCurrent()) return;
            logger.error('Failed to list Google calendars', err);

            if (isCalendarAuthorizationError(err)) {
                calendarService.clearAccessToken();
                setHasToken(false);
                setAuthorizationRequired(true);
            }
            setError(describeError(err, 'Could not load your calendars.'));
        } finally {
            calendarsRequestInFlightRef.current = false;
            if (isCurrent()) setCalendarsLoading(false);
        }
    }, []);

    /**
     * Checks whether a valid token is available. In non-interactive mode (the
     * default for background loads), an expired token flips `authorizationRequired`
     * without triggering a GIS popup flash. Interactive mode is reserved for
     * explicit user gestures like "Refresh now".
     */
    const ensureAccess = useCallback(async ({ interactive = false }: EnsureAccessOptions = {}) => {
        const generation = getEventCacheGeneration();
        calendarService.syncFromStorage?.();

        if (calendarService.hasValidToken()) {
            setHasToken(true);
            setAuthorizationRequired(false);
            return true;
        }

        if (!interactive) {
            setHasToken(false);
            setAuthorizationRequired(true);
            return false;
        }

        if (!userEmail || !isGoogleCalendarConfigured) {
            setHasToken(false);
            setAuthorizationRequired(true);
            return false;
        }

        try {
            await calendarService.requestAccessToken(userEmail);
            if (generation !== getEventCacheGeneration()) return false;
            setHasToken(true);
            setAuthorizationRequired(false);
            return true;
        } catch (err) {
            if (generation !== getEventCacheGeneration()) return false;
            logger.info('Interactive Google Calendar token refresh failed', err);
            setHasToken(false);
            setAuthorizationRequired(true);
            return false;
        }
    }, [userEmail]);

    // Only fetch the calendar list automatically during initial setup (when no
    // calendar is selected yet). Once a selection exists, CalendarPicker loads
    // the list lazily when the user opens "Change calendars".
    useEffect(() => {
        if (hasToken && !selectionLoading && !selection) {
            void loadCalendars();
        }
    }, [hasToken, loadCalendars, selection, selectionLoading]);

    const connect = useCallback(async () => {
        if (!userUid || !userEmail) {
            toast.error('Sign in to connect Google Calendar.');
            return false;
        }

        if (!isGoogleCalendarConfigured) {
            setError('Google Calendar is not configured for this deployment.');
            return false;
        }

        setConnecting(true);
        setError(null);
        const generation = getEventCacheGeneration();
        const isCurrent = () => generation === getEventCacheGeneration();

        try {
            await calendarService.requestAccessToken(userEmail);
            if (!isCurrent()) return false;
            setHasToken(true);
            setAuthorizationRequired(false);
            if (!selection) {
                await loadCalendars();
            }
            return true;
        } catch (err) {
            if (!isCurrent()) return false;
            logger.error('Google Calendar connection failed', err);
            const message = describeError(err, 'Could not connect to Google Calendar.');
            setError(message);
            toast.error(message);
            return false;
        } finally {
            if (isCurrent()) setConnecting(false);
        }
    }, [loadCalendars, selection, userEmail, userUid]);

    const toggleCalendar = useCallback(async (calendar: GoogleCalendar) => {
        if (!userUid) return false;

        const selectedIds = getSelectedCalendarIds(selection);
        const isSelected = selectedIds.includes(calendar.id);
        // A connected planner always needs at least one visible calendar.
        if (isSelected && selectedIds.length === 1) return true;

        const nextIds = isSelected
            ? selectedIds.filter((id) => id !== calendar.id)
            : [...selectedIds, calendar.id];
        const calendarById = new Map(calendars.map((item) => [item.id, item]));
        const nextNames = nextIds.map((id) => {
            const item = calendarById.get(id);
            return item ? getCalendarName(item) : id;
        });
        const next: CalendarSelection = {
            calendarId: nextIds[0],
            calendarSummary: nextNames[0],
            calendarIds: nextIds,
            calendarSummaries: nextNames,
            ...(userEmail ? { accountEmail: userEmail } : {})
        };

        const saved = await saveCalendarSelection(userUid, next);
        if (saved) {
            setSelection(next);
            setError(null);
        } else {
            toast.error('Could not save your calendar choice.');
        }
        return saved;
    }, [calendars, selection, userEmail, userUid]);

    const status: CalendarConnectionStatus = !hasToken
        ? 'disconnected'
        : selection
            ? 'connected'
            : 'needs-calendar';

    // A calendar that disappeared (unshared, deleted) should not silently show
    // an empty year.
    useEffect(() => {
        if (!selection || calendars.length === 0) return;
        const missing = getSelectedCalendarIds(selection).filter(
            (id) => !calendars.some((calendar) => calendar.id === id)
        );
        if (missing.length === 0) return;

        setError('One or more selected calendars are no longer available on this account. Update your calendar selection.');
    }, [calendars, selection]);

    return useMemo(() => ({
        status,
        authorizationRequired,
        connecting,
        calendars,
        calendarsLoading,
        selection,
        selectionLoading,
        error,
        connect,
        loadCalendars,
        toggleCalendar,
        ensureAccess
    }), [
        authorizationRequired,
        calendars,
        calendarsLoading,
        connect,
        connecting,
        ensureAccess,
        error,
        loadCalendars,
        toggleCalendar,
        selection,
        selectionLoading,
        status
    ]);
};
