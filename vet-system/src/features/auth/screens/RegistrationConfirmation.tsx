import { StatusScreen } from './StatusScreen';
import type { ScreenProps } from '../types';

export function RegistrationConfirmation({ go }: Pick<ScreenProps, 'go'>) {
  return (
    <StatusScreen
      icon="check-green"
      tone="ok"
      title="Check your email"
      description="Your Pet Owner account has been created. Open the verification link in your email to activate it. The link expires after 24 hours."
      actions={[
        { label: 'Go to Pet Owner Login', variant: 'primary', onClick: () => go('owner-login') },
      ]}
    />
  );
}
