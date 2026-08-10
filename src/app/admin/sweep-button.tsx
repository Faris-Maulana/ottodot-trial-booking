'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

export function SweepHoldsButton() {
  const router = useRouter();
  const [result, setResult] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  async function sweep() {
    setRunning(true);
    try {
      const response = await fetch('/api/admin/expire-holds', { method: 'POST' });
      const payload = await response.json();
      setResult(`Expired ${payload.expired} abandoned checkout(s).`);
      router.refresh();
    } catch {
      setResult('Could not reach the server.');
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <button type="button" className="secondary" onClick={sweep} disabled={running}>
        {running ? 'Sweeping…' : 'Run hold sweeper'}
      </button>
      {result ? <span className="muted">{result}</span> : null}
    </>
  );
}
