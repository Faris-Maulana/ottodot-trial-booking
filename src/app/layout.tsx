import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: 'Ottodot — Trial Booking',
  description: 'Trial class booking with correctness guarantees under concurrent payment.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <main>
          <nav className="nav">
            <Link href="/">Book a trial</Link>
            <Link href="/admin">Admin &amp; rosters</Link>
          </nav>
          {children}
        </main>
      </body>
    </html>
  );
}
