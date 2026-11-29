import { UserError } from "./errors.js";

/** A product's current storefront placement. */
export interface ArrangementRow {
  id: number;
  sort_order: number;
  listed: boolean;
}

/** One entry of the admin's requested arrangement, in display order. */
export interface ArrangementRequest {
  id: number;
  listed: boolean;
}

/**
 * Turns the admin's requested order into the row updates to write.
 *
 * Products are numbered 1..n in the requested order. Any product the request
 * leaves out (e.g. one added by another admin after this list was loaded) keeps
 * its relative position after the requested ones, so it never collides with or
 * jumps ahead of them. Only rows whose position or visibility actually changes
 * are returned, so an unchanged product isn't rewritten (which would also bump
 * its updated_at and the sitemap's lastmod).
 *
 * Throws a UserError for an unknown or repeated product id.
 */
export function planArrangement(
  current: ArrangementRow[],
  requested: ArrangementRequest[],
): ArrangementRow[] {
  const byId = new Map(current.map((row) => [row.id, row]));
  const seen = new Set<number>();
  for (const item of requested) {
    if (!byId.has(item.id)) throw new UserError("One of these products no longer exists. Reload and try again.");
    if (seen.has(item.id)) throw new UserError("A product appears twice in the arrangement.");
    seen.add(item.id);
  }

  const rest = current
    .filter((row) => !seen.has(row.id))
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((row) => ({ id: row.id, listed: row.listed }));

  const updates: ArrangementRow[] = [];
  [...requested, ...rest].forEach((item, index) => {
    const before = byId.get(item.id)!;
    const next = { id: item.id, sort_order: index + 1, listed: item.listed };
    if (before.sort_order !== next.sort_order || before.listed !== next.listed) updates.push(next);
  });
  return updates;
}
