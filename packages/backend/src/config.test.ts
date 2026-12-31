/**
 * Tests for environment validation and DATABASE_URL derivation.
 *
 * These are pure unit tests: they exercise `loadConfig`/`resolveDatabaseUrl`
 * with plain objects and never touch a database or a real secret.
 */

import { describe, expect, it } from 'vitest';

import {
  ConfigError,
  describeDatabaseUrl,
  isPlaceholderSecret,
  isPostgresUrl,
  loadConfig,
  resolveDatabaseUrl,
  resolveSmtpUrl,
} from './config.js';

/** A complete, valid production environment. */
const VALID_PRODUCTION = {
  NODE_ENV: 'production',
  APP_BASE_URL: 'https://quiz.example.com',
  SESSION_SECRET: 'a-very-long-random-secret-that-is-at-least-32-characters',
  DATABASE_URL: 'postgresql://zeropeek:secret@db:5432/zeropeek?schema=public',
  REDIS_URL: 'redis://cache:6379',
};

describe('describeDatabaseUrl', () => {
  it('describes user, host, port and database without the password', () => {
    const described = describeDatabaseUrl(
      'postgresql://zeropeek:s3cr3t@db:5432/zeropeek?schema=public',
    );
    expect(described).toBe('zeropeek@db:5432/zeropeek');
    expect(described).not.toContain('s3cr3t');
  });

  it('defaults the port and tolerates a missing user', () => {
    expect(describeDatabaseUrl('postgresql://db/zeropeek')).toBe('db:5432/zeropeek');
  });

  it('decodes a percent-encoded user but still hides the password', () => {
    const described = describeDatabaseUrl('postgresql://a%40b:p%40ss@db:5432/zeropeek');
    expect(described).toBe('a@b@db:5432/zeropeek');
    expect(described).not.toContain('p@ss');
  });

  it('returns null for a value that is not a URL', () => {
    expect(describeDatabaseUrl('not a url')).toBeNull();
  });
});

describe('isPostgresUrl', () => {
  it('accepts postgresql: and postgres: and rejects everything else', () => {
    expect(isPostgresUrl('postgresql://db:5432/x')).toBe(true);
    expect(isPostgresUrl('postgres://db:5432/x')).toBe(true);
    expect(isPostgresUrl('mysql://db:3306/x')).toBe(false);
    expect(isPostgresUrl('not a url')).toBe(false);
  });
});

describe('isPlaceholderSecret', () => {
  it('rejects short values and the shipped placeholders', () => {
    expect(isPlaceholderSecret('short')).toBe(true);
    expect(isPlaceholderSecret('change-me-session-secret')).toBe(true);
    expect(isPlaceholderSecret('please-generate-a-32-byte-hex-secret')).toBe(true);
  });

  it('accepts a long random value', () => {
    expect(isPlaceholderSecret('0123456789abcdef0123456789abcdef')).toBe(false);
  });
});

describe('resolveDatabaseUrl', () => {
  it('prefers an explicit DATABASE_URL', () => {
    expect(
      resolveDatabaseUrl({
        DATABASE_URL: 'postgresql://explicit@db:5432/zeropeek',
        POSTGRES_USER: 'ignored',
        POSTGRES_PASSWORD: 'ignored',
        POSTGRES_DB: 'ignored',
      }),
    ).toBe('postgresql://explicit@db:5432/zeropeek');
  });

  it('derives the URL from the POSTGRES_* values', () => {
    expect(
      resolveDatabaseUrl({
        POSTGRES_USER: 'zeropeek',
        POSTGRES_PASSWORD: 'secret',
        POSTGRES_DB: 'zeropeek',
      }),
    ).toBe('postgresql://zeropeek:secret@db:5432/zeropeek?schema=public');
  });

  it('honours a custom host and port', () => {
    expect(
      resolveDatabaseUrl({
        POSTGRES_USER: 'u',
        POSTGRES_PASSWORD: 'p',
        POSTGRES_DB: 'd',
        POSTGRES_HOST: 'database.internal',
        POSTGRES_PORT: '6543',
      }),
    ).toBe('postgresql://u:p@database.internal:6543/d?schema=public');
  });

  it('percent-encodes special characters in the password', () => {
    const url = resolveDatabaseUrl({
      POSTGRES_USER: 'zeropeek',
      POSTGRES_PASSWORD: 'p@ss:w/rd?#%!*',
      POSTGRES_DB: 'zeropeek',
    });
    expect(url).toBe(
      'postgresql://zeropeek:p%40ss%3Aw%2Frd%3F%23%25%21%2A@db:5432/zeropeek?schema=public',
    );
    // The resulting string must be parseable back to the original password.
    const parsed = new URL(url!);
    expect(decodeURIComponent(parsed.password)).toBe('p@ss:w/rd?#%!*');
  });

  it('returns undefined when the parts are incomplete', () => {
    expect(resolveDatabaseUrl({ POSTGRES_USER: 'u', POSTGRES_DB: 'd' })).toBeUndefined();
    expect(resolveDatabaseUrl({})).toBeUndefined();
  });
});

