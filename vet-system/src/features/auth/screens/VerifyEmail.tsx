import { useEffect, useState } from 'react';
import { confirmEmailVerification } from '../api';
import type { ScreenProps } from '../types';
import { StatusScreen } from './StatusScreen';

export function VerifyEmail({
  token,
  go,
}: Pick<ScreenProps, 'go'> & { token: string }) {
  const [status, setStatus] = useState<'verifying' | 'verified' | 'failed'>('verifying');
  const [role, setRole] = useState<'owner' | 'doctor' | 'admin' | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    confirmEmailVerification(token).then((result) => {
      if (!active) return;
      setRole(result.role === 'owner' || result.role === 'doctor' ? result.role : null);
      setStatus('verified');
    }).catch((verificationError: unknown) => {
      if (!active) return;
      setError(verificationError instanceof Error ? verificationError.message : 'This verification link is invalid or has expired.');
      setStatus('failed');
    });
    return () => {
      active = false;
    };
  }, [token]);

  if (status === 'verifying') {
    return <StatusScreen icon="mail-lg" tone="lav" title="Verifying your email…" description="Please wait while we confirm this secure link." actions={[]} />;
  }
  if (status === 'failed') {
    return (
      <StatusScreen
        icon="mail-lg"
        tone="lav"
        title="Verification could not be completed"
        description={error}
        actions={[
          { label: 'Back to Login', variant: 'primary', onClick: () => go('owner-login') },
        ]}
      />
    );
  }
  return (
    <StatusScreen
      icon="check-green"
      tone="ok"
      title="Email verified"
      description={role === 'doctor'
        ? 'Your email is verified. You can sign in after the clinic approves your veterinarian account.'
        : 'Your email is verified. You can now sign in to your Pet Owner account.'}
      actions={[
        {
          label: role === 'doctor' ? 'Go to Doctor Login' : 'Go to Owner Login',
          variant: 'primary',
          onClick: () => go(role === 'doctor' ? 'doctor-login' : 'owner-login'),
        },
      ]}
    />
  );
}
