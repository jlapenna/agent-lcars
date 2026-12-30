'use client';

import { Table, TableScrollContainer } from '@mantine/core';
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

/**
 * The one table (docs/console-information-architecture.md "One scaffold"):
 * every list the console draws as a table is a `DataTable`, and nothing else
 * renders a `<table>`. One treatment, `.data-table`, in global.css; a list
 * picks its columns, not a table of its own. Server pages pass rendered
 * children across this client boundary; it measures only the native scrollport.
 */
export function DataTable({
  children,
  minWidth,
  visibleFrom,
  stack = false,
  scrollLabel,
  className,
  style,
  ...rest
}: {
  children: ReactNode;
  /** Scrolls the table sideways below this width. */
  minWidth?: number;
  /** Hidden below this breakpoint, where the list draws its card rows. */
  visibleFrom?: 'sm';
  /** On a phone each row is laid out as a card with 44px link targets. */
  stack?: boolean;
  /** Names the scroll container as a focusable region, so a keyboard can
   * scroll a table wider than the screen. */
  scrollLabel?: string;
  /** A thing's own column rules (`ops-dispatch-table`). */
  className?: string;
  style?: CSSProperties;
  'data-testid'?: string;
  'aria-label'?: string;
}) {
  const scrollport = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = scrollport.current;
    if (!element) return;
    const measure = () =>
      setOverflows(
        element.clientWidth > 0 &&
          element.scrollWidth > element.clientWidth + 1,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const table = element.querySelector('table');
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [minWidth]);
  const table = (
    <Table
      highlightOnHover
      verticalSpacing="xs"
      fz="sm"
      className={['data-table', className].filter(Boolean).join(' ')}
      data-stack={stack ? '' : undefined}
      style={style}
      visibleFrom={minWidth === undefined ? visibleFrom : undefined}
      {...rest}
    >
      {children}
    </Table>
  );
  if (minWidth === undefined) return table;
  return (
    <TableScrollContainer
      ref={scrollport}
      type="native"
      minWidth={minWidth}
      visibleFrom={visibleFrom}
      className="data-table-scroll"
      role="region"
      aria-label={scrollLabel ?? rest['aria-label'] ?? 'Scrollable table'}
      tabIndex={overflows ? 0 : undefined}
      title={overflows ? 'Scroll sideways to read all columns' : undefined}
    >
      {table}
    </TableScrollContainer>
  );
}
