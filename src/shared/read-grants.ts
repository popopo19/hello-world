import type { ReadGrant } from './types';

/** The grants that can be read right now: there, allowed, small enough to check, and not switched off by "Never". */
export const usableGrants = (grants: ReadGrant[]): ReadGrant[] => grants.filter((g) => !g.missing && !g.refused && !g.tooLarge && !g.neverRead);
