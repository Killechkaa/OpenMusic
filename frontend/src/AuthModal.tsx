import React, { useEffect, useRef, useState } from 'react';
import {
  X, Music, Mail, ShieldCheck, Loader2, ArrowLeft, RefreshCw, CheckCircle2
} from 'lucide-react';
import { apiUrl } from './api';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (token: string, user: { id: string; email: string }) => void;
}

type Stage = 'login' | 'register' | 'verify';

const EMPTY_CODE = ['', '', '', '', '', ''];

export const AuthModal: React.FC<AuthModalProps> = ({ isOpen, onClose, onSuccess }) => {
  const [stage, setStage] = useState<Stage>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState<string[]>(EMPTY_CODE);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [loading, setLoading] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [previewUrl, setPreviewUrl] = useState('');
  const [devCode, setDevCode] = useState('');
  const codeRefs = useRef<Array<HTMLInputElement | null>>([]);

  useEffect(() => {
    if (!isOpen) return;
    setStage('login');
    setError('');
    setHint('');
    setLoading(false);
    setCode([...EMPTY_CODE]);
    setCooldown(0);
    setPreviewUrl('');
    setDevCode('');
    setPassword('');
  }, [isOpen]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((value) => (value > 0 ? value - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown > 0]);

  if (!isOpen) return null;

  const applyMailHint = (data: any, fallback: string) => {
    setPreviewUrl(typeof data.previewUrl === 'string' ? data.previewUrl : '');
    setDevCode(typeof data.devCode === 'string' ? data.devCode : '');
    setHint(data.mailError
      ? `Письмо не отправлено: ${data.mailError}. Используйте локальный код ниже.`
      : fallback);
    setCooldown(Number(data.retryAfter) || 60);
    setCode([...EMPTY_CODE]);
    setStage('verify');
    window.setTimeout(() => codeRefs.current[0]?.focus(), 80);
  };

  const finish = (data: any) => {
    localStorage.setItem('token', data.token);
    localStorage.setItem('user', JSON.stringify(data.user));
    onSuccess(data.token, data.user);
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setHint('');
    setLoading(true);

    const endpoint = stage === 'login' ? '/api/auth/login' : '/api/auth/register';

    try {
      const res = await fetch(apiUrl(endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (data.needsVerification) {
          applyMailHint(data, 'Введите код из письма, чтобы завершить вход.');
          return;
        }
        throw new Error(data.error || 'Ошибка аутентификации');
      }

      if (stage === 'login') {
        finish(data);
      } else {
        applyMailHint(data, 'Мы отправили 6-значный код на вашу почту.');
      }
    } catch (err: any) {
      setError(err.message || 'Ошибка аутентификации');
    } finally {
      setLoading(false);
    }
  };

  const writeDigits = (start: number, digits: string) => {
    const clean = digits.replace(/\D/g, '').slice(0, 6);
    if (!clean) return;
    setCode((previous) => {
      const next = [...previous];
      for (let i = 0; i < clean.length && start + i < 6; i++) {
        next[start + i] = clean[i];
      }
      return next;
    });
    const focusIndex = Math.min(start + clean.length, 5);
    window.setTimeout(() => codeRefs.current[focusIndex]?.focus(), 0);
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    const joined = code.join('');
    if (joined.length !== 6) {
      setError('Введите все 6 цифр кода');
      return;
    }

    setError('');
    setLoading(true);
    try {
      const res = await fetch(apiUrl('/api/auth/verify-email'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code: joined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.codeExpired || data.blocked) setCooldown(Number(data.retryAfter) || 60);
        throw new Error(data.error || 'Не удалось подтвердить почту');
      }
      finish(data);
    } catch (err: any) {
      setError(err.message || 'Не удалось подтвердить почту');
    } finally {
      setLoading(false);
    }
  };

  const resendCode = async () => {
    if (cooldown > 0 || loading) return;
    setError('');
    setLoading(true);
    try {
      const res = await fetch(apiUrl('/api/auth/resend-code'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (typeof data.retryAfter === 'number') setCooldown(data.retryAfter);
        throw new Error(data.error || 'Не удалось отправить код');
      }
      applyMailHint(data, 'Новый код отправлен на вашу почту.');
    } catch (err: any) {
      setError(err.message || 'Не удалось отправить код');
    } finally {
      setLoading(false);
    }
  };

  const title = stage === 'verify'
    ? 'Подтверждение почты'
    : stage === 'login' ? 'С возвращением' : 'Создать аккаунт';
  const subtitle = stage === 'verify'
    ? `Код отправлен на ${email}`
    : stage === 'login'
      ? 'Войдите, чтобы слушать и загружать музыку'
      : 'Слушайте и загружайте музыку без ограничений';

  return (
    <div className="modal-overlay" onClick={loading ? undefined : onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <button onClick={onClose} disabled={loading} className="modal-close" aria-label="Закрыть">
          <X size={17} />
        </button>

        <div className="modal-head">
          <div className="modal-badge">
            {stage === 'verify' ? <Mail size={20} /> : <Music size={20} />}
          </div>
          <div>
            <h2 className="modal-title">{title}</h2>
            <p className="modal-sub">{subtitle}</p>
          </div>
        </div>

        {error && <div className="alert alert-error" style={{ marginBottom: 14 }}>{error}</div>}
        {hint && stage === 'verify' && (
          <div className="verify-hint" role="status">
            <ShieldCheck size={15} style={{ flexShrink: 0 }} />
            <span>{hint}</span>
          </div>
        )}

        {stage === 'verify' ? (
          <form onSubmit={handleVerify} className="form-stack">
            <div className="field">
              <label className="field-label">6-значный код из письма</label>
              <div className="code-inputs">
                {code.map((digit, index) => (
                  <input
                    key={index}
                    ref={(element) => { codeRefs.current[index] = element; }}
                    value={digit}
                    onChange={(e) => writeDigits(index, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Backspace' && !digit && index > 0) {
                        e.preventDefault();
                        codeRefs.current[index - 1]?.focus();
                      }
                      if (e.key === 'ArrowLeft' && index > 0) codeRefs.current[index - 1]?.focus();
                      if (e.key === 'ArrowRight' && index < 5) codeRefs.current[index + 1]?.focus();
                    }}
                    onPaste={(e) => {
                      e.preventDefault();
                      writeDigits(index, e.clipboardData.getData('text'));
                    }}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    className="code-box"
                    aria-label={`Цифра ${index + 1}`}
                  />
                ))}
              </div>
            </div>

            {previewUrl && (
              <a className="dev-mail-link" href={previewUrl} target="_blank" rel="noreferrer">
                Открыть тестовое письмо Ethereal ↗
              </a>
            )}
            {devCode && (
              <div className="dev-code-hint">
                Локальный режим: код <strong>{devCode}</strong>
              </div>
            )}

            <button type="submit" disabled={loading} className="btn btn-primary" style={{ width: '100%' }}>
              {loading ? <Loader2 size={16} className="spin" /> : <CheckCircle2 size={16} />}
              <span>{loading ? 'Проверяем...' : 'Подтвердить и войти'}</span>
            </button>

            <div className="resend-row">
              <button type="button" onClick={resendCode} disabled={cooldown > 0 || loading} className="link-btn">
                <RefreshCw size={14} />
                {cooldown > 0 ? `Отправить код повторно через ${cooldown} с` : 'Отправить код повторно'}
              </button>
              <button
                type="button"
                onClick={() => { setStage('login'); setError(''); setCode([...EMPTY_CODE]); }}
                disabled={loading}
                className="link-btn"
              >
                <ArrowLeft size={14} />
                К входу
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmit} className="form-stack">
            <div className="field">
              <label className="field-label">Email</label>
              <input
                type="email"
                required
                value={email}
                onChange={e => setEmail(e.target.value)}
                className="glass-input"
                placeholder="name@example.com"
                autoComplete="email"
              />
            </div>

            <div className="field">
              <label className="field-label">Пароль</label>
              <input
                type="password"
                required
                value={password}
                onChange={e => setPassword(e.target.value)}
                className="glass-input"
                placeholder="••••••••"
                autoComplete={stage === 'login' ? 'current-password' : 'new-password'}
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="btn btn-primary"
              style={{ width: '100%', marginTop: 4 }}
            >
              {loading ? 'Загрузка...' : stage === 'login' ? 'Войти' : 'Зарегистрироваться'}
            </button>
          </form>
        )}

        {stage !== 'verify' && (
          <div className="modal-link-row">
            {stage === 'login' ? 'Нет аккаунта?' : 'Уже есть аккаунт?'}
            <button
              type="button"
              onClick={() => { setStage(stage === 'login' ? 'register' : 'login'); setError(''); }}
              className="link-btn"
            >
              {stage === 'login' ? 'Зарегистрироваться' : 'Войти'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
