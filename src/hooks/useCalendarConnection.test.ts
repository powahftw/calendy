import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from 'firebase/auth';
import type { CalendarSelection } from '../firestoreSync';
import { setEventCacheUser } from '../utils/eventCache';

const mocks = vi.hoisted(() => ({
    hasValidToken: vi.fn(() => true),
    listCalendars: vi.fn(),
    clearAccessToken: vi.fn(),
    requestAccessToken: vi.fn(),
    syncFromStorage: vi.fn(),
    selection: null as CalendarSelection | null,
}));
vi.mock('../services/CalendarService', async (importOriginal) => ({
    ...await importOriginal<typeof import('../services/CalendarService')>(),
    isGoogleCalendarConfigured: true,
    preloadGoogleIdentityApi: vi.fn(),
    calendarService: {
        hasValidToken: () => mocks.hasValidToken(),
        listCalendars: mocks.listCalendars,
        clearAccessToken: mocks.clearAccessToken,
        requestAccessToken: (...args: unknown[]) => mocks.requestAccessToken(...args),
        syncFromStorage: () => mocks.syncFromStorage(),
        subscribe: () => () => { },
    },
}));
vi.mock('../firestoreSync', () => ({
    subscribeToCalendarSelection: (_uid: string, callback: (selection: CalendarSelection | null) => void) => {
        callback(mocks.selection);
        return vi.fn();
    },
    getSelectedCalendarIds: (selection: CalendarSelection | null) => (selection ? [selection.calendarId] : []),
    saveCalendarSelection: vi.fn(),
}));

import { CalendarAuthorizationRequiredError } from '../services/CalendarService';
import { useCalendarConnection } from './useCalendarConnection';

describe('calendar connection lifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.hasValidToken.mockReturnValue(true);
        mocks.listCalendars.mockResolvedValue([]);
        mocks.requestAccessToken.mockResolvedValue('fresh-token');
        mocks.selection = null;
        setEventCacheUser('first');
    });

    it('does not clear the new account token when an old calendar request rejects', async () => {
        let reject!: (error: Error) => void;
        mocks.listCalendars.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
        const hook = renderHook(() => useCalendarConnection({ uid: 'first', email: 'first@example.com' } as User));
        await waitFor(() => expect(mocks.listCalendars).toHaveBeenCalledTimes(1));
        hook.unmount();
        setEventCacheUser('second');
        await act(async () => reject(new CalendarAuthorizationRequiredError('Old session')));
        expect(mocks.clearAccessToken).not.toHaveBeenCalled();
    });

    it('never triggers an OAuth popup on mount or focus when the token is expired', async () => {
        mocks.hasValidToken.mockReturnValue(false);
        mocks.selection = { calendarId: 'cal-1', calendarSummary: 'Primary' };

        const { result } = renderHook(() => useCalendarConnection({ uid: 'first', email: 'first@example.com' } as User));

        act(() => {
            window.dispatchEvent(new Event('focus'));
            document.dispatchEvent(new Event('visibilitychange'));
        });

        expect(mocks.requestAccessToken).not.toHaveBeenCalled();

        // Non-interactive ensureAccess reports missing access without popping GIS.
        let allowed = true;
        await act(async () => {
            allowed = await result.current.ensureAccess();
        });
        expect(allowed).toBe(false);
        expect(result.current.authorizationRequired).toBe(true);
        expect(mocks.requestAccessToken).not.toHaveBeenCalled();

        // Interactive ensureAccess (user click) requests a fresh token.
        await act(async () => {
            allowed = await result.current.ensureAccess({ interactive: true });
        });
        expect(allowed).toBe(true);
        expect(mocks.requestAccessToken).toHaveBeenCalledWith('first@example.com');
    });

    it('lazy-loads calendars when a selection already exists', async () => {
        mocks.selection = { calendarId: 'cal-1', calendarSummary: 'Primary' };

        const { result } = renderHook(() => useCalendarConnection({ uid: 'first', email: 'first@example.com' } as User));

        expect(mocks.listCalendars).not.toHaveBeenCalled();

        await act(async () => {
            await result.current.loadCalendars();
        });
        expect(mocks.listCalendars).toHaveBeenCalledTimes(1);
    });
});
