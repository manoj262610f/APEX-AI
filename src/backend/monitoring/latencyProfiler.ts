import type { LatencyStageMetric } from '../../shared/types/trading.ts';

export type LatencyStageName =
  | 'ws_event_ms'
  | 'data_normalization_ms'
  | 'indicator_calc_ms'
  | 'feature_calc_ms'
  | 'model_inference_ms'
  | 'strategy_eval_ms'
  | 'risk_check_ms'
  | 'order_submit_ms'
  | 'order_ack_ms'
  | 'fill_ms';

export class LatencyProfiler {
  private readonly maxSamplesPerStage: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(maxSamplesPerStage = 250) {
    this.maxSamplesPerStage = maxSamplesPerStage;
  }

  public record(stage: LatencyStageName | string, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    let arr = this.buckets.get(stage);
    if (!arr) {
      arr = [];
      this.buckets.set(stage, arr);
    }
    arr.push(durationMs);
    if (arr.length > this.maxSamplesPerStage) {
      arr.shift();
    }
  }

  public timeSync<T>(stage: LatencyStageName | string, fn: () => T): T {
    const start = performance.now();
    try {
      return fn();
    } finally {
      this.record(stage, performance.now() - start);
    }
  }

  public async timeAsync<T>(stage: LatencyStageName | string, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      this.record(stage, performance.now() - start);
    }
  }

  public getStageMetric(stage: string): LatencyStageMetric {
    const arr = this.buckets.get(stage) ?? [];
    if (arr.length === 0) {
      return { stage, count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, lastMs: 0 };
    }
    const sorted = [...arr].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const p50Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5));
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return {
      stage,
      count: arr.length,
      avgMs: Number((sum / arr.length).toFixed(3)),
      p50Ms: Number(sorted[p50Idx].toFixed(3)),
      p95Ms: Number(sorted[p95Idx].toFixed(3)),
      maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
      lastMs: Number(arr[arr.length - 1].toFixed(3)),
    };
  }

  public getSummary(): LatencyStageMetric[] {
    const orderedStages: LatencyStageName[] = [
      'ws_event_ms',
      'data_normalization_ms',
      'indicator_calc_ms',
      'feature_calc_ms',
      'strategy_eval_ms',
      'model_inference_ms',
      'risk_check_ms',
      'order_submit_ms',
      'order_ack_ms',
      'fill_ms',
    ];
    const extras = Array.from(this.buckets.keys()).filter(
      (k) => !(orderedStages as string[]).includes(k)
    );
    return [...orderedStages, ...extras]
      .filter((stage) => (this.buckets.get(stage)?.length ?? 0) > 0)
      .map((stage) => this.getStageMetric(stage));
  }

  public reset(): void {
    this.buckets.clear();
  }
}

export const defaultLatencyProfiler = new LatencyProfiler();
