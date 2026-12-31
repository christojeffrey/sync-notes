/** Returns "1 note" or "3 notes". */
export function describeCount(count: number, itemName: string): string {
  return count === 1 ? `1 ${itemName}` : `${count} ${itemName}s`;
}
