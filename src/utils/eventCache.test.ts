import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    EVENT_CACHE_TTL_MS,
    setEventCacheUser,
    clearEventCache,
    isCacheFresh,
    readCachedEvents,
    subscribeToEventCache,
    writeCachedEvents
} from './eventCache';
import type { CalendarEvent } from './calendarEvents';

const EVENTS: CalendarEvent[] = [{
    id: 'a',
    title: 'Lisbon',
    start: '2026-07-14',
    end: '2026-07-16',
    allDay: true,
    styleKey: 'a',
    automaticColor: 0,
    color: 0
}];

describe('eventCache', () => {
    beforeEach(() => {
        setEventCacheUser('test-user');
        localStorage.clear();
        clearEventCache();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
        clearEventCache();
    });

    it('uses a 1-hour cache TTL', () => {
        expect(EVENT_CACHE_TTL_MS).toBe(60 * 60_000);
    });

    it('round-trips events per calendar and year', () => {
        writeCachedEvents('cal-1', 2026, EVENTS, 1000);

        expect(readCachedEvents('cal-1', 2026)).toEqual({ events: EVENTS, fetchedAt: 1000 });
        expect(readCachedEvents('cal-1', 2027)).toBeNull();
        expect(readCachedEvents('cal-2', 2026)).toBeNull();
    });

    it('treats a cache entry as stale once the TTL has passed', () => {
        const now = 10_000_000;

        expect(isCacheFresh({ events: EVENTS, fetchedAt: now - 1000 }, now)).toBe(true);
        expect(isCacheFresh({ events: EVENTS, fetchedAt: now - EVENT_CACHE_TTL_MS }, now)).toBe(false);
        expect(isCacheFresh(null, now)).toBe(false);
    });

    it('discards a record written by an older cache version', () => {
        localStorage.setItem(
            'calendy_events_v1_cal-1::2026',
            JSON.stringify({ version: 0, events: EVENTS, fetchedAt: 1000 })
        );
        clearEventCache();

        expect(readCachedEvents('cal-1', 2026)).toBeNull();
    });

    it('keeps serving events from memory when localStorage rejects the write', () => {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('quota', 'QuotaExceededError');
        });

        writeCachedEvents('cal-1', 2026, EVENTS, 1000);

        expect(readCachedEvents('cal-1', 2026)).toEqual({ events: EVENTS, fetchedAt: 1000 });
    });

    it('clears every cached calendar', () => {
        writeCachedEvents('cal-1', 2026, EVENTS, 1000);
        writeCachedEvents('cal-2', 2026, EVENTS, 1000);

        clearEventCache();

        expect(readCachedEvents('cal-1', 2026)).toBeNull();
        expect(readCachedEvents('cal-2', 2026)).toBeNull();
    });

    it('preserves the same user\'s localStorage cache across a fresh page boot while pruning foreign keys', async () => {
        writeCachedEvents('cal-1', 2026, EVENTS, 1000);
        localStorage.setItem(
            `calendy_events_v1_${JSON.stringify(['other-user', 'cal-1', 2026])}`,
            JSON.stringify({ version: 4, events: EVENTS, fetchedAt: 2000 })
        );

        vi.resetModules();
        const freshModule = await import('./eventCache');
        freshModule.setEventCacheUser('test-user');

        expect(freshModule.readCachedEvents('cal-1', 2026)).toEqual({ events: EVENTS, fetchedAt: 1000 });
        expect(localStorage.length).toBe(1);
    });

    it('syncs updated events written by another tab via storage events', () => {
        writeCachedEvents('cal-1', 2026, EVENTS, 1000);
        const listener = vi.fn();
        const unsubscribe = subscribeToEventCache(listener);

        const updatedEvents: CalendarEvent[] = [
            ...EVENTS,
            { ...EVENTS[0], id: 'b', title: 'Porto', styleKey: 'b' }
        ];
        const key = `calendy_events_v1_${JSON.stringify(['test-user', 'cal-1', 2026])}`;
        const raw = JSON.stringify({ version: 4, events: updatedEvents, fetchedAt: 5000 });
        localStorage.setItem(key, raw);

        window.dispatchEvent(new StorageEvent('storage', { key, newValue: raw }));

        expect(listener).toHaveBeenCalledTimes(1);
        expect(readCachedEvents('cal-1', 2026)).toEqual({ events: updatedEvents, fetchedAt: 5000 });
        unsubscribe();
    });

    it('never reuses another account\'s copy of a shared calendar', () => {
        writeCachedEvents('shared-cal', 2026, EVENTS);
        setEventCacheUser('other-user');
        expect(readCachedEvents('shared-cal', 2026)).toBeNull();
        expect(localStorage.length).toBe(0);
    });

    it('does not read or write events while signed out', () => {
        setEventCacheUser(null);
        writeCachedEvents('cal-1', 2026, EVENTS);
        expect(readCachedEvents('cal-1', 2026)).toBeNull();
        expect(localStorage.length).toBe(0);
    });
});
