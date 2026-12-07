import { z } from 'zod';

const csv = (s: string) =>
  s
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),

  MONGO_URI: z.string().min(1, 'MONGO_URI is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  // PHONE_HASH_PEPPER (Phase 1) is no longer used. An old .env that still has it keeps working:
  // zod strips unknown keys, so it is simply ignored.

  // Google Sign-In. Required in production (checked below); optional locally so email login can be
  // tried before the Google Cloud project exists. /api/auth/google answers 503 until it is set.
  GOOGLE_WEB_CLIENT_ID: optionalString,
  GOOGLE_ANDROID_CLIENT_ID: optionalString,

  CORS_ORIGINS: z
    .string()
    .min(1, 'CORS_ORIGINS is required')
    .transform(csv)
    .refine((list) => list.length > 0, 'CORS_ORIGINS must list at least one origin')
    .refine((list) => !list.includes('*'), 'CORS_ORIGINS must not contain "*"')
    .refine(
      (list) => list.every((o) => /^https?:\/\/[^/\s]+$/.test(o)),
      'CORS_ORIGINS entries must look like https://example.com (no path, no trailing slash)',
    ),

  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  MESSAGE_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),

  // Encrypted media blobs on local disk (dev / single instance). Use S3/R2 behind BlobStore in production.
  MEDIA_DIR: z.string().min(1).default('./data/media'),

  // Phase 6: data-only wake-up pushes through the Expo Push service (which relays to FCM / APNs).
  // EXPO_ACCESS_TOKEN is optional ("enhanced push security" in the Expo dashboard); PUSH_ENABLED=false turns pushes off.
  EXPO_ACCESS_TOKEN: optionalString,
  PUSH_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // Optional until the phase that needs them
  S3_ENDPOINT: optionalString,
  S3_REGION: optionalString,
  S3_BUCKET: optionalString,
  S3_ACCESS_KEY_ID: optionalString,
  S3_SECRET_ACCESS_KEY: optionalString,
}).superRefine((env, ctx) => {
  if (env.NODE_ENV === 'production' && !env.GOOGLE_WEB_CLIENT_ID) {
    ctx.addIssue({
      code: 'custom',
      path: ['GOOGLE_WEB_CLIENT_ID'],
      message: 'GOOGLE_WEB_CLIENT_ID is required in production',
    });
  }
});

export type Env = z.infer<typeof envSchema>;

/** Pure parser (used by tests). Throws a readable Error on invalid input. */
export function parseEnv(raw: NodeJS.ProcessEnv | Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return result.data;
}

let cached: Env | undefined;

/** Loads env once. Exits the process (code 1) if configuration is invalid. */
export function getEnv(): Env {
  if (cached) return cached;
  try {
    cached = parseEnv(process.env);
  } catch (err) {
    console.error((err as Error).message);
    console.error('\nSee .env.example. Refusing to start.');
    process.exit(1);
  }
  return cached;
}
