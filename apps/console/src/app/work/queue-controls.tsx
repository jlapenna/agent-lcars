'use client';

import { useRouter } from 'next/navigation';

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
