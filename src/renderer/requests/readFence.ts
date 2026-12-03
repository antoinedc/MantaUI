import type { RequestRow } from "./contracts";

export class RequestReadFence {
  generation = 0;
  watermark = -1;
  private records = new Map<string, { record: number; order: number }>();
  reconnect() { this.generation++; }
  resetBox() { this.reconnect(); this.watermark = -1; this.records.clear(); }
  accept(generation: number, watermark: number): boolean {
    if (generation !== this.generation || !Number.isSafeInteger(watermark) || watermark < this.watermark) return false;
    this.watermark = watermark;
    return true;
  }
  acceptRows(rows: RequestRow[]): boolean {
    for (const row of rows) {
      const old = this.records.get(`${row.request.projectSlug}:${row.request.requestId}`);
      if (old && (row.recordRevision < old.record || (row.delivery?.order ?? 0) < old.order)) return false;
    }
    for (const row of rows) this.records.set(`${row.request.projectSlug}:${row.request.requestId}`, { record: row.recordRevision, order: row.delivery?.order ?? 0 });
    return true;
  }
}

export function currentAnswer(row: RequestRow) {
  return row.currentAnswer?.requestRevision === row.requestRevision ? row.currentAnswer : null;
}
