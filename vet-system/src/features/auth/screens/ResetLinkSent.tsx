import { StatusScreen } from './StatusScreen';
import type { ScreenProps } from '../types';

interface ResetLinkSentProps extends Pick<ScreenProps, 'go'> {
  email: string;
}

export function ResetLinkSent({ go, email }: ResetLinkSentProps) {
  const target = email || 'that email address';
  return (
    <StatusScreen
      icon="mail-lg"
      tone="lav"
      title="Request received"
      description={`If ${target} belongs to an account, we’ll email a secure reset link. The link works once and expires after 60 minutes.`}
      actions={[
        { label: 'Back to Owner Login', variant: 'primary', onClick: () => go('owner-login') },
        { label: 'Doctor Login', variant: 'secondary', onClick: () => go('doctor-login') },
      ]}
    />
  );
}
