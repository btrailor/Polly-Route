/**
 * surfaceCoverage.ts — Surface coverage validation for local model routing.
 *
 * This module implements invariant I8: Surface coverage.
 * Every tool that the caller's request carried AND that mode policy did not deny must survive to the dispatched body.
 */

import { Tool } from './types.js';

/**
 * Assert that all non-denied tools from the original request survived translation.
 * 
 * @param originalTools - The original list of tools provided by the caller
 * @param dispatchedTools - The tools that were passed to the local model
 * @param deniedTools - Tools explicitly denied by mode policy (these are allowed to be missing)
 * @returns Set of tools that were lost without being denied (empty = no violation)
 */
export function assertSurfaceCoverage(
  originalTools: Tool[],
  dispatchedTools: Tool[],
  deniedTools: string[]
): Set<string> {
  const originalNames = new Set(originalTools.map(t => t.function?.name).filter(Boolean) as string[]);
  const dispatchedNames = new Set(dispatchedTools.map(t => t.function?.name).filter(Boolean) as string[]);
  const deniedSet = new Set(deniedTools);
  
  // Find tools that were present in the original request but are missing from the dispatch
  // (excluding those that were explicitly denied)
  const lostTools = new Set<string>();
  for (const name of originalNames) {
    if (!dispatchedNames.has(name) && !deniedSet.has(name)) {
      lostTools.add(name);
    }
  }
  
  return lostTools;
}