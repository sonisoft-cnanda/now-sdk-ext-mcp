import { afterEach, describe, expect, it } from '@jest/globals';
import { hasTool, setSessionTools } from '../../../src/common/session-tools.js';
import { moreFromPage, moreFromTotal } from '../../../src/common/more-line.js';

afterEach(() => setSessionTools(undefined));

describe('the tools of this session', () => {
  it('are all present until a package is set, and then only its own', () => {
    expect(hasTool('export_records')).toBe(true);
    setSessionTools(['query_table']);
    expect(hasTool('query_table')).toBe(true);
    expect(hasTool('export_records')).toBe(false);
  });
});

describe('the More: line', () => {
  it('does not call a short page the end when no total is known', () => {
    expect(moreFromPage(19, 20, 'Narrow.')).toEqual({ line: expect.stringContaining('More: none seen (no count available'), more: false });
    expect(moreFromPage(20, 20, 'Narrow.').more).toBe(true);
  });

  it('goes by the total and the window when one is known', () => {
    expect(moreFromTotal('t', 0, 54, { limit: 20, offset: 0 })).toMatchObject({ more: true, next_offset: 20 });
    expect(moreFromTotal('t', 14, 54, { limit: 20, offset: 40 })).toMatchObject({ more: false });
  });

  it('never says none for a total that is only a lower bound', () => {
    expect(moreFromTotal('lookup_table', 20, 20, undefined, true)).toMatchObject({ more: true, line: expect.stringContaining('more match than were counted') });
  });
});
