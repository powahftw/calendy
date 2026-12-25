import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const importCalendarService = async () => {
    vi.resetModules();
    vi.stubEnv('VITE_GOOGLE_CALENDAR_CLIENT_ID', 'test-client-id');
    return import('./CalendarService');
};

/** Stands up a token client whose requestAccessToken resolves immediately. */
const stubGoogleIdentity = (response: Record<string, unknown> = { access_token: 'granted-token', expires_in: 3600 }) => {
    const requestAccessToken = vi.fn();
    const initTokenClient = vi.fn((config: { callback: (res: unknown) => void }) => {
        requestAccessToken.mockImplementation(() => config.callback(response));
        return { requestAccessToken };
    });

    window.google = { accounts: { oauth2: { initTokenClient } } } as typeof window.google;
    return { initTokenClient, requestAccessToken };
};

const okResponse = (body: unknown) => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body)
});

describe('CalendarService', () => {
    beforeEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        localStorage.clear();
        sessionStorage.clear();
        delete window.google;
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        localStorage.clear();
        sessionStorage.clear();
        delete window.google;
    });

    it('requests the read-only scope', async () => {
        const { GOOGLE_CALENDAR_SCOPE } = await importCalendarService();
        expect(GOOGLE_CALENDAR_SCOPE).toBe('https://www.googleapis.com/auth/calendar.readonly');
    });

    it('passes login_hint and a blank prompt when asking for a token', async () => {
        const { CalendarService, GOOGLE_CALENDAR_SCOPE } = await importCalendarService();
        const { initTokenClient, requestAccessToken } = stubGoogleIdentity();

        const service = new CalendarService();
        service.setUser('user-1');
        await expect(service.requestAccessToken('user@example.com')).resolves.toBe('granted-token');

        expect(initTokenClient).toHaveBeenCalledWith(expect.objectContaining({
            client_id: 'test-client-id',
            scope: GOOGLE_CALENDAR_SCOPE,
            include_granted_scopes: true,
            prompt: '',
            login_hint: 'user@example.com'
        }));
        expect(requestAccessToken).toHaveBeenCalledWith({ prompt: '' });
    });

    it('reuses a token stored in localStorage across instances and tabs', async () => {
        const { CalendarService } = await importCalendarService();
        stubGoogleIdentity();

        const first = new CalendarService();
        first.setUser('user-1');
        await first.requestAccessToken('user@example.com');

        // A reload, new tab, or iOS PWA restore builds a fresh instance.
        const second = new CalendarService();
        second.setUser('user-1');
        expect(second.hasValidToken()).toBe(true);
    });

    it('seeds a token obtained from Firebase sign-in without invoking GIS', async () => {
        const { CalendarService } = await importCalendarService();
        const { initTokenClient } = stubGoogleIdentity();
        const listener = vi.fn();

        const service = new CalendarService();
        const unsubscribe = service.subscribe(listener);
        service.seedAccessToken('user-1', 'firebase-oauth-token');

        expect(service.hasValidToken()).toBe(true);
        await expect(service.requestAccessToken('user@example.com')).resolves.toBe('firebase-oauth-token');
        expect(initTokenClient).not.toHaveBeenCalled();
        expect(listener).toHaveBeenCalled();
        unsubscribe();
    });

    it('syncs tokens refreshed or cleared by another tab via storage events', async () => {
        const { CalendarService } = await importCalendarService();
        const service = new CalendarService();
        service.setUser('user-1');
        const listener = vi.fn();
        const unsubscribe = service.subscribe(listener);

        expect(service.hasValidToken()).toBe(false);

        const stored = JSON.stringify({
            userUid: 'user-1',
            token: 'other-tab-token',
            expiresAt: Date.now() + 3600_000
        });
        localStorage.setItem('calendy_gcal_token', stored);
        window.dispatchEvent(new StorageEvent('storage', { key: 'calendy_gcal_token', newValue: stored }));

        expect(service.hasValidToken()).toBe(true);
        expect(listener).toHaveBeenCalledTimes(1);

        localStorage.removeItem('calendy_gcal_token');
        window.dispatchEvent(new StorageEvent('storage', { key: 'calendy_gcal_token', newValue: null }));

        expect(service.hasValidToken()).toBe(false);
        expect(listener).toHaveBeenCalledTimes(2);
        unsubscribe();
    });

    it('coalesces concurrent token requests into one popup', async () => {
        const { CalendarService } = await importCalendarService();
        const { initTokenClient } = stubGoogleIdentity();

        const service = new CalendarService();
        service.setUser('user-1');
        await Promise.all([
            service.requestAccessToken('user@example.com'),
            service.requestAccessToken('user@example.com')
        ]);

        expect(initTokenClient).toHaveBeenCalledTimes(1);
    });

    it('does not restore a token until its owner is authenticated', async () => {
        const { CalendarService } = await importCalendarService();
        stubGoogleIdentity();
        const first = new CalendarService();
        first.setUser('user-1');
        await first.requestAccessToken('first@example.com');
        const second = new CalendarService();
        expect(second.hasValidToken()).toBe(false);
        second.setUser('user-2');
        expect(second.hasValidToken()).toBe(false);
        expect(localStorage.getItem('calendy_gcal_token')).toBeNull();
    });

    it('rejects late consent after logout without restoring the token', async () => {
        const { CalendarService } = await importCalendarService();
        let finish!: (response: { access_token: string }) => void;
        window.google = { accounts: { oauth2: { initTokenClient: (config) => {
            finish = config.callback;
            return { requestAccessToken: vi.fn() };
        } } } };
        const service = new CalendarService();
        service.setUser('user-1');
        const pending = service.requestAccessToken('first@example.com');
        const rejected = expect(pending).rejects.toThrow('session changed');
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        service.setUser(null);
        finish({ access_token: 'old-token' });
        await rejected;
        expect(service.hasValidToken()).toBe(false);
        expect(localStorage.getItem('calendy_gcal_token')).toBeNull();
    });

    it('ignores an old account\'s API error without clearing the new token', async () => {
        const { CalendarService } = await importCalendarService();
        stubGoogleIdentity();
        let finish!: (response: unknown) => void;
        vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { finish = resolve; })));
        const service = new CalendarService();
        service.setUser('user-1');
        await service.requestAccessToken('first@example.com');
        const pending = service.listCalendars();
        const rejected = expect(pending).rejects.toThrow('session changed');
        service.setUser('user-2');
        await service.requestAccessToken('second@example.com');
        finish({ ok: false, status: 401, text: async () => 'old token expired' });
        await rejected;
        expect(service.hasValidToken()).toBe(true);
        expect(JSON.parse(localStorage.getItem('calendy_gcal_token')!).userUid).toBe('user-2');
    });

    it('rejects with an authorization error when Google declines', async () => {
        const { CalendarAuthorizationRequiredError, CalendarService } = await importCalendarService();
        stubGoogleIdentity({ error: 'access_denied', error_description: 'Denied' });

        const service = new CalendarService();
        service.setUser('user-1');
        await expect(service.requestAccessToken('user@example.com'))
            .rejects.toBeInstanceOf(CalendarAuthorizationRequiredError);
    });

    it('does not open Google Identity Services for API calls without a token', async () => {
        const { CalendarAuthorizationRequiredError, CalendarService } = await importCalendarService();
        const { initTokenClient } = stubGoogleIdentity();

        const service = new CalendarService();
        service.setUser('user-1');
        await expect(service.listCalendars()).rejects.toBeInstanceOf(CalendarAuthorizationRequiredError);
        expect(initTokenClient).not.toHaveBeenCalled();
    });

    it('lists events for a bounded range and drops cancelled ones', async () => {
        const { CalendarService } = await importCalendarService();
        stubGoogleIdentity();
        const fetchMock = vi.fn().mockResolvedValue(okResponse({
            items: [
                { id: 'a', summary: 'Kept' },
                { id: 'b', summary: 'Gone', status: 'cancelled' }
            ]
        }));
        vi.stubGlobal('fetch', fetchMock);

        const service = new CalendarService();
        service.setUser('user-1');
        await service.requestAccessToken('user@example.com');

        const events = await service.listEvents('cal-1', '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');

        expect(events.map((event) => event.id)).toEqual(['a']);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toContain('/calendars/cal-1/events');
        expect(url).toContain('singleEvents=true');
        expect(url).toContain('timeMin=2026-01-01');
        expect(url).toContain('timeMax=2027-01-01');
        expect(init.headers.Authorization).toBe('Bearer granted-token');
    });

    it('follows pagination', async () => {
        const { CalendarService } = await importCalendarService();
        stubGoogleIdentity();
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(okResponse({ items: [{ id: 'a' }], nextPageToken: 'page-2' }))
            .mockResolvedValueOnce(okResponse({ items: [{ id: 'b' }] }));
        vi.stubGlobal('fetch', fetchMock);

        const service = new CalendarService();
        service.setUser('user-1');
        await service.requestAccessToken('user@example.com');

        const calendars = await service.listCalendars();

        expect(calendars.map((calendar) => calendar.id)).toEqual(['a', 'b']);
        expect(fetchMock.mock.calls[1][0]).toContain('pageToken=page-2');
    });

    it('drops a token the API rejected with 401', async () => {
        const { CalendarService } = await importCalendarService();
        stubGoogleIdentity();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 401,
            text: () => Promise.resolve('{"error":{"message":"Invalid Credentials"}}')
        }));

        const service = new CalendarService();
        service.setUser('user-1');
        await service.requestAccessToken('user@example.com');
        expect(service.hasValidToken()).toBe(true);

        await expect(service.listCalendars()).rejects.toMatchObject({ status: 401 });
        expect(service.hasValidToken()).toBe(false);
    });

    it('classifies Google Calendar rate-limit errors from API JSON', async () => {
        const { CalendarApiError, CalendarService, isCalendarRateLimitError } = await importCalendarService();
        stubGoogleIdentity();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 403,
            text: () => Promise.resolve(JSON.stringify({
                error: {
                    errors: [{ domain: 'usageLimits', reason: 'rateLimitExceeded', message: 'Rate Limit Exceeded' }],
                    code: 403,
                    message: 'Rate Limit Exceeded'
                }
            }))
        }));

        const service = new CalendarService();
        service.setUser('user-1');
        await service.requestAccessToken('user@example.com');

        try {
            await service.listCalendars();
            expect.unreachable('listCalendars should have thrown');
        } catch (err) {
            expect(err).toBeInstanceOf(CalendarApiError);
            expect(isCalendarRateLimitError(err)).toBe(true);
        }
    });
});
