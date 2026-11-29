import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import firebaseConfig from '../../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{
      providerId?: string | null;
      email?: string | null;
    }>;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId ?? null,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<'connected' | 'offline' | 'error'> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return 'connected';
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration (client offline).');
      return 'offline';
    }
    // Permission denied on nonexistent test doc still proves Firestore network reachability
    return 'connected';
  }
}

export async function signInWithGoogle(): Promise<User> {
  const cred = await signInWithPopup(auth, googleProvider);
  return cred.user;
}

export async function signOutOperator(): Promise<void> {
  await signOut(auth);
}

export async function ensureUserProfileDoc(user: User): Promise<void> {
  if (!user.uid || !user.email) return;
  const userRef = doc(db, 'users', user.uid);
  try {
    const snap = await getDocFromServer(userRef);
    if (!snap.exists()) {
      await setDoc(userRef, {
        uid: user.uid,
        email: user.email,
        displayName: (user.displayName || 'Operator').slice(0, 120),
        role: 'operator',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    // Non-blocking if profile read fails on initial creation
    if (error instanceof Error && error.message.includes('permission')) {
      console.warn('Profile sync skipped:', error.message);
    }
  }
}

export async function syncOperatorSettingsDoc(
  uid: string,
  settings: {
    defaultSymbol: string;
    defaultTimeframe: string;
    theme: 'dark' | 'light';
    killSwitchActive: boolean;
  }
): Promise<void> {
  const settingsPath = `settings/${uid}`;
  try {
    await setDoc(
      doc(db, 'settings', uid),
      {
        ownerId: uid,
        tradingMode: 'DEMO',
        defaultSymbol: settings.defaultSymbol,
        defaultTimeframe: settings.defaultTimeframe,
        theme: settings.theme,
        killSwitchActive: settings.killSwitchActive,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, settingsPath);
  }
}

export async function loadOperatorSettingsDoc(uid: string): Promise<{
  defaultSymbol?: string;
  defaultTimeframe?: string;
  theme?: 'dark' | 'light';
} | null> {
  try {
    const snap = await getDocFromServer(doc(db, 'settings', uid));
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, unknown>;
    return {
      defaultSymbol: typeof data.defaultSymbol === 'string' ? data.defaultSymbol : undefined,
      defaultTimeframe: typeof data.defaultTimeframe === 'string' ? data.defaultTimeframe : undefined,
      theme: data.theme === 'light' || data.theme === 'dark' ? data.theme : undefined,
    };
  } catch {
    return null;
  }
}
