import { Config } from './config';

export type SendMail = (to: string, subject: string, text: string) => Promise<void>;

export function createMailer(config: Config): SendMail | null {
  if (!config.mail) return null;
  const { apiKey, from } = config.mail;
  return async (to, subject, text) => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Mail refused: HTTP ${response.status}`);
  };
}
