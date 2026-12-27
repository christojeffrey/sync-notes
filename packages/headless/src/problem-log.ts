/** Logs each problem once, because each pass finds it again. */
export class ProblemLog {
  private readonly loggedProblems = new Set<string>();

  constructor(private readonly log: (message: string) => void) {}

  logProblem(problem: string): void {
    if (!this.loggedProblems.has(problem)) {
      this.loggedProblems.add(problem);
      this.log(problem);
    }
  }

  /** One file that fails must not hold back the others, and the next pass tries it again. */
  async logFailure(path: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.logProblem(`Failed ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
