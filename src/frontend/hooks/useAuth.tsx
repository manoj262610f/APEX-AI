import { onAuthStateChanged, type User } from 'firebase/auth';
import React, { createContext, useContext, useEffect, useState } from 'react';
import {
  auth,
  ensureUserProfileDoc,
  signInWithGoogle,
  signOutOperator,
  testFirestoreConnection,
} from '../services/firebase.ts';

interface AuthContextValue {
  user: User | null;
  authReady: boolean;
  firestoreStatus: 'checking' | 'connected' | 'offline' | 'error';
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  authError: string | null;
}

const AuthContext = createContext<AuthContextValue>({
  user: null,
  authReady: false,
  firestoreStatus: 'checking',
  signIn: async () => undefined,
  signOut: async () => undefined,
  authError: null,
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [firestoreStatus, setFirestoreStatus] =
    useState<AuthContextValue['firestoreStatus']>('checking');
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    void testFirestoreConnection().then(setFirestoreStatus);

    const unsub = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      setAuthReady(true);
      if (currentUser) {
        void ensureUserProfileDoc(currentUser);
      }
    });
    return () => unsub();
  }, []);

  const signIn = async () => {
    setAuthError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google Sign-In failed');
    }
  };

  const signOut = async () => {
    setAuthError(null);
    await signOutOperator();
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        authReady,
        firestoreStatus,
        signIn,
        signOut,
        authError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
