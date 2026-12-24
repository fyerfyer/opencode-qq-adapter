export function sanitizeProjectId(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : "main";
}

export function isNumericQq(value: string): boolean {
  return /^\d{5,12}$/.test(value.trim());
}
