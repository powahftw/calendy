import type { CalendarEvent } from './calendarEvents';
import { logger } from './logger';

/**
 * Calendar events are cached per calendar and per year in localStorage. Google
 * Calendar's read quota is generous but not unlimited, and a 1 hour TTL keeps
 * a normally-used app well inside the free tier while matching the lifetime of
 * a Google OAuth access token.
 *
 * Everything here degrades to an in-memory map when localStorage is
 * unavailable or full, so a private-mode browser or a quota-exceeded origin
 * still works - it just refetches more often.
 */
export const EVENT_CACHE_TTL_MS = 60 * 60_000;

const CACHE_PREFIX = 'calendy_events_v1_';
// v4 adds canonical Google Calendar links for opening events outside Calendy.
const CACHE_VERSION = 4;

export interface CachedEvents {
    events: CalendarEvent[];
    fetchedAt: number;
}

interface CacheRecord extends CachedEvents {
    version: number;
}

const memoryCache = new Map<string, CacheRecord>();
const listeners = new Set<() => void>();
let userUid: string | null = null;
let generation = 0;

export const getEventCacheGeneration = () => generation;

const isKeyForUser = (key: string, targetUid: string): boolean => {
    if (!key.startsWith(CACHE_PREFIX)) return false;

    try {
        const parsed: unknown = JSON.parse(key.slice(CACHE_PREFIX.length));
        return Array.isArray(parsed) && parsed[0] === targetUid;
    } catch {
        return false;
    }
};

const notifyListeners = () => {
    for (const listener of listeners) listener();
};

const handleStorageEvent = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== localStorage) return;

    if (event.key === null) {
        memoryCache.clear();
        notifyListeners();
        return;
    }

    if (!event.key.startsWith(CACHE_PREFIX)) return;

    if (event.newValue === null) {
        memoryCache.delete(event.key);
        notifyListeners();
        return;
    }

    if (!userUid || !isKeyForUser(event.key, userUid)) return;

    try {
        const parsed: unknown = JSON.parse(event.newValue);
        if (isCacheRecord(parsed)) {
            memoryCache.set(event.key, parsed);
            notifyListeners();
        }
    } catch (error) {
        logger.warn('Ignoring invalid event cache update from another tab', error);
    }
};

/**
 * Notifies listeners when another tab updates or clears cached calendar events
 * in localStorage, preventing redundant refreshes across open tabs.
 */
export const subscribeToEventCache = (listener: () => void): (() => void) => {
    const shouldAttach = listeners.size === 0 && typeof window !== 'undefined';
    listeners.add(listener);
    if (shouldAttach) {
        window.addEventListener('storage', handleStorageEvent);
    }

    return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && typeof window !== 'undefined') {
            window.removeEventListener('storage', handleStorageEvent);
        }
    };
};

export const setEventCacheUser = (nextUserUid: string | null) => {
    if (nextUserUid !== null && nextUserUid === userUid) return;

    if (nextUserUid === null) {
        clearEventCache();
        userUid = null;
        return;
    }

    // Preserve this user's persisted cache across page reloads while still
    // invalidating in-flight work and removing any other account's entries.
    generation += 1;
    memoryCache.clear();
    userUid = nextUserUid;

    if (typeof localStorage === 'undefined') return;

    try {
        const foreignKeys: string[] = [];
        for (let i = 0; i < localStorage.length; i += 1) {
            const key = localStorage.key(i);
            if (key?.startsWith(CACHE_PREFIX) && !isKeyForUser(key, nextUserUid)) {
                foreignKeys.push(key);
            }
        }

        for (const key of foreignKeys) localStorage.removeItem(key);
    } catch (error) {
        logger.warn('Failed to prune foreign calendar event cache entries', error);
    }
};

const getCacheKey = (calendarId: string, year: number) => `${CACHE_PREFIX}${JSON.stringify([userUid, calendarId, year])}`;

const isCacheRecord = (value: unknown): value is CacheRecord => {
    if (!value || typeof value !== 'object') return false;

    const record = value as Record<string, unknown>;
    return record.version === CACHE_VERSION
        && Array.isArray(record.events)
        && typeof record.fetchedAt === 'number';
};

export const isCacheFresh = (cached: CachedEvents | null, now = Date.now()): boolean => (
    cached !== null && now - cached.fetchedAt < EVENT_CACHE_TTL_MS
);

export const readCachedEvents = (calendarId: string, year: number): CachedEvents | null => {
    if (!userUid) return null;
    const key = getCacheKey(calendarId, year);
    const fromMemory = memoryCache.get(key);
    if (fromMemory) return { events: fromMemory.events, fetchedAt: fromMemory.fetchedAt };

    if (typeof localStorage === 'undefined') return null;

    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;

        const parsed: unknown = JSON.parse(raw);
        if (!isCacheRecord(parsed)) {
            localStorage.removeItem(key);
            return null;
        }

        memoryCache.set(key, parsed);
        return { events: parsed.events, fetchedAt: parsed.fetchedAt };
    } catch (error) {
        logger.warn('Failed to read cached calendar events', error);
        return null;
    }
};

export const writeCachedEvents = (calendarId: string, year: number, events: CalendarEvent[], fetchedAt = Date.now()) => {
    if (!userUid) return;
    const key = getCacheKey(calendarId, year);
    const record: CacheRecord = { version: CACHE_VERSION, events, fetchedAt };
    memoryCache.set(key, record);

    if (typeof localStorage === 'undefined') return;

    try {
        localStorage.setItem(key, JSON.stringify(record));
    } catch (error) {
        // Most likely a quota error on a very busy calendar. Drop every other
        // cached year and retry once; if it still fails, memory-only is fine.
        logger.warn('Calendar event cache write failed, pruning other years', error);
        clearEventCache({ exceptKey: key });

        try {
            localStorage.setItem(key, JSON.stringify(record));
        } catch {
            logger.warn('Calendar event cache is memory-only for this session');
        }
    }
};

export const clearEventCache = (options: { exceptKey?: string } = {}) => {
    if (!options.exceptKey) generation += 1;
    for (const key of memoryCache.keys()) {
        if (key !== options.exceptKey) memoryCache.delete(key);
    }

    if (typeof localStorage === 'undefined') return;

    try {
        const staleKeys: string[] = [];
        for (let i = 0; i < localStorage.length; i += 1) {
            const key = localStorage.key(i);
            if (key?.startsWith(CACHE_PREFIX) && key !== options.exceptKey) staleKeys.push(key);
        }

        for (const key of staleKeys) localStorage.removeItem(key);
    } catch (error) {
        logger.warn('Failed to clear calendar event cache', error);
    }
};
