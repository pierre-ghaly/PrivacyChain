// "8 seconds", "5 minutes", "2 hours", "30 days": the largest unit that divides the value evenly.
export function formatDuration(seconds: number): string {
  if (seconds <= 0) return 'no delay';
  const units: [string, number][] = [['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
  for (const [name, size] of units) {
    if (seconds % size === 0) {
      const n = seconds / size;
      return `${n} ${name}${n === 1 ? '' : 's'}`;
    }
  }
  return `${seconds} seconds`;
}

export function errorMessage(error: unknown, fallback: string): string {
  const e = error as { shortMessage?: string; message?: string } | null;
  return e?.shortMessage || e?.message || fallback;
}
