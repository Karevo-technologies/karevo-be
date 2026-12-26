import { Injectable } from '@nestjs/common';

/**
 * Tells the export job when there may be work, so it doesn't query the database
 * every minute for nothing: with the API kept awake, a query every minute would
 * stop the database from ever pausing (D-47). It starts out "maybe", so exports
 * queued before a restart are still picked up.
 */
@Injectable()
export class DataExportQueue {
  private maybeWork = true;

  /** An export was queued (or might be waiting): check on the next run. */
  notify(): void {
    this.maybeWork = true;
  }

  /** True when there may be work; clears the signal, so the caller checks once. */
  take(): boolean {
    const maybe = this.maybeWork;
    this.maybeWork = false;
    return maybe;
  }
}
