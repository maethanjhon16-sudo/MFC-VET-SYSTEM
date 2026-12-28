import { StatusScreen } from './StatusScreen';
import type { ScreenProps } from '../types';

export function ResetLinkSent({ go }: Pick<ScreenProps, 'go'>) {
  return (
    <StatusScreen
      icon="mail-lg"
      tone="lav"
      title="Request received"
      description="If the account is eligible, the clinic administrator has been notified. They will review the request and contact you with next steps."
      actions={[
        { label: 'Back to Owner Login', variant: 'primary', onClick: () => go('owner-login') },
        { label: 'Doctor Login', variant: 'secondary', onClick: () => go('doctor-login') },
      ]}
    />
  );
}
