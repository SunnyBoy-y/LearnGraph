/** Start an anchor download and release the temporary URL after the browser takes it. */
export function downloadBlobInBrowser(blob: Blob, filename: string, revokeDelayMs = 2_000): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  try {
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), revokeDelayMs);
  }
}
