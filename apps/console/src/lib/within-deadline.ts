/** Resolve `read` within `deadlineMs` or reject with `message`. */
export async function withinDeadline<T>(
  read: Promise<T>,
  deadlineMs: number,
  message = 'Read timed out',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(message)),
          Math.max(0, deadlineMs),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
