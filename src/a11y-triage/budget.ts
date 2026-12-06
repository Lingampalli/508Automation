import { log } from './util.js';

/**
 * Run budget and circuit breaker (S2.6).
 *
 * When a budget is exhausted the run does not fail and does not keep spending - the
 * remaining findings are marked NEEDS_HUMAN with a reason, which is the only degradation
 * that is safe for a compliance pipeline. Silently passing them would manufacture a
 * conformance claim; failing the build would teach teams to disable the stage.
 */

export interface BudgetLimits {
  maxInputTokensPerRun: number;
  maxOutputTokensPerRun: number;
  maxEstimatedCostUsdPerRun: number;
  pricing: { inputUsdPer1kTokens: number; outputUsdPer1kTokens: number };
}

export interface BudgetState {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  exhausted: boolean;
  exhaustedReason?: string;
  exhaustedAfter?: number;
  callsMade: number;
}

export class Budget {
  private state: BudgetState = {
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    exhausted: false,
    callsMade: 0,
  };

  constructor(private readonly limits: BudgetLimits) {}

  /** True when the pricing table is filled in, so the cost ceiling is meaningful. */
  get costEnforced(): boolean {
    return this.limits.pricing.inputUsdPer1kTokens > 0 || this.limits.pricing.outputUsdPer1kTokens > 0;
  }

  canProceed(): boolean {
    return !this.state.exhausted;
  }

  record(inputTokens: number, outputTokens: number): void {
    this.state.inputTokens += inputTokens;
    this.state.outputTokens += outputTokens;
    this.state.callsMade += 1;
    this.state.estimatedCostUsd =
      (this.state.inputTokens / 1000) * this.limits.pricing.inputUsdPer1kTokens +
      (this.state.outputTokens / 1000) * this.limits.pricing.outputUsdPer1kTokens;

    const reason = this.breachReason();
    if (reason && !this.state.exhausted) {
      this.state.exhausted = true;
      this.state.exhaustedReason = reason;
      this.state.exhaustedAfter = this.state.callsMade;
      log.warn(
        `Budget exhausted after ${this.state.callsMade} model call(s): ${reason}. ` +
          'Remaining findings will be recorded as NEEDS_HUMAN rather than triaged.'
      );
    }
  }

  private breachReason(): string | null {
    if (this.limits.maxInputTokensPerRun > 0 && this.state.inputTokens >= this.limits.maxInputTokensPerRun) {
      return `input tokens ${this.state.inputTokens} >= limit ${this.limits.maxInputTokensPerRun}`;
    }
    if (this.limits.maxOutputTokensPerRun > 0 && this.state.outputTokens >= this.limits.maxOutputTokensPerRun) {
      return `output tokens ${this.state.outputTokens} >= limit ${this.limits.maxOutputTokensPerRun}`;
    }
    if (
      this.costEnforced &&
      this.limits.maxEstimatedCostUsdPerRun > 0 &&
      this.state.estimatedCostUsd >= this.limits.maxEstimatedCostUsdPerRun
    ) {
      return `estimated cost $${this.state.estimatedCostUsd.toFixed(2)} >= limit $${this.limits.maxEstimatedCostUsdPerRun}`;
    }
    return null;
  }

  snapshot(): BudgetState {
    return { ...this.state };
  }

  report(): string {
    const s = this.state;
    const cost = this.costEnforced ? `$${s.estimatedCostUsd.toFixed(4)}` : 'not priced (pricing table is zeroed)';
    return `calls=${s.callsMade} inputTokens=${s.inputTokens} outputTokens=${s.outputTokens} estCost=${cost}`;
  }
}
