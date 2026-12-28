import { useEffect, useState } from 'react';
import {
  decidePasswordResetRequest,
  getPasswordResetRequests,
  type PasswordResetRequest,
} from '../auth/api';
import adminStyles from './AdminFlow.module.css';
import styles from './AccountRecovery.module.css';

function formatWhen(value: string): string {
  return new Date(value).toLocaleString('en-PH', {
    timeZone: 'Asia/Manila',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] ?? '').join('').toUpperCase();
}

export function AccountRecovery({ onUpdated }: { onUpdated?: () => void }) {
  const [requests, setRequests] = useState<PasswordResetRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    getPasswordResetRequests()
      .then(({ requests: loadedRequests }) => {
        if (!active) return;
        setRequests(loadedRequests);
        setLoadError(null);
      })
      .catch((loadError: unknown) => {
        if (active) setLoadError(loadError instanceof Error ? loadError.message : 'Could not load reset requests.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [reloadKey]);

  const decide = async (request: PasswordResetRequest, decision: 'approve' | 'decline') => {
    setBusyId(request.id);
    setError(null);
    try {
      await decidePasswordResetRequest(request.id, decision);
      setReloadKey((key) => key + 1);
      onUpdated?.();
    } catch (decisionError) {
      setError(decisionError instanceof Error ? decisionError.message : 'Could not update the reset request.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className={adminStyles.panel}>
      <div className={adminStyles.panelHeading}>
        <div>
          <h2>Account recovery</h2>
          <p>Review password reset requests. Confirm the person’s identity before approving one.</p>
        </div>
      </div>

      {error && <div className={adminStyles.error} role="alert">{error}</div>}
      {loadError && <div className={adminStyles.error} role="alert">{loadError}</div>}

      {loading && requests.length === 0
        ? <p className={adminStyles.empty} role="status">Loading reset requests…</p>
        : loadError && requests.length === 0
          ? null
        : requests.length === 0
          ? <p className={adminStyles.empty}>There are no pending or approved reset requests.</p>
          : <div className={adminStyles.applicationList}>
            {requests.map((request) => (
              <article className={adminStyles.application} key={request.id}>
                <div className={adminStyles.doctorMark}>{initials(request.user.fullName)}</div>
                <div className={adminStyles.details}>
                  <h3>{request.user.fullName}</h3>
                  <p>{request.user.role === 'doctor' ? 'Veterinarian' : 'Pet owner'} · {request.user.email}</p>
                  <small className={styles.requested}>
                    {request.status === 'pending'
                      ? `Requested ${formatWhen(request.requestedAt)}`
                      : `Approved ${request.decidedAt ? formatWhen(request.decidedAt) : ''}`}
                  </small>
                  {request.status === 'approved' && (
                    <div className={styles.approved}>
                      <strong>Approved — set the password manually</strong>
                      <p>From a trusted checkout connected to the clinic database, use the command below. Set the password through the secure prompt in the README, then give it to the verified account holder out of band.</p>
                      <code>npm run db:reset-user-password -- {request.user.email}</code>
                    </div>
                  )}
                </div>
                {request.status === 'pending' && (
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={adminStyles.approveButton}
                      disabled={busyId !== null}
                      onClick={() => void decide(request, 'approve')}
                    >
                      {busyId === request.id ? 'Saving…' : 'Approve'}
                    </button>
                    <button
                      type="button"
                      className={styles.declineButton}
                      disabled={busyId !== null}
                      onClick={() => void decide(request, 'decline')}
                    >
                      Decline
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>}
      <p className={styles.footnote}>
        The CLI only proceeds for an approved request, hashes the password, signs out the account’s sessions, and completes the request. Administrator accounts use <code>npm run db:reset-admin-password</code>.
      </p>
    </section>
  );
}
