type TextChange = {
  start: number;
  end: number;
  insertedText: string;
};

/**
 * Applies the change from `baseText` to `changedText` to `otherText`, which also comes from `baseText`.
 * Returns null when both texts changed the same place, because no order of the two changes is certain to be right.
 */
export function mergeTextChange(baseText: string, changedText: string, otherText: string): string | null {
  if (changedText === baseText || changedText === otherText) {
    return otherText;
  }
  if (otherText === baseText) {
    return changedText;
  }
  const change = findTextChange(baseText, changedText);
  const otherChange = findTextChange(baseText, otherText);
  if (change.start <= otherChange.end && otherChange.start <= change.end) {
    return null;
  }
  const shift = change.start < otherChange.start ? 0 : otherText.length - baseText.length;
  return otherText.slice(0, change.start + shift) + change.insertedText + otherText.slice(change.end + shift);
}

function findTextChange(oldText: string, newText: string): TextChange {
  const shorterLength = Math.min(oldText.length, newText.length);
  let prefixLength = 0;
  while (prefixLength < shorterLength && oldText[prefixLength] === newText[prefixLength]) {
    prefixLength++;
  }
  let suffixLength = 0;
  while (
    suffixLength < shorterLength - prefixLength &&
    oldText[oldText.length - 1 - suffixLength] === newText[newText.length - 1 - suffixLength]
  ) {
    suffixLength++;
  }
  return {
    start: prefixLength,
    end: oldText.length - suffixLength,
    insertedText: newText.slice(prefixLength, newText.length - suffixLength),
  };
}
