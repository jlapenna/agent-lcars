import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DataWarnings } from './console-header';
import { ConsoleWorkspace } from './console-workspace';

describe('ConsoleWorkspace', () => {
  it('keeps warnings, the toolbar and the content in operational order', () => {
    render(
      <ConsoleWorkspace
        ariaLabel="Session archive"
        warnings={<p>Partial data</p>}
        toolbar={<button type="button">By issue</button>}
      >
        <p>Archive rows</p>
      </ConsoleWorkspace>,
    );

    const workspace = screen.getByRole('region', { name: 'Session archive' });
    expect(workspace.textContent).toBe('Partial dataBy issueArchive rows');
    expect(workspace).toHaveClass(
      'console-workspace',
      'console-workspace--list',
    );
    expect(
      workspace.querySelector('.console-workspace__warnings')?.textContent,
    ).toBe('Partial data');
    expect(
      workspace.querySelector('.console-workspace__toolbar')?.textContent,
    ).toBe('By issue');
    expect(
      workspace.querySelector('.console-workspace__content')?.textContent,
    ).toBe('Archive rows');
  });

  it.each([
    ['omitted', undefined],
    ['empty', <DataWarnings key="none" warnings={[]} />],
  ])('leaves the band empty when warnings are %s', (_, warnings) => {
    const { container } = render(
      <ConsoleWorkspace ariaLabel="Cost ledger" warnings={warnings}>
        <p>Ledger rows</p>
      </ConsoleWorkspace>,
    );

    // global.css gives a childless band no space.
    expect(
      container.querySelector('.console-workspace__warnings > *'),
    ).toBeNull();
    expect(container.querySelector('.console-workspace__toolbar')).toBeNull();
  });

  it('drops the band for a message state', () => {
    const { container } = render(
      <ConsoleWorkspace ariaLabel="Not found" variant="message">
        <p>Missing</p>
      </ConsoleWorkspace>,
    );

    expect(container.querySelector('.console-workspace__warnings')).toBeNull();
    expect(
      container.querySelector('.console-workspace--message'),
    ).not.toBeNull();
    expect(container.querySelector('.console-workspace__content')).toBeNull();
  });

  it('wraps a detail page body and leaves split and fixed panes in the frame', () => {
    const { container } = render(
      <>
        <ConsoleWorkspace ariaLabel="Work item" variant="detail">
          <p>Summary</p>
        </ConsoleWorkspace>
        <ConsoleWorkspace ariaLabel="Bridge" variant="split">
          <div className="preview-split" />
        </ConsoleWorkspace>
        <ConsoleWorkspace ariaLabel="Inbox workspace" variant="fixed">
          <div className="decision-region" />
        </ConsoleWorkspace>
      </>,
    );

    expect(
      container.querySelector(
        '.console-workspace--detail > .console-workspace__content',
      )?.textContent,
    ).toBe('Summary');
    expect(
      container.querySelector('.console-workspace--split > .preview-split'),
    ).not.toBeNull();
    expect(
      container.querySelector('.console-workspace--fixed > .decision-region'),
    ).not.toBeNull();
  });
});
