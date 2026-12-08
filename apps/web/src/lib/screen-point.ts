type Dimensions = { width: number; height: number };

/** Coordinates within an object-fit:contain viewport, in native screen pixels. */
export function screenPoint(box: Dimensions & { left: number; top: number }, screen: Dimensions, x: number, y: number, clamp = false) {
	const scale = Math.min(box.width / screen.width, box.height / screen.height);
	if (!(scale > 0)) return null;
	const pixelX = Math.floor((x - box.left - (box.width - screen.width * scale) / 2) / scale);
	const pixelY = Math.floor((y - box.top - (box.height - screen.height * scale) / 2) / scale);
	if (!clamp && (pixelX < 0 || pixelY < 0 || pixelX >= screen.width || pixelY >= screen.height)) return null;
	return { x: Math.max(0, Math.min(screen.width - 1, pixelX)), y: Math.max(0, Math.min(screen.height - 1, pixelY)) };
}
