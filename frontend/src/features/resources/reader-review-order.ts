export function shuffleRemainingReviewKeys(keys: readonly string[], currentIndex: number): string[] {
  const result = [...keys];
  const start = currentIndex + 1;
  for (let index = result.length - 1; index > start; index--) {
    const other = start + Math.floor(Math.random() * (index - start + 1));
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}
