import nodemailer, { TestAccount } from 'nodemailer';

export interface MailDeliveryResult {
  provider: 'smtp' | 'ethereal';
  previewUrl?: string;
  /** Only returned for local/dev runs so verification can be tested instantly. */
  devCode?: string;
  error?: string;
}

let testAccountPromise: Promise<TestAccount> | null = null;

function isLocalRuntime(): boolean {
  const env = (process.env.NODE_ENV || '').toLowerCase();
  return env !== 'production' || process.env.OPENMUSIC_LOCAL === '1';
}

async function getEtherealAccount(): Promise<TestAccount> {
  if (!testAccountPromise) {
    testAccountPromise = nodemailer.createTestAccount().catch((err) => {
      testAccountPromise = null;
      throw err;
    });
  }
  return testAccountPromise;
}

function boolEnv(name: string, port: number): boolean {
  const raw = process.env[name];
  if (typeof raw === 'string') return raw.toLowerCase() === 'true' || raw === '1';
  return port === 465;
}

/**
 * Sends a verification code using the user's SMTP settings when configured,
 * otherwise using a cached Ethereal test account. Never throws: delivery
 * problems are returned so registration can surface a useful local hint.
 */
export async function sendVerificationEmail(
  email: string,
  code: string,
  purpose: 'register' | 'resend' = 'register'
): Promise<MailDeliveryResult> {
  const host = (process.env.SMTP_HOST || '').trim();
  let provider: 'smtp' | 'ethereal' = 'smtp';
  let options: any;

  try {
    if (host) {
      const port = Number(process.env.SMTP_PORT || 587);
      const user = (process.env.SMTP_USER || '').trim();
      const pass = process.env.SMTP_PASS || '';
      options = {
        host,
        port: Number.isFinite(port) ? port : 587,
        secure: boolEnv('SMTP_SECURE', port),
        auth: user ? { user, pass } : undefined,
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000,
      };
    } else {
      const account = await getEtherealAccount();
      provider = 'ethereal';
      options = {
        host: account.smtp.host,
        port: account.smtp.port,
        secure: account.smtp.secure,
        auth: { user: account.user, pass: account.pass },
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000,
      };
    }

    const transporter = nodemailer.createTransport(options);
    const from = (process.env.SMTP_FROM || '').trim() ||
      (provider === 'ethereal'
        ? 'OpenMusic <no-reply@ethereal.email>'
        : process.env.SMTP_USER?.trim() || 'OpenMusic <no-reply@openmusic.local>');

    const subject = purpose === 'resend'
      ? 'OpenMusic — новый код подтверждения'
      : 'Подтвердите почту OpenMusic';
    const text = [
      'Здравствуйте!',
      '',
      `Ваш код подтверждения OpenMusic: ${code}`,
      'Код действует 10 минут. Никому его не сообщайте.',
      '',
      'Если это были не вы — просто проигнорируйте это письмо.',
    ].join('\n');
    const html = `
      <div style="font-family:Segoe UI,Arial,sans-serif;max-width:480px;margin:auto;padding:28px;
                  border-radius:18px;background:#0f172a;color:#e2e8f0;">
        <div style="font-size:20px;font-weight:700;margin-bottom:16px;">OpenMusic</div>
        <p style="line-height:1.6;">Ваш код подтверждения:</p>
        <div style="font-size:34px;letter-spacing:10px;font-weight:700;color:#34d399;
                    padding:16px 10px;text-align:center;background:rgba(52,211,153,.12);
                    border:1px solid rgba(52,211,153,.4);border-radius:14px;">${code}</div>
        <p style="line-height:1.6;font-size:13px;color:#94a3b8;">Код действует 10 минут. Никому его не сообщайте.</p>
      </div>`;

    const info = await transporter.sendMail({
      from,
      to: email,
      subject,
      text,
      html,
    });

    const previewUrl = provider === 'ethereal'
      ? nodemailer.getTestMessageUrl(info) || undefined
      : undefined;

    return {
      provider,
      previewUrl,
      devCode: isLocalRuntime() ? code : undefined,
    };
  } catch (err: any) {
    console.error('[Mail] Failed to send verification email:', err?.message || err);
    return {
      provider,
      error: err?.message || 'Не удалось отправить письмо',
      // In local mode the code is shown in the UI so registration remains testable.
      devCode: isLocalRuntime() ? code : undefined,
    };
  }
}
