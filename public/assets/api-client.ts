/** Shared read transport. Decoders define the portion of the API contract used by a feature. */
export async function readApi<T>(
  path: string,
  decode: (value: unknown) => T,
  signal: AbortSignal,
  onResponse?: (response: Response) => void,
): Promise<T> {
  const response = await fetch(path, {
    cache: "no-store",
    redirect: "manual",
    signal,
  });
  signal.throwIfAborted();
  onResponse?.(response);
  if (!response.ok) throw new Error(`GET ${path}: ${response.status}`);
  const value: unknown = await response.json();
  signal.throwIfAborted();
  return decode(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
