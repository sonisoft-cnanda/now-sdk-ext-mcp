/**
 * The "More:" line a tool that returns a capped list ends with, in the words query_table uses.
 *
 * Models judge completeness by what a tool's output says. When the output said nothing, half the runs in the evals
 * took the number of rows returned for the number that matched. So every capped list says, as a fact, whether more
 * exist and how to read them.
 *
 * Two cases, by what the tool can know:
 * - The total is known (X-Total-Count, or a reader that counts): how many more match, and the offset to pass when
 *   the tool takes one. A page shorter than the limit is not the end then: rows the user may not read are dropped
 *   after counting, so only the total decides.
 * - No total (most core readers drop the response headers): a full page may have left some behind, and one that is not
 *   full does not prove the end, for the same reason. It says "none seen".
 */

/** What a tool says about the rest: the line, and the fields a JSON result carries. */
export interface More {
  /** The line itself, starting "More:". */
  line: string;
  /** Whether more match (total known) or may match (a full page without a total). */
  more: boolean;
  /** Matches in all, when known. */
  total?: number;
  /** The offset to pass for the next page, when more match and the tool takes an offset. */
  next_offset?: number;
}

/** No more: the same words whatever the tool. */
export const MORE_NONE = "More: none.";

/**
 * A page that is not full, from a reader that gives no total. The instance applies the limit first and then leaves out
 * the records this user may not read, so a short page does not prove the end.
 */
export const MORE_NONE_SEEN = "More: none seen (no count available; records this user may not read are left out unsaid).";

/**
 * The line for a tool that knows how many match in all.
 *
 * @param tool the tool's name, for "Call <tool> again".
 * @param shown records on this page.
 * @param total records that match in all.
 * @param page the offset this page was read at and its limit, when the tool takes an offset; undefined when it does not.
 * @param atLeast the total is a lower bound (the reader stopped counting).
 *
 * The instance applies the limit before it drops the records the user may not read: a window of 20 can come back with
 * 19, or with none, and more behind it. So the next page starts after the window, not after the last record shown.
 */
export function moreFromTotal(tool: string, shown: number, total: number, page?: { limit: number; offset: number }, atLeast = false): More {
  const next = page ? page.offset + page.limit : shown;
  const left = total - next;
  if (left <= 0) {
    // The reader stopped counting: there are more, how many is not known.
    if (atLeast) return { line: `More: more match than were counted. ${NARROW_OR_RAISE}`, more: true, total };
    return { line: MORE_NONE, more: false, total };
  }
  const count = `${atLeast ? "at least " : ""}${left} more match`;
  if (!page) return { line: `More: ${count}. Narrow the query or raise limit.`, more: true, total };
  return { line: `More: ${count}. Call ${tool} again with the same arguments and offset ${next}.`, more: true, total, next_offset: next };
}

/**
 * The line for a tool whose reader returns no total: a full page may have left some behind.
 *
 * @param shown records returned.
 * @param limit the cap the read was given.
 * @param how what to do for the rest, as a sentence ("Narrow the query or raise limit.").
 * @param nextOffset the offset to pass for the next page, when the tool takes one.
 */
export function moreFromPage(shown: number, limit: number, how: string, nextOffset?: number): More {
  if (shown < limit) return { line: MORE_NONE_SEEN, more: false };
  return {
    line: `More: more may match (the result reached limit ${limit}). ${how}`,
    more: true,
    ...(nextOffset === undefined ? {} : { next_offset: nextOffset }),
  };
}

/** "Call <tool> again with the same arguments and offset N.": the way to the next page of a tool that takes one. */
export function nextPage(tool: string, nextOffset: number): string {
  return `Call ${tool} again with the same arguments and offset ${nextOffset}.`;
}

/** The common advice for a tool that cannot page. */
export const NARROW_OR_RAISE = "Narrow the query or raise limit.";

/** X-Total-Count from a Table API response, when it is there and a number. */
export function totalFromHeaders(headers: unknown): number | undefined {
  const value = (headers as Record<string, unknown> | undefined)?.["x-total-count"];
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : typeof value === "number" && Number.isInteger(value) ? value : undefined;
}
