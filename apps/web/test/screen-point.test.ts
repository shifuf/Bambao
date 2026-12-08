import { expect, it } from "vitest";
import { screenPoint } from "../src/lib/screen-point.ts";

it("maps only the visible virtual screen pixels and clamps drags outside the preview", () => {
	const box = { left: 10, top: 20, width: 300, height: 320 };
	const screen = { width: 720, height: 1280 };
	expect(screenPoint(box, screen, 160, 180)).toEqual({ x: 360, y: 640 });
	expect(screenPoint(box, screen, 40, 180)).toBeNull();
	expect(screenPoint(box, screen, 300, 350, true)).toEqual({ x: 719, y: 1279 });
});
