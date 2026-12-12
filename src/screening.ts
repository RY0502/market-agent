import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { z } from 'zod';

const rupees = z.coerce.number().finite().positive().refine(
  value => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001,
  'Use amounts with at most two decimal places',
);
const percent = z.coerce.number().finite().positive();
const envSchema = z.object({
  LOOKBACK_DAYS: z.coerce.number().int().safe().positive().default(30),
  GAINERS_INCREASE_PCT: percent.default(5),
  LOSERS_DECREASE_PCT: percent.default(5),
  GAINERS_MIN_PRICE: rupees.default(400),
  GAINERS_MAX_PRICE: rupees.default(2000),
  LOSERS_MIN_PRICE: rupees.default(400),
  LOSERS_MAX_PRICE: rupees.default(1500),
  GAINERS_MIN_TURNOVER_CR: z.coerce.number().finite().nonnegative().optional(),
  LOSERS_MIN_TURNOVER_CR: z.coerce.number().finite().nonnegative().optional(),
  MIN_DAILY_TURNOVER_CR: z.coerce.number().finite().nonnegative().optional(),
}).superRefine((env, context) => {
  for (const group of ['GAINERS', 'LOSERS'] as const) {
    if (env[`${group}_MIN_PRICE`] > env[`${group}_MAX_PRICE`]) {
      context.addIssue({ code: 'custom', path: [`${group}_MAX_PRICE`], message: 'Maximum price must be at least minimum price' });
    }
  }
});

export interface ScreeningRule {
  threshold: number;
  minPrice: number;
  maxPrice: number;
  minTurnoverCr?: number;
  screenMode?: 'high_to_high' | 'clean_close';
  maxGainPercent?: number;
  minCloseLocInRange?: number;
}
export interface ScreeningConfig {
  lookbackDays: number;
  gainers: ScreeningRule;
  losers: ScreeningRule;
}
export const SHORTLIST_SIZE = 25;
export const ACTIVE_GROUPS: readonly ('gainers' | 'losers')[] = ['gainers' /*, 'losers' */];

export function loadScreeningConfig(env?: Record<string, string | undefined>): ScreeningConfig {
  if (!env) {
    let file: Record<string, string> = {};
    try {
      file = parse(readFileSync('.env'));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    // Reload screening settings for each new run.
    env = { ...process.env, ...file };
  }
  const parsed = envSchema.parse(env);
  const fallbackTurnover = parsed.MIN_DAILY_TURNOVER_CR;
  const gainersTurnover = parsed.GAINERS_MIN_TURNOVER_CR ?? fallbackTurnover;
  const losersTurnover = parsed.LOSERS_MIN_TURNOVER_CR ?? fallbackTurnover;
  const rawMode = env.GAINERS_SCREEN_MODE?.trim();
  const screenMode = rawMode === 'clean_close' || rawMode === 'high_to_high' ? rawMode : undefined;
  const maxGainRaw = env.GAINERS_MAX_GAIN_PCT !== undefined ? Number(env.GAINERS_MAX_GAIN_PCT) : undefined;
  const minCloseLocRaw = env.GAINERS_MIN_CLOSE_LOC !== undefined ? Number(env.GAINERS_MIN_CLOSE_LOC) : undefined;

  return {
    lookbackDays: parsed.LOOKBACK_DAYS,
    gainers: {
      threshold: parsed.GAINERS_INCREASE_PCT,
      minPrice: parsed.GAINERS_MIN_PRICE,
      maxPrice: parsed.GAINERS_MAX_PRICE,
      ...(gainersTurnover !== undefined && gainersTurnover > 0 ? { minTurnoverCr: gainersTurnover } : {}),
      ...(screenMode ? { screenMode } : {}),
      ...(maxGainRaw !== undefined && Number.isFinite(maxGainRaw) && maxGainRaw > 0 ? { maxGainPercent: maxGainRaw } : {}),
      ...(minCloseLocRaw !== undefined && Number.isFinite(minCloseLocRaw) && minCloseLocRaw >= 0 ? { minCloseLocInRange: minCloseLocRaw } : {}),
    },
    losers: {
      threshold: parsed.LOSERS_DECREASE_PCT,
      minPrice: parsed.LOSERS_MIN_PRICE,
      maxPrice: parsed.LOSERS_MAX_PRICE,
      ...(losersTurnover !== undefined && losersTurnover > 0 ? { minTurnoverCr: losersTurnover } : {}),
    },
  };
}

/**
 * Production screening defaults backed by 33-day walk-forward NSE analysis:
 * avoids chasing single-day high-to-high blowoffs and enforces >= 10 Cr 20d liquidity
 * and clean close strength even if VM .env retains older legacy parameters.
 */
export function loadProductionScreeningConfig(env?: Record<string, string | undefined>): ScreeningConfig {
  const base = loadScreeningConfig(env);
  const resolvedMode = base.gainers.screenMode ?? 'clean_close';
  return {
    ...base,
    gainers: {
      ...base.gainers,
      screenMode: resolvedMode,
      threshold: resolvedMode === 'clean_close' ? Math.min(base.gainers.threshold, 2.8) : base.gainers.threshold,
      maxGainPercent: base.gainers.maxGainPercent ?? 10.5,
      minCloseLocInRange: base.gainers.minCloseLocInRange ?? 0.55,
      minTurnoverCr: Math.max(base.gainers.minTurnoverCr ?? 0, 10),
    },
  };
}

export function withinPrice(price: number, rule: ScreeningRule): boolean {
  return price >= rule.minPrice && price <= rule.maxPrice;
}

export function withinTurnover(turnover: number, rule: ScreeningRule): boolean {
  if (!rule.minTurnoverCr || rule.minTurnoverCr <= 0) return true;
  const minTurnoverRupees = rule.minTurnoverCr * 10_000_000;
  return turnover >= minTurnoverRupees;
}
