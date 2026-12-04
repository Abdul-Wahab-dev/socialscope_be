import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .default("false")
  .transform((v) => v === "true" || v === "1");

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  API_PREFIX: z.string().default("/api/v1"),
  APP_NAME: z.string().default("SocialScope"),
  API_URL: z.url(),
  FRONTEND_URL: z.url(),
  COOKIE_DOMAIN: z.string().optional().default(""),

  DB_HOST: z.string().min(1),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string(),
  DB_NAME: z.string().min(1),
  DB_LOGGING: bool,
  DB_SSL: bool,

  JWT_ACCESS_SECRET: z
    .string()
    .min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  JWT_REFRESH_SECRET: z
    .string()
    .min(32, "JWT_REFRESH_SECRET must be at least 32 characters"),
  JWT_ACCESS_EXPIRES_IN: z.string().default("15m"),
  JWT_REFRESH_EXPIRES_DAYS: z.coerce.number().int().positive().default(30),
  ENCRYPTION_KEY: z
    .string()
    .regex(
      /^[0-9a-fA-F]{64}$/,
      "ENCRYPTION_KEY must be 64 hex characters (32 bytes)"
    ),

  CREATOR_REGISTRATION_FEE_CENTS: z.coerce.number().int().min(0).default(300),
  CURRENCY: z.string().length(3).default("usd"),
  FOUNDING_CREATOR_FREE_SLOTS: z.coerce.number().int().min(0).default(0),
  GUEST_SEARCH_LIMIT: z.coerce.number().int().min(0).default(3),
  WEEKLY_FREE_SEARCH_LIMIT: z.coerce.number().int().min(0).default(15),

  STRIPE_SECRET_KEY: z.string().optional().default(""),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(""),

  SOCIAL_OAUTH_MOCK: bool,
  SOCIAL_SYNC_CRON: z.string().default("0 */12 * * *"),
  INSTAGRAM_APP_ID: z.string().optional().default(""),
  INSTAGRAM_APP_SECRET: z.string().optional().default(""),
  TIKTOK_CLIENT_KEY: z.string().optional().default(""),
  TIKTOK_CLIENT_SECRET: z.string().optional().default(""),
  GOOGLE_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(""),
  // Facebook Pages (Meta app → App settings → Basic). Not the Instagram app ID/secret.
  FACEBOOK_APP_ID: z.string().optional().default(""),
  FACEBOOK_APP_SECRET: z.string().optional().default(""),
  // Business-type Meta apps use Facebook Login for Business: set the Configuration ID here
  FACEBOOK_LOGIN_CONFIG_ID: z.string().optional().default(""),
  META_GRAPH_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .default("v25.0"),

  // Paddle
  PADDLE_API_KEY: z.string().optional(),
  PADDLE_WEBHOOK_SECRET: z.string().optional(),

  PADDLE_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),

  PADDLE_CREATOR_REGISTRATION_PRICE_ID: z.string().optional(),
  PADDLE_SEARCH_STARTER_PRICE_ID: z.string().optional(),
  PADDLE_SEARCH_GROWTH_PRICE_ID: z.string().optional(),
  PADDLE_SEARCH_AGENCY_PRICE_ID: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Fail fast with a readable message instead of crashing later with undefined config
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === "production";
export const isTest = env.NODE_ENV === "test";
export const paymentsMocked = !env.PADDLE_API_KEY;
