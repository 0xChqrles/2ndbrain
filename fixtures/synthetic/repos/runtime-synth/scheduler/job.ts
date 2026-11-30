// A job waiting to run. Synthetic toy code for the sbrain demo world.
export interface Job {
  id: string;
  tenant: string;
  /** Higher runs first under priority-aware strategies (none ship yet). */
  priority: number;
  /** Milliseconds since the scheduler started. */
  submittedAt: number;
}
