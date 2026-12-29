'use client';

import { type ReactNode, useId, useState } from 'react';

/** Direct controls on desktop; one labeled disclosure before phone content. */
export function CompactDisclosure({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="compact-disclosure" data-expanded={expanded}>
      <button
        type="button"
        className="lcars-control compact-disclosure__toggle"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
      >
        {label} <span aria-hidden="true">{expanded ? '−' : '+'}</span>
      </button>
      <div id={id} className="compact-disclosure__content">
        {children}
      </div>
    </div>
  );
}
