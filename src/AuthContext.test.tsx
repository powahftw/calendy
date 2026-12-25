import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { User, UserCredential } from 'firebase/auth';

const mocks = vi.hoisted(() => ({
    observer: null as ((user: User | null) => void) | null,
    auth: { currentUser: null as User | null, config: { authDomain: 'example.firebaseapp.com' } },
    signOut: vi.fn(),
    signInWithPopup: vi.fn(),
    getRedirectResult: vi.fn<() => Promise<UserCredential | null>>(async () => null),
    credentialFromResult: vi.fn(),
    setUser: vi.fn(),
    seedAccessToken: vi.fn(),
    setCacheUser: vi.fn(),
}));

vi.mock('./firebase', () => ({ auth: mocks.auth, isFirebaseConfigured: true }));
vi.mock('firebase/auth', () => {
    class MockGoogleAuthProvider {
        setCustomParameters = vi.fn();
        addScope = vi.fn();
        static credentialFromResult = mocks.credentialFromResult;
    }

    return {
        onAuthStateChanged: (_auth: unknown, callback: (user: User | null) => void) => {
            mocks.observer = callback;
            return vi.fn();
        },
        getRedirectResult: () => mocks.getRedirectResult(),
        signOut: mocks.signOut,
        GoogleAuthProvider: MockGoogleAuthProvider,
        signInWithPopup: (...args: unknown[]) => mocks.signInWithPopup(...args),
        signInWithRedirect: vi.fn(),
    };
});
vi.mock('./services/CalendarService', () => ({
    calendarService: { setUser: mocks.setUser, seedAccessToken: mocks.seedAccessToken },
    isGoogleCalendarConfigured: true,
    GOOGLE_CALENDAR_SCOPE: 'calendar.readonly',
}));
vi.mock('./utils/eventCache', () => ({ setEventCacheUser: mocks.setCacheUser }));

import { AuthProvider, useAuth } from './AuthContext';

const Consumer = () => {
    const { user, signInWithGoogle, signOut } = useAuth();
    return (
        <>
            <button onClick={() => void signInWithGoogle()}>sign in</button>
            <button onClick={() => void signOut()}>{user?.uid ?? 'signed out'}</button>
        </>
    );
};

describe('calendar authentication lifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.auth.currentUser = null;
        mocks.signOut.mockResolvedValue(undefined);
        mocks.getRedirectResult.mockResolvedValue(null);
        mocks.credentialFromResult.mockReturnValue(null);
    });

    it('clears calendar state on observer-driven logout and binds account switches', async () => {
        render(<AuthProvider><Consumer /></AuthProvider>);
        for (const uid of ['first', 'second', null]) {
            await act(async () => mocks.observer!(uid ? { uid } as User : null));
            expect(mocks.setUser).toHaveBeenLastCalledWith(uid);
            expect(mocks.setCacheUser).toHaveBeenLastCalledWith(uid);
            expect(screen.getByRole('button', { name: uid ?? 'signed out' })).toBeInTheDocument();
        }
    });

    it('seeds the Google Calendar access token returned by signInWithPopup', async () => {
        const result = { user: { uid: 'first' } as User } as UserCredential;
        mocks.signInWithPopup.mockResolvedValueOnce(result);
        mocks.credentialFromResult.mockReturnValueOnce({ accessToken: 'popup-oauth-token' });

        render(<AuthProvider><Consumer /></AuthProvider>);
        fireEvent.click(screen.getByRole('button', { name: 'sign in' }));

        await waitFor(() => {
            expect(mocks.seedAccessToken).toHaveBeenCalledWith('first', 'popup-oauth-token');
        });
    });

    it('seeds the Google Calendar access token returned by getRedirectResult', async () => {
        const result = { user: { uid: 'redirect-user' } as User } as UserCredential;
        mocks.getRedirectResult.mockResolvedValueOnce(result);
        mocks.credentialFromResult.mockReturnValueOnce({ accessToken: 'redirect-oauth-token' });

        render(<AuthProvider><Consumer /></AuthProvider>);

        await waitFor(() => {
            expect(mocks.seedAccessToken).toHaveBeenCalledWith('redirect-user', 'redirect-oauth-token');
        });
    });

    it('invalidates calendar work before Firebase sign-out finishes', async () => {
        let finish!: () => void;
        mocks.signOut.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
        render(<AuthProvider><Consumer /></AuthProvider>);
        await act(async () => mocks.observer!({ uid: 'first' } as User));
        fireEvent.click(screen.getByRole('button', { name: 'first' }));
        expect(mocks.setUser).toHaveBeenLastCalledWith(null);
        expect(mocks.setCacheUser).toHaveBeenLastCalledWith(null);
        expect(screen.getByRole('button', { name: 'signed out' })).toBeInTheDocument();
        await act(async () => finish());
    });
});