describe('loadConfig in production', () => {
  it('accepts a complete environment', () => {
    const config = loadConfig(VALID_PRODUCTION);
    expect(config.nodeEnv).toBe('production');
    expect(config.databaseUrl).toBe(VALID_PRODUCTION.DATABASE_URL);
    expect(config.sessionSecret).toBe(VALID_PRODUCTION.SESSION_SECRET);
  });

  it('derives DATABASE_URL from POSTGRES_* when it is not set', () => {
    const config = loadConfig({
      ...VALID_PRODUCTION,
      DATABASE_URL: '',
      POSTGRES_USER: 'zeropeek',
      POSTGRES_PASSWORD: 's3cr3t',
      POSTGRES_DB: 'zeropeek',
    });
    expect(config.databaseUrl).toBe('postgresql://zeropeek:s3cr3t@db:5432/zeropeek?schema=public');
  });

  it('rejects an empty SESSION_SECRET', () => {
    expect(() => loadConfig({ ...VALID_PRODUCTION, SESSION_SECRET: '' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...VALID_PRODUCTION, SESSION_SECRET: '' })).toThrow(/SESSION_SECRET/);
  });

  it('defaults an empty REDIS_URL instead of failing', () => {
    // Redis is optional; a missing value must not block the deployment.
    const config = loadConfig({ ...VALID_PRODUCTION, REDIS_URL: '' });
    expect(config.redisUrl).toBe('redis://cache:6379');
  });

  it('rejects a missing or unbuildable DATABASE_URL', () => {
    expect(() => loadConfig({ ...VALID_PRODUCTION, DATABASE_URL: '' })).toThrow(/DATABASE_URL/);
  });

  it('rejects a missing APP_BASE_URL', () => {
    expect(() => loadConfig({ ...VALID_PRODUCTION, APP_BASE_URL: '' })).toThrow(/APP_BASE_URL/);
  });

  it('rejects a non-http APP_BASE_URL', () => {
    expect(() => loadConfig({ ...VALID_PRODUCTION, APP_BASE_URL: 'quiz.example.com' })).toThrow(
      /absolute http\(s\) URL/,
    );
  });

  it('warns about a localhost APP_BASE_URL instead of failing', () => {
    // A localhost origin is only reachable on the host, but it is a valid
    // internal deployment, so it must not stop the stack.
    const config = loadConfig({ ...VALID_PRODUCTION, APP_BASE_URL: 'http://localhost:8080' });
    expect(config.appBaseUrl).toBe('http://localhost:8080');
    expect(config.warnings.join(' ')).toMatch(/localhost/);
  });

  it('reports every problem in one message', () => {
    try {
      loadConfig({
        NODE_ENV: 'production',
        APP_BASE_URL: '',
        SESSION_SECRET: '',
        DATABASE_URL: '',
        REDIS_URL: '',
      });
      throw new Error('expected loadConfig to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      for (const variable of ['SESSION_SECRET', 'DATABASE_URL', 'APP_BASE_URL']) {
        expect(message).toContain(variable);
      }
      // Redis is optional and must not appear as a blocking problem.
      expect(message).not.toContain('REDIS_URL');
    }
  });

  it('rejects a placeholder or too-short SESSION_SECRET', () => {
    expect(() =>
      loadConfig({ ...VALID_PRODUCTION, SESSION_SECRET: 'change-me-session-secret' }),
    ).toThrow(/SESSION_SECRET/);
    expect(() =>
      loadConfig({ ...VALID_PRODUCTION, SESSION_SECRET: 'please-generate-a-32-byte-hex-secret' }),
    ).toThrow(/SESSION_SECRET/);
    expect(() => loadConfig({ ...VALID_PRODUCTION, SESSION_SECRET: 'tooshort' })).toThrow(
      /SESSION_SECRET/,
    );
  });

  it('rejects a non-PostgreSQL DATABASE_URL', () => {
    expect(() =>
      loadConfig({ ...VALID_PRODUCTION, DATABASE_URL: 'mysql://user:pw@db:3306/zeropeek' }),
    ).toThrow(/PostgreSQL connection string/);
  });

  it('warns when an explicit DATABASE_URL contradicts the POSTGRES_* values', () => {
    // The exact failure that made a correctly-looking stack unreachable: the
    // example DATABASE_URL was left in place and silently won over POSTGRES_*.
    const config = loadConfig({
      ...VALID_PRODUCTION,
      DATABASE_URL: 'postgresql://user:password@db:5432/zeropeek?schema=public',
      POSTGRES_USER: 'zeropeek',
      POSTGRES_PASSWORD: 'real-secret',
      POSTGRES_DB: 'zeropeek',
    });
    expect(config.databaseUrlSource).toBe('explicit');
    expect(config.databaseTarget).toBe('user@db:5432/zeropeek');
    expect(config.warnings.join(' ')).toMatch(/DATABASE_URL is set explicitly/);
    expect(config.warnings.join(' ')).toMatch(/clear DATABASE_URL/);
  });

  it('does not warn when an explicit DATABASE_URL matches the POSTGRES_* values', () => {
    const config = loadConfig({
      ...VALID_PRODUCTION,
      DATABASE_URL: 'postgresql://zeropeek:real-secret@db:5432/zeropeek?schema=public',
      POSTGRES_USER: 'zeropeek',
      POSTGRES_PASSWORD: 'real-secret',
      POSTGRES_DB: 'zeropeek',
    });
    expect(config.warnings.join(' ')).not.toMatch(/DATABASE_URL is set explicitly/);
  });

  it('reports the derived source and a password-free target', () => {
    const config = loadConfig({
      ...VALID_PRODUCTION,
      DATABASE_URL: '',
      POSTGRES_USER: 'zeropeek',
      POSTGRES_PASSWORD: 'p@ss:w/rd',
      POSTGRES_DB: 'zeropeek',
    });
    expect(config.databaseUrlSource).toBe('derived');
    expect(config.databaseTarget).toBe('zeropeek@db:5432/zeropeek');
    expect(JSON.stringify(config)).not.toContain('p@ss:w/rd');
  });
});

