const resendApiUrl = 'https://api.resend.com/emails';

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export async function sendResendEmail({ to, subject, text, html }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey || !from) {
    throw new Error('Email delivery is not configured.');
  }

  const response = await fetch(resendApiUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      text,
      ...(html ? { html } : {}),
    }),
  });
  if (!response.ok) {
    const responseText = await response.text().catch(() => '');
    console.error('Email delivery rejected.', {
      status: response.status,
      provider: 'resend',
      hasResponseBody: responseText.length > 0,
    });
    throw new Error('The email could not be delivered.');
  }
  return response.json();
}

export function verificationEmail({ name, verificationUrl }) {
  const safeName = escapeHtml(name);
  const safeUrl = escapeHtml(verificationUrl);
  return {
    subject: 'Verify your MFC PET LIFE email',
    text: `Hi ${name}, verify your MFC PET LIFE email by opening this link: ${verificationUrl}\n\nThis link expires in 24 hours.`,
    html: `<p>Hi ${safeName},</p><p>Verify your MFC PET LIFE email by opening the link below.</p><p><a href="${safeUrl}">Verify email</a></p><p>This link expires in 24 hours.</p>`,
  };
}

export function passwordResetEmail({ name, resetUrl }) {
  const safeName = escapeHtml(name);
  const safeUrl = escapeHtml(resetUrl);
  return {
    subject: 'Reset your MFC PET LIFE password',
    text: `Hi ${name}, reset your MFC PET LIFE password by opening this link: ${resetUrl}\n\nThis link expires in 60 minutes.`,
    html: `<p>Hi ${safeName},</p><p>Reset your MFC PET LIFE password by opening the link below.</p><p><a href="${safeUrl}">Reset password</a></p><p>This link expires in 60 minutes.</p>`,
  };
}
