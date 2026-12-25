/** Parses server-sent events from a response body. */
export async function* events(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const fields = {};
      for (const line of buffer.slice(0, end).split('\n')) {
        const match = /^(event|data): ?(.*)$/su.exec(line);
        if (match) fields[match[1]] = match[2];
      }
      buffer = buffer.slice(end + 2);
      if (fields.data)
        yield { event: fields.event, data: JSON.parse(fields.data) };
    }
  }
}