describe('cookie security', () => {
  it('derives COOKIE_SECURE from the APP_BASE_URL scheme', () => {
    expect(loadConfig({ APP_BASE_URL: 'https://quiz.example.com' }).cookieSecure).toBe(true);
    expect(loadConfig({ APP_BASE_URL: 'http://quiz.example.com' }).cookieSecure).toBe(false);
  });

  it('honours an explicit COOKIE_SECURE', () => {
    expect(
      loadConfig({ APP_BASE_URL: 'http://quiz.example.com', COOKIE_SECURE: 'true' }).cookieSecure,
    ).toBe(true);
    expect(
      loadConfig({ APP_BASE_URL: 'https://quiz.example.com', COOKIE_SECURE: 'false' }).cookieSecure,
    ).toBe(false);
  });
});

describe('loadConfig outside production', () => {
  it('keeps lenient defaults in development', () => {
    const config = loadConfig({});
    expect(config.nodeEnv).toBe('development');
    expect(config.sessionSecret).toBe('phase-0-placeholder');
    expect(config.databaseUrl).toBe('');
  });

  it('treats set-but-empty values as unset', () => {
    const config = loadConfig({
      APP_BASE_URL: '',
      CORS_ORIGIN: '',
      SESSION_SECRET: '',
      REDIS_URL: '',
    });
    expect(config.appBaseUrl).toBe('http://localhost:8080');
    expect(config.corsOrigin).toBe('http://localhost:8080');
    expect(config.sessionSecret).toBe('phase-0-placeholder');
    expect(config.redisUrl).toBe('redis://cache:6379');
  });

  it('does not require secrets in test mode', () => {
    expect(() => loadConfig({ NODE_ENV: 'test' })).not.toThrow();
  });

  it('reads SESSION_TTL_HOURS and falls back to 72h', () => {
    expect(loadConfig({ SESSION_TTL_HOURS: '1' }).sessionTtlMs).toBe(60 * 60 * 1000);
    expect(loadConfig({ SESSION_TTL_HOURS: 'nope' }).sessionTtlMs).toBe(72 * 60 * 60 * 1000);
    expect(loadConfig({}).sessionTtlMs).toBe(72 * 60 * 60 * 1000);
  });
});

