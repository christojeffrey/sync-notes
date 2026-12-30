const COUNTED_MILLIS = 10 * 60 * 1000;

export class TooManyDeletesError extends Error {}

/** Counts the files that were deleted or emptied in the last 10 minutes, so that many small deletes reach the limit too. */
export class DeleteLimit {
  private deleteTimes: number[] = [];

  constructor(private readonly maxDeletes: number) {}

  countDelete(): void {
    this.deleteTimes.push(Date.now());
  }

  isExceededBy(waitingDeleteCount: number): boolean {
    if (waitingDeleteCount === 0) {
      return false;
    }
    const firstCountedMillis = Date.now() - COUNTED_MILLIS;
    this.deleteTimes = this.deleteTimes.filter((deleteTime) => deleteTime >= firstCountedMillis);
    return this.deleteTimes.length + waitingDeleteCount > this.maxDeletes;
  }
}
