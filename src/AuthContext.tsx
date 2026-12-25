import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import toast from 'react-hot-toast';
import { auth, isFirebaseConfigured } from './firebase';
import { GoogleAuthProvider, getRedirectResult, onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut as fbSignOut, User, UserCredential } from 'firebase/auth';
import { getUserFacingErrorMessage } from './utils/userFacingErrors';
import { GOOGLE_CALENDAR_SCOPE, calendarService, isGoogleCalendarConfigured } from './services/CalendarService';
import { setEventCacheUser } from './utils/eventCache';

interface AuthContextType {
    user: User | null;
    loading: boolean;
    isFirebaseAvailable: boolean;
    signInWithGoogle: () => Promise<void>;
    signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const setCalendarUser = (user: User | null) => {
    calendarService.setUser(user?.uid ?? null);
    setEventCacheUser(user?.uid ?? null);
};

const seedCalendarTokenFromResult = (result: UserCredential | null) => {
    if (!result || !isGoogleCalendarConfigured) return;

    const credential = GoogleAuthProvider.credentialFromResult?.(result);
    if (!credential?.accessToken) return;

    setCalendarUser(result.user);
    calendarService.seedAccessToken?.(result.user.uid, credential.accessToken);
};

const isSameOriginAuthDomain = (authDomain: string | undefined) => {
    if (typeof window === 'undefined' || !authDomain) return false;

    return authDomain === window.location.hostname || authDomain === window.location.host;
};

const shouldUseRedirectSignIn = (authDomain: string | undefined) => {
    if (typeof navigator === 'undefined') return false;

    const userAgent = navigator.userAgent || '';
    const isIphoneOrIpad = /iPad|iPhone|iPod/.test(userAgent);
    const isIpadOs = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
    const isMobileBrowser = /Android|webOS|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(userAgent);

    return (isIphoneOrIpad || isIpadOs || isMobileBrowser) && isSameOriginAuthDomain(authDomain);
};

export function AuthProvider({ children }: { children: ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(isFirebaseConfigured);

    useEffect(() => {
        if (!auth) {
            setLoading(false);
            return;
        }

        let isMounted = true;
        const stopLoading = () => {
            if (isMounted) setLoading(false);
        };

        const loadingTimeout = window.setTimeout(stopLoading, 8000);

        const unsubscribe = onAuthStateChanged(auth, (user) => {
            if (!isMounted) return;
            setCalendarUser(user);
            setUser(user);
            stopLoading();
        });

        getRedirectResult(auth)
            .then((result) => {
                if (!isMounted) return;
                seedCalendarTokenFromResult(result);
            })
            .catch((error) => {
                console.error("Error completing Google redirect sign-in", error);
                toast.error(getUserFacingErrorMessage(error, 'Failed to finish Google sign-in. Please try again.'));
            })
            .finally(stopLoading);

        return () => {
            isMounted = false;
            window.clearTimeout(loadingTimeout);
            unsubscribe();
        };
    }, []);

    const signInWithGoogle = async () => {
        if (!auth) return;

        try {
            // Asking for the read-only calendar scope up front lets us reuse
            // the access token Firebase returns on sign-in, instead of opening
            // a second Google Identity Services popup immediately afterwards.
            const provider = new GoogleAuthProvider();
            provider.setCustomParameters({ prompt: 'select_account' });
            if (isGoogleCalendarConfigured) {
                provider.addScope(GOOGLE_CALENDAR_SCOPE);
            }

            if (shouldUseRedirectSignIn(auth.config.authDomain)) {
                await signInWithRedirect(auth, provider);
                return;
            }

            const result = await signInWithPopup(auth, provider);
            seedCalendarTokenFromResult(result);
        } catch (error) {
            console.error("Error signing in with Google", error);
            toast.error(getUserFacingErrorMessage(error, 'Failed to sign in with Google. Please try again.'));
        }
    };

    const signOut = async () => {
        if (!auth) return;

        try {
            // Invalidate in-flight work before waiting for Firebase. Auth's
            // observer also handles sign-out and account changes in other tabs.
            setCalendarUser(null);
            setUser(null);
            await fbSignOut(auth);
        } catch (error) {
            setCalendarUser(auth.currentUser);
            setUser(auth.currentUser);
            console.error("Error signing out", error);
            toast.error(getUserFacingErrorMessage(error, 'Failed to sign out. Please try again.'));
        }
    };

    return (
        <AuthContext.Provider value={{ user, loading, isFirebaseAvailable: isFirebaseConfigured, signInWithGoogle, signOut }}>
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
}