describe('mail configuration (Phase 6.3)', () => {
  it('reads the SMTP variables, defaulting the sender name and TTL', () => {
    const config = loadConfig({ SMTP_URL: 'smtps://user:key@smtp.example.com:465' });
    expect(config.smtpUrl).toBe('smtps://user:key@smtp.example.com:465');
    expect(config.mailFromName).toBe('ZeroPeek');
    expect(config.emailVerifyTtlMs).toBe(24 * 60 * 60 * 1000);
  });

  it('reads MAIL_VERIFY_TTL_HOURS and ignores a non-positive value', () => {
    expect(loadConfig({ MAIL_VERIFY_TTL_HOURS: '2' }).emailVerifyTtlMs).toBe(2 * 60 * 60 * 1000);
    expect(loadConfig({ MAIL_VERIFY_TTL_HOURS: '0' }).emailVerifyTtlMs).toBe(24 * 60 * 60 * 1000);
    expect(loadConfig({ MAIL_VERIFY_TTL_HOURS: '-3' }).emailVerifyTtlMs).toBe(24 * 60 * 60 * 1000);
    expect(loadConfig({ MAIL_VERIFY_TTL_HOURS: 'x' }).emailVerifyTtlMs).toBe(24 * 60 * 60 * 1000);
  });

  it('never requires mail, so registration works without it', () => {
    expect(() => loadConfig(VALID_PRODUCTION)).not.toThrow();
    expect(loadConfig(VALID_PRODUCTION).smtpUrl).toBe('');
  });

  it('warns in production when mail is not configured', () => {
    const config = loadConfig(VALID_PRODUCTION);
    expect(config.warnings.some((warning) => warning.includes('SMTP_URL'))).toBe(true);
  });
});

