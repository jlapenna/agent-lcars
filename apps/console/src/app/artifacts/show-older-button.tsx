'use client';

import { Button } from '@mantine/core';
import Link from 'next/link';

/** Extends the list in place: the router keeps the scroll position. */
export function ShowOlderButton({
  href,
  count,
}: {
  href: string;
  count: number;
}) {
  return (
    <Button
      component={Link}
      href={href}
      scroll={false}
      prefetch={false}
      variant="default"
    >
      Show {count} older
    </Button>
  );
}
