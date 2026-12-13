async function captureVisibleTabDataUrl(windowId) {
  return chrome.tabs.captureVisibleTab(windowId, { format: "png" });
}

async function cropScreenshot(dataUrl, region) {
  const imageBlob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(imageBlob);
  const scaleX = bitmap.width / Math.max(region.viewportWidth || 1, 1);
  const scaleY = bitmap.height / Math.max(region.viewportHeight || 1, 1);
  const sourceX = Math.max(0, Math.round(region.x * scaleX));
  const sourceY = Math.max(0, Math.round(region.y * scaleY));
  const sourceWidth = Math.max(1, Math.round(region.width * scaleX));
  const sourceHeight = Math.max(1, Math.round(region.height * scaleY));

  const canvas = new OffscreenCanvas(
    Math.min(sourceWidth, bitmap.width - sourceX),
    Math.min(sourceHeight, bitmap.height - sourceY)
  );
  const context = canvas.getContext("2d");
  context.drawImage(
    bitmap,
    sourceX,
    sourceY,
    canvas.width,
    canvas.height,
    0,
    0,
    canvas.width,
    canvas.height
  );
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return stripScreenshotDataUrl(await blobToDataUrl(blob));
}

async function blobToDataUrl(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return `data:${blob.type || "image/png"};base64,${btoa(binary)}`;
}

function stripScreenshotDataUrl(dataUrl) {
  return String(dataUrl || "").replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
}