describe('SMTP assembly and password-reset TTL (Phase 6.20)', () => {
  it('prefers an explicit SMTP_URL over the discrete variables', () => {
    expect(
      resolveSmtpUrl({
        SMTP_URL: ' smtp://legacy:pass@smtp.example.com:2525 ',
        SMTP_HOST: 'smtp-relay.brevo.com',
        SMTP_USER: 'brevo@example.com',
        SMTP_PASS: 'secret',
      }),
    ).toBe('smtp://legacy:pass@smtp.example.com:2525');
  });

  it('builds the URL from the discrete Brevo variables and defaults to port 587', () => {
    const url = resolveSmtpUrl({
      SMTP_HOST: 'smtp-relay.brevo.com',
      SMTP_USER: 'noreply@mail.zeropeek.xubi.org',
      SMTP_PASS: 'secret',
    })!;
    const parsed = new URL(url);
    expect(parsed.protocol).toBe('smtp:');
    expect(parsed.hostname).toBe('smtp-relay.brevo.com');
    expect(parsed.port).toBe('587');
    // The user is percent-encoded (the @ would end the authority otherwise).
    expect(decodeURIComponent(parsed.username)).toBe('noreply@mail.zeropeek.xubi.org');
    expect(decodeURIComponent(parsed.password)).toBe('secret');
  });

  it('honours SMTP_PORT and SMTP_SECURE', () => {
    const plain = new URL(
      resolveSmtpUrl({
        SMTP_HOST: 'smtp.example.com',
        SMTP_PORT: '2525',
        SMTP_USER: 'u',
        SMTP_PASS: 'p',
      })!,
    );
    expect(plain.protocol).toBe('smtp:');
    expect(plain.port).toBe('2525');

    const secure = new URL(
      resolveSmtpUrl({
        SMTP_HOST: 'smtp.example.com',
        SMTP_SECURE: 'true',
        SMTP_USER: 'u',
        SMTP_PASS: 'p',
      })!,
    );
    // Secure means the implicit-TLS scheme, still on the default relay port.
    expect(secure.protocol).toBe('smtps:');
    expect(secure.port).toBe('587');
  });

  it('encodes credentials so special characters cannot break the URL', () => {
    const url = resolveSmtpUrl({
      SMTP_HOST: 'smtp.example.com',
      SMTP_USER: 'a@b',
      SMTP_PASS: 'p@ss:word',
    })!;
    // Exactly one authority – the password cannot smuggle a new host in.
    expect(new URL(url).host).toBe('smtp.example.com:587');
    expect(decodeURIComponent(new URL(url).username)).toBe('a@b');
    expect(decodeURIComponent(new URL(url).password)).toBe('p@ss:word');
  });

  it('falls back to 587 for an unusable port and needs all three parts', () => {
    const url = resolveSmtpUrl({
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: 'nope',
      SMTP_USER: 'u',
      SMTP_PASS: 'p',
    })!;
    expect(new URL(url).port).toBe('587');
    expect(resolveSmtpUrl({ SMTP_HOST: 'smtp.example.com', SMTP_USER: 'u' })).toBeUndefined();
    expect(resolveSmtpUrl({ SMTP_USER: 'u', SMTP_PASS: 'p' })).toBeUndefined();
    expect(resolveSmtpUrl({})).toBeUndefined();
  });

  it('assembles the discrete variables into the config and keeps the no-op without them', () => {
    const config = loadConfig({
      SMTP_HOST: 'smtp-relay.brevo.com',
      SMTP_USER: 'u',
      SMTP_PASS: 'p',
      MAIL_FROM: 'noreply@mail.zeropeek.xubi.org',
    });
    const parsed = new URL(config.smtpUrl);
    expect(parsed.hostname).toBe('smtp-relay.brevo.com');
    expect(parsed.port).toBe('587');
    expect(loadConfig(VALID_PRODUCTION).smtpUrl).toBe('');
  });

  it('defaults requireTLS on and lets only an explicit flag relax it', () => {
    expect(loadConfig({}).smtpRequireTls).toBe(true);
    expect(loadConfig({ SMTP_REQUIRE_TLS: 'false' }).smtpRequireTls).toBe(false);
    expect(loadConfig({ SMTP_REQUIRE_TLS: 'off' }).smtpRequireTls).toBe(false);
    expect(loadConfig({ SMTP_REQUIRE_TLS: 'true' }).smtpRequireTls).toBe(true);
  });

  it('defaults the reset link lifetime to 60 minutes and reads MAIL_RESET_TTL_MINUTES', () => {
    expect(loadConfig({}).passwordResetTtlMs).toBe(60 * 60 * 1000);
    expect(loadConfig({ MAIL_RESET_TTL_MINUTES: '15' }).passwordResetTtlMs).toBe(15 * 60 * 1000);
    expect(loadConfig({ MAIL_RESET_TTL_MINUTES: '0' }).passwordResetTtlMs).toBe(60 * 60 * 1000);
    expect(loadConfig({ MAIL_RESET_TTL_MINUTES: 'x' }).passwordResetTtlMs).toBe(60 * 60 * 1000);
  });

  it('names both SMTP forms in the production warning', () => {
    const config = loadConfig(VALID_PRODUCTION);
    const warning = config.warnings.find((entry) => entry.includes('SMTP'));
    expect(warning).toBeDefined();
    expect(warning).toContain('SMTP_URL');
    expect(warning).toContain('SMTP_HOST');
  });
});

describe('auth rate limits', () => {
  it('is on outside the test environment', () => {
    expect(loadConfig({}).authRateLimits).toBe(true);
    expect(loadConfig(VALID_PRODUCTION).authRateLimits).toBe(true);
  });

  it('is off in tests unless explicitly requested', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).authRateLimits).toBe(false);
    expect(loadConfig({ NODE_ENV: 'test', AUTH_RATE_LIMITS: 'true' }).authRateLimits).toBe(true);
    expect(loadConfig({ NODE_ENV: 'test', AUTH_RATE_LIMITS: '0' }).authRateLimits).toBe(false);
  });
});

describe('socket rate limits', () => {
  it('is on outside the test environment', () => {
    expect(loadConfig({}).socketRateLimits).toBe(true);
    expect(loadConfig(VALID_PRODUCTION).socketRateLimits).toBe(true);
  });

  it('is off in tests unless explicitly requested', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).socketRateLimits).toBe(false);
    expect(loadConfig({ NODE_ENV: 'test', SOCKET_RATE_LIMITS: 'true' }).socketRateLimits).toBe(
      true,
    );
    expect(loadConfig({ NODE_ENV: 'test', SOCKET_RATE_LIMITS: '0' }).socketRateLimits).toBe(false);
  });
});
