import { Component, lazy, Suspense, useCallback, useEffect, useReducer, useState, type ReactNode } from 'react';
import type { ExitDestination } from './features/auth/types';
import { getCurrentUser, logout, type AuthUser } from './features/auth/api';
import styles from './App.module.css';

const AuthFlow = lazy(() =>
  import('./features/auth/AuthFlow').then(({ AuthFlow: flow }) => ({ default: flow })),
);
const OwnerFlow = lazy(() =>
  import('./features/owner/OwnerFlow').then(({ OwnerFlow: flow }) => ({ default: flow })),
);
const DoctorFlow = lazy(() =>
  import('./features/doctor/DoctorFlow').then(({ DoctorFlow: flow }) => ({ default: flow })),
);
const AdminFlow = lazy(() =>
  import('./features/admin/AdminFlow').then(({ AdminFlow: flow }) => ({ default: flow })),
);

class WorkflowLoadBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error) {
    console.error('The clinic workflow could not be loaded.', error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className={styles.placeholder} role="alert">
          <h1>We couldn’t load this screen.</h1>
          <p>Check your connection, then retry. Your sign-in session will be checked again.</p>
          <button type="button" onClick={() => window.location.reload()}>Retry</button>
        </main>
      );
    }

    return this.props.children;
  }
}

type AppState = {
  destination: ExitDestination | null;
  user: AuthUser | null;
  checkingSession: boolean;
  notice: string | null;
};
type AppAction =
  | { type: 'SESSION_READY'; destination: ExitDestination | null; user: AuthUser | null }
  | { type: 'SESSION_FAILED'; message: string }
  | { type: 'ENTER'; user: AuthUser }
  | { type: 'UPDATE_USER_NAME'; fullName: string }
  | { type: 'SIGN_OUT'; notice?: string };

function destinationFor(user: AuthUser | null): ExitDestination | null {
  if (user?.role === 'owner') return 'owner-home';
  if (user?.role === 'doctor') return 'doctor-dashboard';
  if (user?.role === 'admin') return 'administrator-dashboard';
  return null;
}

function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'SESSION_READY':
      return { ...state, destination: action.destination, user: action.user, checkingSession: false, notice: null };
    case 'SESSION_FAILED':
      return { ...state, destination: null, user: null, checkingSession: false, notice: action.message };
    case 'ENTER':
      return {
        destination: destinationFor(action.user),
        user: action.user,
        checkingSession: false,
        notice: null,
      };
    case 'UPDATE_USER_NAME':
      return state.user ? { ...state, user: { ...state.user, fullName: action.fullName } } : state;
    case 'SIGN_OUT':
      return { ...state, destination: null, user: null, checkingSession: false, notice: action.notice ?? null };
    default:
      return state;
  }
}

const DESTINATION_LABEL: Record<ExitDestination, string> = {
  'owner-home': 'Pet Owner Home',
  'doctor-dashboard': 'Doctor Dashboard',
  'administrator-dashboard': 'Administrator Dashboard',
};

export function App() {
  const [state, dispatch] = useReducer(appReducer, {
    destination: null,
    user: null,
    checkingSession: true,
    notice: null,
  });
  const [connectionStatus, setConnectionStatus] = useState<'online' | 'offline' | 'restored'>(
    () => navigator.onLine ? 'online' : 'offline',
  );

  useEffect(() => {
    let restoredTimer: number | undefined;
    const handleOffline = () => {
      window.clearTimeout(restoredTimer);
      setConnectionStatus('offline');
    };
    const handleOnline = () => {
      setConnectionStatus('restored');
      window.clearTimeout(restoredTimer);
      restoredTimer = window.setTimeout(() => setConnectionStatus('online'), 5_000);
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.clearTimeout(restoredTimer);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  useEffect(() => {
    let active = true;
    getCurrentUser().then(({ user }) => {
      if (!active) return;
      dispatch({ type: 'SESSION_READY', destination: destinationFor(user), user });
    }).catch((error: unknown) => {
      if (!active) return;
      dispatch({
        type: 'SESSION_FAILED',
        message: error instanceof Error ? error.message : 'Could not verify the current session.',
      });
    });
    return () => { active = false; };
  }, []);

  const enter = useCallback(async (_destination: ExitDestination, signedInUser?: AuthUser) => {
    try {
      const user = signedInUser ?? (await getCurrentUser()).user;
      if (!user) throw new Error('Your sign-in session could not be found. Please log in again.');
      dispatch({ type: 'ENTER', user });
    } catch (error) {
      dispatch({
        type: 'SESSION_FAILED',
        message: error instanceof Error ? error.message : 'Could not verify the current session.',
      });
    }
  }, []);
  const signOut = useCallback(async () => {
    try {
      await logout();
      dispatch({ type: 'SIGN_OUT' });
    } catch (error) {
      dispatch({
        type: 'SIGN_OUT',
        notice: error instanceof Error
          ? `${error.message} Your server session may still be active.`
          : 'Could not end the server session. Your server session may still be active.',
      });
    }
  }, []);

  let content: ReactNode;
  if (state.checkingSession) {
    content = <main className={styles.placeholder} aria-live="polite"><p>Checking your session…</p></main>;
  } else if (state.destination === null) {
    content = <AuthFlow onExit={enter} notice={state.notice} />;
  } else if (state.destination === 'owner-home' && state.user?.role === 'owner') {
    content = (
      <OwnerFlow
        ownerId={state.user.id}
        ownerName={state.user.fullName}
        onOwnerNameUpdated={(fullName) => dispatch({ type: 'UPDATE_USER_NAME', fullName })}
        onSignOut={signOut}
      />
    );
  } else if (state.destination === 'doctor-dashboard' && state.user?.role === 'doctor') {
    content = <DoctorFlow doctorName={state.user.fullName} onSignOut={signOut} />;
  } else if (state.destination === 'administrator-dashboard' && state.user?.role === 'admin') {
    content = <AdminFlow adminName={state.user.fullName} onSignOut={signOut} />;
  } else {
    content = <main className={styles.placeholder}><h1>{DESTINATION_LABEL[state.destination]}</h1></main>;
  }

  const loadingMessage = state.checkingSession
    ? 'Checking your session…'
    : state.destination === null
      ? 'Loading sign-in…'
      : 'Opening your workspace…';

  return (
    <WorkflowLoadBoundary>
      <Suspense fallback={<main className={styles.placeholder} aria-live="polite"><p>{loadingMessage}</p></main>}>
        {content}
      </Suspense>
      {connectionStatus !== 'online' && (
        <div
          className={`${styles.networkNotice} ${connectionStatus === 'offline' ? styles.networkOffline : styles.networkRestored}`}
          role={connectionStatus === 'offline' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {connectionStatus === 'offline'
            ? 'Connection lost. Reconnect before retrying. If a save was in progress, check whether it completed before submitting again.'
            : 'Connection restored. Retry loading information, and check whether any in-progress action completed before repeating it.'}
        </div>
      )}
    </WorkflowLoadBoundary>
  );
}
