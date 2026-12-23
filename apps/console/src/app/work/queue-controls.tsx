'use client';

import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';

export function RepositoryScope({
  repo,
  options,
}: {
  repo?: string;
  options: { name: string; key: string; href: string }[];
}) {
  const router = useRouter();
  return (
    <select
      aria-label="Repository"
      value={repo ?? ''}
      onChange={(event) => {
        const choice = options.find(
          (option) => option.key === event.currentTarget.value,
        );
        if (choice) router.push(choice.href);
      }}
    >
      {options.map((option) => (
        <option key={option.key} value={option.key}>
          {option.name}
        </option>
      ))}
    </select>
  );
}

/** The URL holds explicit selections. On the bare desktop route, promote the
 * original preview to a selection only if a live update would displace it.
 * Keep the existing tree (including dialog focus and drafts) until then. */
export function QueuePreview({
  first,
  children,
  explicit,
}: {
  first?: string;
  explicit: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const [preview, setPreview] = useState({
    first: explicit ? undefined : first,
    children,
  });
  const displaced = !explicit && preview.first && first !== preview.first;
  useEffect(() => {
    if (
      displaced &&
      preview.first &&
      window.matchMedia('(min-width: 48em)').matches
    ) {
      router.replace(preview.first, { scroll: false });
    } else if (displaced) {
      setPreview({ first: explicit ? undefined : first, children });
    }
  }, [displaced, router, preview.first, first, children, explicit]);
  if (!displaced && children !== preview.children)
    setPreview({ first: explicit ? undefined : first, children });
  return displaced ? preview.children : children;
}

export function ThreadView({
  latest,
  history,
  rounds,
  actions,
  context,
}: {
  latest: ReactNode;
  history: ReactNode;
  rounds: number;
  actions: ReactNode;
  context: ReactNode;
}) {
  const [conversation, setConversation] = useState(false);
  if (!rounds)
    return (
      <>
        {latest}
        {actions}
        {context}
      </>
    );
  return (
    <>
      <div className="thread-switch" role="group" aria-label="Task view">
        <button
          aria-pressed={!conversation}
          onClick={() => setConversation(false)}
        >
          Latest
        </button>
        <button
          aria-pressed={conversation}
          onClick={() => setConversation(true)}
        >
          Conversation · {rounds}
        </button>
      </div>
      {conversation ? history : latest}
      {actions}
      {!conversation && context}
    </>
  );
}
