class MetricsRegistry {
  private counters = new Map<string, number>();
  private dispatchLatenciesMs: number[] = [];
  private readonly maxSamples = 2000;

  inc(name: string, value = 1): void {
    this.counters.set(name, (this.counters.get(name) || 0) + value);
  }

  observeDispatchLatency(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.dispatchLatenciesMs.push(ms);
    if (this.dispatchLatenciesMs.length > this.maxSamples) {
      this.dispatchLatenciesMs.shift();
    }
  }

  getCounter(name: string): number {
    return this.counters.get(name) || 0;
  }

  getLatencyStats(): { avgMs: number; p95Ms: number; samples: number } {
    if (this.dispatchLatenciesMs.length === 0) {
      return { avgMs: 0, p95Ms: 0, samples: 0 };
    }
    const sorted = [...this.dispatchLatenciesMs].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return {
      avgMs: Math.round(sum / sorted.length),
      p95Ms: Math.round(sorted[p95Idx]),
      samples: sorted.length,
    };
  }

  toPrometheus(): string {
    const lines: string[] = [
      '# HELP tomato_http_requests_total Total HTTP requests processed',
      '# TYPE tomato_http_requests_total counter',
      `tomato_http_requests_total ${this.getCounter('http_requests_total')}`,
      '# HELP tomato_orders_created_total Total orders created',
      '# TYPE tomato_orders_created_total counter',
      `tomato_orders_created_total ${this.getCounter('orders_created_total')}`,
      '# HELP tomato_payments_succeeded_total Total verified payment webhooks succeeded',
      '# TYPE tomato_payments_succeeded_total counter',
      `tomato_payments_succeeded_total ${this.getCounter('payments_succeeded_total')}`,
      '# HELP tomato_payments_failed_total Total failed or rejected payment webhooks',
      '# TYPE tomato_payments_failed_total counter',
      `tomato_payments_failed_total ${this.getCounter('payments_failed_total')}`,
      '# HELP tomato_dispatch_offers_created_total Total rider dispatch offers created',
      '# TYPE tomato_dispatch_offers_created_total counter',
      `tomato_dispatch_offers_created_total ${this.getCounter('dispatch_offers_created_total')}`,
      '# HELP tomato_dispatch_assignments_total Total orders assigned to riders',
      '# TYPE tomato_dispatch_assignments_total counter',
      `tomato_dispatch_assignments_total ${this.getCounter('dispatch_assignments_total')}`,
      '# HELP tomato_assignment_conflicts_total Total concurrent or expired offer acceptance conflicts',
      '# TYPE tomato_assignment_conflicts_total counter',
      `tomato_assignment_conflicts_total ${this.getCounter('assignment_conflicts_total')}`,
      '# HELP tomato_location_updates_total Total rider GPS pings ingested',
      '# TYPE tomato_location_updates_total counter',
      `tomato_location_updates_total ${this.getCounter('location_updates_total')}`,
    ];
    const lat = this.getLatencyStats();
    lines.push(
      '# HELP tomato_dispatch_latency_avg_ms Rolling average dispatch latency in milliseconds',
      '# TYPE tomato_dispatch_latency_avg_ms gauge',
      `tomato_dispatch_latency_avg_ms ${lat.avgMs}`,
      '# HELP tomato_dispatch_latency_p95_ms Rolling P95 dispatch latency in milliseconds',
      '# TYPE tomato_dispatch_latency_p95_ms gauge',
      `tomato_dispatch_latency_p95_ms ${lat.p95Ms}`
    );
    return lines.join('\n') + '\n';
  }
}

export const metrics = new MetricsRegistry();
