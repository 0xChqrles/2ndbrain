// Synthetic fixture code (harness contract test). A weighted pick over pending jobs.
export interface Job {
  id: string;
  weight: number;
}

export function pickNext(jobs: readonly Job[]): Job | undefined {
  return [...jobs].sort((a, b) => b.weight - a.weight)[0];
}
