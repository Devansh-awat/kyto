import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';

export const keys = () =>
  createEnv({
    server: {
      HACKCLUB_API_KEY: z.string().min(1).startsWith('sk-hc-'),
      AI_GATEWAY_API_KEY: z.string().min(1).optional(),
      // Off since 2026-12-24, for now (owner's call: its money is nearly gone).
      // Set it to `false` to have kyto use the Vercel key again.
      AI_GATEWAY_PAUSED: z.stringbool().default(true),
      INFERENCE_API_KEY: z.string().min(1).optional(),
      GEMINI_API_KEY: z.string().min(1).optional(),
      GEMINI_BASE_URL: z.url().optional(),
      MEBBO_API_KEY: z.string().min(1).optional(),
      MEBBO_BASE_URL: z.url().optional(),
      EXA_API_KEY: z.string().min(1),
    },
    runtimeEnv: {
      HACKCLUB_API_KEY: process.env.HACKCLUB_API_KEY,
      AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY,
      AI_GATEWAY_PAUSED: process.env.AI_GATEWAY_PAUSED,
      INFERENCE_API_KEY: process.env.INFERENCE_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GEMINI_BASE_URL: process.env.GEMINI_BASE_URL,
      MEBBO_API_KEY: process.env.MEBBO_API_KEY,
      MEBBO_BASE_URL: process.env.MEBBO_BASE_URL,
      EXA_API_KEY: process.env.EXA_API_KEY,
    },
    emptyStringAsUndefined: true,
  });
