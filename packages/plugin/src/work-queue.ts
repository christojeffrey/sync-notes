export class QueueStoppedError extends Error {}

/** Runs one piece of work at a time, in the order in which it was added. */
export class WorkQueue {
  private lastWork: Promise<unknown> = Promise.resolve();
  private isStopped = false;

  run<TResult>(work: () => Promise<TResult>): Promise<TResult> {
    const result = this.lastWork.then(() => {
      if (this.isStopped) {
        throw new QueueStoppedError();
      }
      return work();
    });
    this.lastWork = result.catch(() => {});
    return result;
  }

  /** Resolves when the running work is finished. Work that has not started rejects with a QueueStoppedError. */
  async stop(): Promise<void> {
    this.isStopped = true;
    await this.lastWork;
  }
}
